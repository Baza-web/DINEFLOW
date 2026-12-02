import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { createPool } from '../src/db.ts';
import * as F from '../src/foundation.ts';
import { Store } from '../src/store.ts';

const store = new Store();
const pool = createPool(process.env.DATABASE_URL ?? 'postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev');
let server: Server;
let base: string;

before(async () => {
  await F.seedPlans(pool, [
    { code: 'growth', name: 'growth', modules: ['organisation'], limits: { companies: 1, brands: 2, outlets: 3, users: 3 } },
    { code: 'enterprise', name: 'enterprise', modules: ['organisation'], limits: { outlets: 50 } },
  ]);
  await F.seedPlatformAdmin(pool, 'root@dineflow', 'platform-pass', ['platform.tenant.manage']);
  server = createApp(store, pool, 'secret', { loginLimit: 30 });
  await new Promise<void>(r => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });

const api = async (token: string | null, method: string, path: string, body?: object) => {
  const r = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: r.status, body: (await r.json()) as any };
};
const login = async (tenantId: string, email: string, password: string) =>
  (await api(null, 'POST', '/auth/login', { tenantId, email, password })).body.token as string;

async function onboard(name: string, planCode = 'growth') {
  const admin = await login('platform', 'root@dineflow', 'platform-pass');
  const r = await api(admin, 'POST', '/platform/tenants', { name, country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode, ownerEmail: `owner@${name}`, ownerPassword: 'owner-pass-1' });
  assert.equal(r.status, 201);
  const tenantId = r.body.tenant.id as string;
  return { admin, tenantId, owner: await login(tenantId, `owner@${name}`, 'owner-pass-1') };
}

test('only platform admins can onboard tenants', async () => {
  const t = await onboard('alpha');
  assert.equal((await api(t.owner, 'POST', '/platform/tenants', {})).status, 401);
  assert.equal((await api(null, 'GET', '/platform/tenants')).status, 401);
});

test('onboarding creates a trial tenant with a working owner and rejects bad input', async () => {
  const admin = await login('platform', 'root@dineflow', 'platform-pass');
  assert.equal((await api(admin, 'POST', '/platform/tenants', { name: 'x' })).status, 400);
  const t = await onboard('beta');
  assert.equal((await api(t.owner, 'GET', '/outlets')).status, 200);
});

test('org hierarchy: brand must belong to a company in the same tenant', async () => {
  const a = await onboard('org-a');
  const b = await onboard('org-b');
  const company = (await api(a.owner, 'POST', '/companies', { name: 'A Co' })).body;
  assert.equal((await api(b.owner, 'POST', '/brands', { name: 'Steal', companyId: company.id })).status, 400);
  const brand = (await api(a.owner, 'POST', '/brands', { name: 'Urban Table', companyId: company.id })).body;
  assert.equal((await api(b.owner, 'POST', '/outlets', { name: 'X', brandId: brand.id })).status, 400);
  const outlet = (await api(a.owner, 'POST', '/outlets', { name: 'Colombo', brandId: brand.id })).body;
  assert.equal(outlet.companyId, company.id);
  assert.deepEqual((await api(b.owner, 'GET', '/brands')).body, []);
});

test('plan limits are enforced and plan change is data-driven', async () => {
  const t = await onboard('limits');
  assert.equal((await api(t.owner, 'POST', '/companies', { name: 'One' })).status, 201);
  assert.equal((await api(t.owner, 'POST', '/companies', { name: 'Two' })).status, 402);
  await api(t.admin, 'POST', `/platform/tenants/${t.tenantId}/subscription`, { planCode: 'enterprise' });
  assert.equal((await api(t.owner, 'POST', '/companies', { name: 'Two' })).status, 201);
});

test('suspension blocks access without deleting data; reactivation restores it', async () => {
  const t = await onboard('susp');
  await api(t.owner, 'POST', '/companies', { name: 'Keep' });
  await api(t.admin, 'POST', `/platform/tenants/${t.tenantId}/status`, { status: 'suspended' });
  assert.equal((await api(t.owner, 'GET', '/companies')).status, 402);
  // Reads real Postgres directly (bypassing the HTTP layer's subscription gate) to prove
  // the data genuinely still exists, not just that the API happens to return 402.
  assert.equal((await F.listCompanies(pool, t.tenantId)).length, 1);
  await api(t.admin, 'POST', `/platform/tenants/${t.tenantId}/status`, { status: 'active' });
  assert.equal((await api(t.owner, 'GET', '/companies')).body.length, 1);
  assert.equal((await api(t.admin, 'POST', `/platform/tenants/${t.tenantId}/status`, { status: 'bogus' })).status, 400);
});

test('roles/users: no privilege escalation, cross-tenant role rejected, deactivation is immediate', async () => {
  const t = await onboard('iam');
  const other = await onboard('iam-other');
  const cashier = (await api(t.owner, 'POST', '/roles', { name: 'Outlet Manager', permissions: ['org.outlet.view', 'iam.user.create', 'iam.role.create'] })).body;
  assert.equal((await api(t.owner, 'POST', '/roles', { name: 'Bad', permissions: ['platform.tenant.manage'] })).status, 403);

  const mgr = (await api(t.owner, 'POST', '/users', { email: 'mgr@iam', password: 'manager-pass', roleIds: [cashier.id] })).body;
  const mgrToken = await login(t.tenantId, 'mgr@iam', 'manager-pass');
  const escalate = await api(mgrToken, 'POST', '/roles', { name: 'Super', permissions: ['org.company.create'] });
  assert.equal(escalate.status, 403);

  const foreignRole = (await api(other.owner, 'POST', '/roles', { name: 'F', permissions: ['org.outlet.view'] })).body;
  assert.equal((await api(t.owner, 'POST', '/users', { email: 'y@iam', password: 'longenough', roleIds: [foreignRole.id] })).status, 400);
  assert.equal((await api(t.owner, 'POST', '/users', { email: 'mgr@iam', password: 'longenough', roleIds: [cashier.id] })).status, 409);

  assert.equal((await api(mgrToken, 'GET', '/outlets')).status, 200);
  assert.equal((await api(other.owner, 'POST', `/users/${mgr.id}/deactivate`)).status, 404);
  assert.equal((await api(t.owner, 'POST', `/users/${mgr.id}/deactivate`)).status, 200);
  assert.equal((await api(mgrToken, 'GET', '/outlets')).status, 401);

  const listed = (await api(t.owner, 'GET', '/users')).body;
  assert.ok(listed.length >= 2 && listed.every((u: any) => !('passwordHash' in u)));
});

test('login accepts a unique tenant name, returns permissions, and is rate limited', async () => {
  const t = await onboard('Login Co');
  const r = await api(null, 'POST', '/auth/login', { tenantId: 'login co', email: 'owner@Login Co', password: 'owner-pass-1' });
  assert.equal(r.status, 200);
  assert.equal(r.body.tenantId, t.tenantId);
  assert.ok(r.body.permissions.includes('org.outlet.view'));
  let last = 0;
  for (let i = 0; i < 35; i++) last = (await api(null, 'POST', '/auth/login', { tenantId: t.tenantId, email: 'brute@force', password: 'x' })).status;
  assert.equal(last, 429);
});
