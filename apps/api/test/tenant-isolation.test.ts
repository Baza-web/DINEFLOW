import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { createPool, withPlatform } from '../src/db.ts';
import { hashPassword } from '../src/auth.ts';
import * as F from '../src/foundation.ts';
import { Store } from '../src/store.ts';

const SECRET = 'test-secret';
const store = new Store();
const pool = createPool(process.env.DATABASE_URL ?? 'postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev');
let server: Server;
let base: string;
let platformAdmin: F.PgUser;

// Builds a tenant + subscription + two custom roles (Manager, Viewer) directly against
// real Postgres, bypassing the full /platform/tenants onboarding flow (which only ever
// creates one default "Restaurant Group Owner" role) - this test needs its own minimal,
// narrowly-permissioned roles instead. Platform mode bypasses RLS by design, same as the
// rest of this codebase's platform-admin operations.
//
// The original in-memory version never created a `tenants` row at all (only a
// `subscriptions` entry), which meant `authorize()`'s tenant-status check was always a
// no-op (`tenant && ...` on an undefined tenant is always false) - only the subscription's
// own status ever gated access. Real Postgres has a NOT NULL foreign key from
// subscriptions.tenant_id to tenants.id, so a tenants row is unavoidable here; keeping its
// status identical to the subscription's status reproduces the exact same effective
// behaviour (both gate together, matching what was actually being tested).
async function seedTenant(name: string, planCode: string, status = 'active'): Promise<string> {
  return withPlatform(pool, async client => {
    const t = await client.query(
      `INSERT INTO tenants (name, country, currency, timezone, status) VALUES ($1,'LK','LKR','Asia/Colombo',$2) RETURNING id`,
      [`tenant-isolation-${name}`, status],
    );
    const tenantId = t.rows[0].id as string;
    const plan = await client.query('SELECT id FROM plans WHERE code = $1', [planCode]);
    await client.query(`INSERT INTO subscriptions (tenant_id, plan_id, status, period_start) VALUES ($1,$2,$3,now())`, [tenantId, plan.rows[0].id, status]);

    const mgr = await client.query(`INSERT INTO roles (tenant_id, name) VALUES ($1,'Manager') RETURNING id`, [tenantId]);
    for (const p of ['org.outlet.view', 'org.outlet.create']) await client.query('INSERT INTO role_permissions (role_id, permission) VALUES ($1,$2)', [mgr.rows[0].id, p]);
    const viewer = await client.query(`INSERT INTO roles (tenant_id, name) VALUES ($1,'Viewer') RETURNING id`, [tenantId]);
    await client.query('INSERT INTO role_permissions (role_id, permission) VALUES ($1,$2)', [viewer.rows[0].id, 'org.outlet.view']);

    const mk = async (email: string, roleId: string) => {
      const u = await client.query('INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,$2,$3) RETURNING id', [tenantId, email, hashPassword('pw')]);
      await client.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1,$2)', [u.rows[0].id, roleId]);
    };
    await mk(`manager@${name}`, mgr.rows[0].id);
    await mk(`viewer@${name}`, viewer.rows[0].id);
    return tenantId;
  });
}

let tenantA: string, tenantB: string, tenantStarter: string, tenantExpired: string;

before(async () => {
  await F.seedPlans(pool, [
    { code: 'enterprise', name: 'enterprise', modules: ['organisation'], limits: { outlets: 10 } },
    { code: 'starter', name: 'starter', modules: ['organisation'], limits: { outlets: 1 } },
    { code: 'nomodules', name: 'nomodules', modules: [], limits: {} },
    { code: 'enterprise-no-org', name: 'enterprise-no-org', modules: [], limits: {} },
  ]);
  platformAdmin = await F.seedPlatformAdmin(pool, 'root@tenant-isolation', 'platform-pass', ['platform.tenant.manage']);
  tenantA = await seedTenant('a', 'enterprise');
  tenantB = await seedTenant('b', 'enterprise');
  tenantStarter = await seedTenant('s', 'starter');
  tenantExpired = await seedTenant('x', 'enterprise', 'expired');
  server = createApp(store, pool, SECRET, { loginLimit: 1000 });
  await new Promise<void>(r => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => { server.close(); });

async function login(tenantId: string, email: string) {
  const r = await fetch(`${base}/auth/login`, { method: 'POST', body: JSON.stringify({ tenantId, email, password: 'pw' }) });
  return r.status === 200 ? ((await r.json()) as { token: string }).token : '';
}
const call = (token: string, path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}` } });
const create = (token: string, body: object) => call(token, '/outlets', { method: 'POST', body: JSON.stringify(body) });

test('rejects missing/forged tokens and wrong passwords', async () => {
  assert.equal((await call('garbage', '/outlets')).status, 401);
  const r = await fetch(`${base}/auth/login`, { method: 'POST', body: JSON.stringify({ tenantId: tenantA, email: 'manager@a', password: 'nope' }) });
  assert.equal(r.status, 401);
});

test('tenant cannot read another tenant\'s outlet by id or list', async () => {
  const a = await login(tenantA, 'manager@a');
  const b = await login(tenantB, 'manager@b');
  const outlet = (await (await create(a, { name: 'Colombo' })).json()) as { id: string };
  assert.equal((await call(b, `/outlets/${outlet.id}`)).status, 404);
  assert.deepEqual(await (await call(b, '/outlets')).json(), []);
  assert.equal((await call(a, `/outlets/${outlet.id}`)).status, 200);
});

test('tenantId supplied in request body is ignored', async () => {
  const a = await login(tenantA, 'manager@a');
  const r = await create(a, { name: 'Kandy', tenantId: tenantB });
  assert.equal(((await r.json()) as { tenantId: string }).tenantId, tenantA);
  assert.equal((await F.listOutlets(pool, tenantB)).length, 0);
});

test('permissions enforced on the backend', async () => {
  const v = await login(tenantA, 'viewer@a');
  assert.equal((await call(v, '/outlets')).status, 200);
  assert.equal((await create(v, { name: 'Galle' })).status, 403);
});

test('subscription gates: status, module and limits', async () => {
  const s = await login(tenantStarter, 'manager@s');
  assert.equal((await create(s, { name: 'One' })).status, 201);
  assert.equal((await create(s, { name: 'Two' })).status, 402);

  const x = await login(tenantExpired, 'manager@x');
  assert.equal((await call(x, '/outlets')).status, 402);

  await F.setTenantPlan(pool, platformAdmin, tenantB, 'enterprise-no-org');
  const b = await login(tenantB, 'manager@b');
  assert.equal((await call(b, '/outlets')).status, 402);
  await F.setTenantPlan(pool, platformAdmin, tenantB, 'enterprise');
});

test('actions are audited per tenant and entries cannot be altered', async () => {
  const entries = await F.auditFor(pool, tenantA);
  assert.ok(entries.some((e: { action: string }) => e.action === 'outlet.create'));
  assert.ok(entries.every((e: { tenant_id: string }) => e.tenant_id === tenantA));
  // "Frozen" in the old in-memory store was a JS-level Object.freeze, an implementation
  // detail of that store - real Postgres enforces the same guarantee properly, with a
  // BEFORE UPDATE/DELETE trigger that raises on any attempt to alter a posted row.
  await assert.rejects(
    withPlatform(pool, client => client.query(
      "UPDATE audit_log SET action = 'tampered' WHERE id = (SELECT id FROM audit_log WHERE tenant_id = $1 LIMIT 1)",
      [tenantA],
    )),
    /append-only/,
  );
});
