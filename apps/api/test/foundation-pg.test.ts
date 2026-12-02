// Proves the real-Postgres foundation layer (apps/api/src/foundation.ts) against a live
// database. Requires DATABASE_URL (see docs/ARCHITECTURE.md); not run as part of the
// existing in-memory test suite's assumptions, but included in `npm test` since it needs
// no mocks - just a reachable Postgres with migrations 0001 and 0002 applied.
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createPool, withPlatform } from '../src/db.ts';
import * as F from '../src/foundation.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev';
const pool = createPool(DATABASE_URL);
const PLATFORM_ADMIN: F.PgUser = { id: '', tenantId: null, email: 'root@dineflow', passwordHash: '', active: true };

before(async () => {
  // Clean slate: TRUNCATE is not subject to RLS (unlike SELECT/INSERT/UPDATE/DELETE).
  const client = await pool.connect();
  await client.query('TRUNCATE tenants, plans RESTART IDENTITY CASCADE');
  client.release();

  await F.seedPlans(pool, [
    { code: 'starter', name: 'Starter', modules: ['organisation'], limits: { companies: 1 } },
    { code: 'growth', name: 'Growth', modules: ['organisation'], limits: { companies: 3 } },
    { code: 'enterprise', name: 'Enterprise', modules: ['organisation'], limits: {} },
    { code: 'no-org', name: 'No Org', modules: [], limits: {} },
  ]);

  // Seed the platform admin user+role directly (platform mode bypasses RLS by design).
  await withPlatform(pool, async (client: pg.PoolClient) => {
    const role = await client.query(`INSERT INTO roles (tenant_id, name) VALUES (NULL, 'Platform Super Admin') RETURNING id`);
    await client.query('INSERT INTO role_permissions (role_id, permission) VALUES ($1, $2)', [role.rows[0].id, 'platform.tenant.manage']);
    const { hashPassword } = await import('../src/auth.ts');
    const user = await client.query(
      `INSERT INTO users (tenant_id, email, password_hash) VALUES (NULL, 'root@dineflow', $1) RETURNING id`,
      [hashPassword('platform-pass')],
    );
    await client.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [user.rows[0].id, role.rows[0].id]);
    PLATFORM_ADMIN.id = user.rows[0].id;
  });
});

async function onboard(name: string, planCode = 'growth') {
  const r = await F.createTenant(pool, PLATFORM_ADMIN, {
    name, country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode,
    ownerEmail: `owner@${name}`, ownerPassword: 'owner-pass-1', ownerPermissions: ['org.company.view', 'org.company.create'],
  });
  assert.ok(!('error' in r), `onboard(${name}) failed: ${JSON.stringify(r)}`);
  const tenant = (r as { tenant: { id: string } }).tenant;
  const owner = await F.findUserForLogin(pool, tenant.id, `owner@${name}`);
  assert.ok(owner);
  return { tenantId: tenant.id, owner: owner! };
}

test('platform login finds the seeded admin and verifies the password', async () => {
  const u = await F.findUserForLogin(pool, null, 'root@dineflow');
  assert.ok(u);
  assert.equal(F.verifyPassword('platform-pass', u!.passwordHash), true);
  assert.equal(F.verifyPassword('wrong', u!.passwordHash), false);
  const perms = await F.permissionsForUser(pool, u!);
  assert.ok(perms.has('platform.tenant.manage'));
});

test('createTenant provisions subscription, owner role and working owner login', async () => {
  const { owner } = await onboard('alpha');
  assert.equal(F.verifyPassword('owner-pass-1', owner.passwordHash), true);
  const perms = await F.permissionsForUser(pool, owner);
  assert.ok(perms.has('org.company.create'));
});

test('checkAccess gates on subscription status, module availability and permission', async () => {
  const { owner } = await onboard('beta');
  const ok = await F.checkAccess(pool, owner, 'organisation', 'org.company.view');
  assert.ok(!('error' in ok), JSON.stringify(ok));

  const noPerm = await F.checkAccess(pool, owner, 'organisation', 'org.outlet.create');
  assert.deepEqual(noPerm, { status: 403, error: 'forbidden' });

  await F.setTenantStatus(pool, PLATFORM_ADMIN, (ok as { tenantId: string }).tenantId, 'suspended');
  const suspended = await F.checkAccess(pool, owner, 'organisation', 'org.company.view');
  assert.deepEqual(suspended, { status: 402, error: 'module_not_available' });
  await F.setTenantStatus(pool, PLATFORM_ADMIN, (ok as { tenantId: string }).tenantId, 'active');

  const { tenantId } = await onboard('gamma', 'no-org');
  const gammaOwner = await F.findUserForLogin(pool, tenantId, 'owner@gamma');
  const noModule = await F.checkAccess(pool, gammaOwner!, 'organisation', 'org.company.view');
  assert.deepEqual(noModule, { status: 402, error: 'module_not_available' });
});

test('plan limits are enforced and are data, not constants', async () => {
  const { tenantId } = await onboard('limits', 'starter');
  const owner = (await F.findUserForLogin(pool, tenantId, 'owner@limits'))!;
  const ctx = { user: owner, tenantId };
  const first = await F.createCompany(pool, ctx, { name: 'One' });
  assert.ok(!('error' in first));
  const second = await F.createCompany(pool, ctx, { name: 'Two' });
  assert.deepEqual(second, { error: 'company_limit_reached' });

  await F.setTenantPlan(pool, PLATFORM_ADMIN, tenantId, 'enterprise');
  const third = await F.createCompany(pool, ctx, { name: 'Two' });
  assert.ok(!('error' in third));
});

test('tenant isolation: companies created under one tenant are invisible to another', async () => {
  const a = await onboard('iso-a');
  const b = await onboard('iso-b');
  await F.createCompany(pool, { user: a.owner, tenantId: a.tenantId }, { name: 'A Co' });
  const aList = await F.listCompanies(pool, a.tenantId);
  const bList = await F.listCompanies(pool, b.tenantId);
  assert.equal(aList.length, 1);
  assert.equal(bList.length, 0);
});

test('audit log records tenant creation and company creation, scoped per tenant', async () => {
  const { tenantId, owner } = await onboard('audit');
  await F.createCompany(pool, { user: owner, tenantId }, { name: 'Audited Co' });
  const entries = await F.auditFor(pool, tenantId);
  assert.ok(entries.some((e: { action: string }) => e.action === 'tenant.create'));
  assert.ok(entries.some((e: { action: string }) => e.action === 'company.create'));
  assert.ok(entries.every((e: { tenant_id: string }) => e.tenant_id === tenantId));
});

test('platform mode lists every tenant across the board', async () => {
  const before2 = await F.listTenants(pool);
  await onboard('listed-one');
  const after = await F.listTenants(pool);
  assert.ok(after.length > before2.length);
  assert.ok(after.some((t: { name: string }) => t.name === 'listed-one'));
});
