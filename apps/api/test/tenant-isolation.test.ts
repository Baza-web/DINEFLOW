import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { Store } from '../src/store.ts';

const SECRET = 'test-secret';
const store = new Store();
let server: Server;
let base: string;

function seedTenant(name: string, planCode: string, status = 'active') {
  const tenantId = store.id('tenant');
  store.subscriptions.set(tenantId, { tenantId, planCode, status });
  const mgr = store.id('role');
  store.roles.set(mgr, { id: mgr, tenantId, name: 'Manager', permissions: ['org.outlet.view', 'org.outlet.create'] });
  const viewer = store.id('role');
  store.roles.set(viewer, { id: viewer, tenantId, name: 'Viewer', permissions: ['org.outlet.view'] });
  const mk = (email: string, roleId: string) => {
    const id = store.id('user');
    store.users.set(id, { id, tenantId, email, passwordHash: hashPassword('pw'), active: true, roleIds: [roleId] });
  };
  mk(`manager@${name}`, mgr);
  mk(`viewer@${name}`, viewer);
  return tenantId;
}

let tenantA: string, tenantB: string, tenantStarter: string, tenantExpired: string;

before(async () => {
  store.plans.set('enterprise', { code: 'enterprise', modules: ['organisation'], limits: { outlets: 10 } });
  store.plans.set('starter', { code: 'starter', modules: ['organisation'], limits: { outlets: 1 } });
  store.plans.set('nomodules', { code: 'nomodules', modules: [], limits: {} });
  tenantA = seedTenant('a', 'enterprise');
  tenantB = seedTenant('b', 'enterprise');
  tenantStarter = seedTenant('s', 'starter');
  tenantExpired = seedTenant('x', 'enterprise', 'expired');
  server = createApp(store, SECRET, { loginLimit: 1000 });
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
  assert.equal(store.outletsFor(tenantB).length, 0);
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

  store.plans.set('enterprise-no-org', { code: 'enterprise-no-org', modules: [], limits: {} });
  store.subscriptions.set(tenantB, { tenantId: tenantB, planCode: 'enterprise-no-org', status: 'active' });
  const b = await login(tenantB, 'manager@b');
  assert.equal((await call(b, '/outlets')).status, 402);
  store.subscriptions.set(tenantB, { tenantId: tenantB, planCode: 'enterprise', status: 'active' });
});

test('actions are audited per tenant and entries are frozen', async () => {
  const entries = store.auditFor(tenantA);
  assert.ok(entries.some(e => e.action === 'outlet.create'));
  assert.ok(entries.every(e => e.tenantId === tenantA && Object.isFrozen(e)));
});
