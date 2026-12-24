import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { Store } from '../src/store.ts';

const store = new Store();
let server: Server;
let base: string;

before(async () => {
  store.plans.set('pro', { code: 'pro', modules: ['organisation', 'pos', 'inventory', 'procurement'], limits: {} });
  store.plans.set('basic', { code: 'basic', modules: ['organisation', 'pos', 'inventory'], limits: {} });
  const role = store.id('role');
  store.roles.set(role, { id: role, tenantId: null, name: 'Platform Admin', permissions: ['platform.tenant.manage'] });
  const id = store.id('user');
  store.users.set(id, { id, tenantId: null, email: 'root@dineflow', passwordHash: hashPassword('platform-pass'), active: true, roleIds: [role] });
  server = createApp(store, 'secret', { loginLimit: 1000 });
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

async function setup(name: string, planCode = 'pro') {
  const admin = await login('platform', 'root@dineflow', 'platform-pass');
  const r = await api(admin, 'POST', '/platform/tenants', { name, country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode, ownerEmail: `o@${name}`, ownerPassword: 'owner-pass-1' });
  const tenantId = r.body.tenant.id as string;
  const owner = await login(tenantId, `o@${name}`, 'owner-pass-1');
  const outlet = (await api(owner, 'POST', '/outlets', { name: 'Colombo' })).body;
  const beef = (await api(owner, 'POST', '/ingredients', { name: 'Beef', unit: 'g' })).body;
  const bun = (await api(owner, 'POST', '/ingredients', { name: 'Bun', unit: 'each' })).body;
  const sup = (await api(owner, 'POST', '/suppliers', { name: 'Fresh Meats' })).body;
  const role = (await api(owner, 'POST', '/roles', { name: 'Approver', permissions: ['proc.po.approve', 'proc.po.view'] })).body;
  await api(owner, 'POST', '/users', { email: `m@${name}`, password: 'manager-pass-1', roleIds: [role.id] });
  const manager = await login(tenantId, `m@${name}`, 'manager-pass-1');
  return { owner, manager, outlet, beef, bun, sup };
}
type T = Awaited<ReturnType<typeof setup>>;
const mkPo = (t: T) => api(t.owner, 'POST', '/purchase-orders', { supplierId: t.sup.id, outletId: t.outlet.id, lines: [{ ingredientId: t.beef.id, qty: 1000, unitCostMinor: 50 }, { ingredientId: t.bun.id, qty: 100, unitCostMinor: 100 }] });
const receive = (t: T, id: string, key: string, lines: object[]) => api(t.owner, 'POST', `/purchase-orders/${id}/receive`, { idempotencyKey: key, lines });
const stock = async (t: T) => (await api(t.owner, 'GET', '/stock')).body as any[];

test('creator cannot approve own PO; a different approver can; receiving needs approval', async () => {
  const t = await setup('p1');
  const po = (await mkPo(t)).body;
  assert.equal(po.number, 1);
  assert.equal(po.totalMinor, 60000);
  assert.equal((await receive(t, po.id, 'k0', [{ ingredientId: t.beef.id, qty: 1 }])).status, 400);
  assert.equal((await api(t.owner, 'POST', `/purchase-orders/${po.id}/approve`)).status, 403);
  assert.equal((await api(t.manager, 'POST', `/purchase-orders/${po.id}/approve`)).body.status, 'approved');
  assert.equal((await api(t.manager, 'POST', `/purchase-orders/${po.id}/approve`)).status, 400);
});

test('partial receipts post stock at PO cost, are idempotent, and block over-receipt', async () => {
  const t = await setup('p2');
  const po = (await mkPo(t)).body;
  await api(t.manager, 'POST', `/purchase-orders/${po.id}/approve`);
  const r1 = await receive(t, po.id, 'g1', [{ ingredientId: t.beef.id, qty: 400 }]);
  assert.equal(r1.body.status, 'partial');
  assert.equal((await receive(t, po.id, 'g1', [{ ingredientId: t.beef.id, qty: 400 }])).status, 200);
  const beef = (await stock(t)).find(r => r.ingredientId === t.beef.id);
  assert.equal(beef.qty, 400);
  assert.equal(beef.valueMinor, 20000);
  assert.equal((await receive(t, po.id, 'g2', [{ ingredientId: t.beef.id, qty: 601 }])).body.error, 'over_receipt');
  const r2 = await receive(t, po.id, 'g3', [{ ingredientId: t.beef.id, qty: 600 }, { ingredientId: t.bun.id, qty: 100 }]);
  assert.equal(r2.body.status, 'received');
  assert.equal((await receive(t, po.id, 'g4', [{ ingredientId: t.bun.id, qty: 1 }])).status, 400);
  assert.equal((await api(t.owner, 'GET', '/stock/movements')).body.filter((m: any) => m.ref === po.id).length, 3);
});

test('cancelled POs cannot be received; validation rejects bad lines', async () => {
  const t = await setup('p3');
  const po = (await mkPo(t)).body;
  assert.equal((await api(t.owner, 'POST', `/purchase-orders/${po.id}/cancel`)).body.status, 'cancelled');
  assert.equal((await receive(t, po.id, 'x', [{ ingredientId: t.beef.id, qty: 1 }])).status, 400);
  const dup = { supplierId: t.sup.id, outletId: t.outlet.id, lines: [{ ingredientId: t.beef.id, qty: 1, unitCostMinor: 1 }, { ingredientId: t.beef.id, qty: 1, unitCostMinor: 1 }] };
  assert.equal((await api(t.owner, 'POST', '/purchase-orders', dup)).status, 400);
  assert.equal((await api(t.owner, 'POST', '/purchase-orders', { ...dup, lines: [{ ingredientId: t.beef.id, qty: 1.5, unitCostMinor: 1 }] })).status, 400);
});

test('procurement is tenant-isolated and plan-gated', async () => {
  const a = await setup('p4a');
  const b = await setup('p4b');
  const po = (await mkPo(a)).body;
  assert.equal((await api(b.manager, 'POST', `/purchase-orders/${po.id}/approve`)).status, 404);
  assert.equal((await api(b.owner, 'POST', '/purchase-orders', { supplierId: a.sup.id, outletId: b.outlet.id, lines: [{ ingredientId: b.beef.id, qty: 1, unitCostMinor: 1 }] })).status, 400);
  assert.deepEqual((await api(b.owner, 'GET', '/purchase-orders')).body, []);
  const c = await setup('p4c', 'basic');
  assert.equal((await api(c.owner, 'GET', '/suppliers')).status, 402);
});
