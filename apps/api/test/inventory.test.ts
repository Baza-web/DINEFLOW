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
  store.plans.set('pro', { code: 'pro', modules: ['organisation', 'pos', 'inventory'], limits: {} });
  store.plans.set('nopos-inv', { code: 'nopos-inv', modules: ['organisation', 'pos'], limits: {} });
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
  const burger = (await api(owner, 'POST', '/menu/items', { name: 'Burger', priceMinor: 150000, station: 'grill' })).body;
  const bun = (await api(owner, 'POST', '/ingredients', { name: 'Bun', unit: 'each', reorderLevel: 5 })).body;
  const beef = (await api(owner, 'POST', '/ingredients', { name: 'Beef', unit: 'g', reorderLevel: 500 })).body;
  return { tenantId, owner, outlet, burger, bun, beef };
}

const receipt = (t: Awaited<ReturnType<typeof setup>>, ing: any, qty: number, totalCostMinor: number, key: string) =>
  api(t.owner, 'POST', '/stock/receipts', { idempotencyKey: key, outletId: t.outlet.id, ingredientId: ing.id, qty, totalCostMinor });
const order = (t: Awaited<ReturnType<typeof setup>>, qty: number, key: string) =>
  api(t.owner, 'POST', '/orders', { idempotencyKey: key, outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: t.burger.id, qty }] }).then(r => r.body);
const stock = async (t: Awaited<ReturnType<typeof setup>>) => (await api(t.owner, 'GET', '/stock')).body as any[];

test('receipts use weighted-average cost and are idempotent', async () => {
  const t = await setup('i1');
  assert.equal((await receipt(t, t.beef, 1000, 50000, 'r1')).status, 201);
  assert.equal((await receipt(t, t.beef, 1000, 50000, 'r1')).status, 200);
  await receipt(t, t.beef, 1000, 70000, 'r2');
  const row = (await stock(t)).find(r => r.ingredientId === t.beef.id);
  assert.equal(row.qty, 2000);
  assert.equal(row.valueMinor, 120000);
  assert.equal((await receipt(t, t.beef, 0, 100, 'r3')).status, 400);
  assert.equal((await receipt(t, t.beef, 1.5, 100, 'r4')).status, 400);
});

test('kitchen start deducts recipe ingredients once and snapshots cost; recipe versions are kept', async () => {
  const t = await setup('i2');
  await receipt(t, t.bun, 100, 10000, 'a');   // 100 per bun
  await receipt(t, t.beef, 2000, 100000, 'b'); // 50 per g
  assert.equal((await api(t.owner, 'POST', `/menu/items/${t.burger.id}/recipe`, { lines: [{ ingredientId: t.bun.id, qty: 1 }, { ingredientId: t.beef.id, qty: 150 }] })).body.version, 1);

  const o = await order(t, 2, 'o1');
  await api(t.owner, 'POST', `/orders/${o.id}/status`, { status: 'preparing' });
  const s = await stock(t);
  assert.equal(s.find(r => r.ingredientId === t.bun.id).qty, 98);
  assert.equal(s.find(r => r.ingredientId === t.beef.id).qty, 1700);
  assert.equal((await api(t.owner, 'GET', `/orders/${o.id}`)).body.costMinor, 2 * 100 + 300 * 50);

  // New recipe version does not touch existing orders; a second order uses it.
  await api(t.owner, 'POST', `/menu/items/${t.burger.id}/recipe`, { lines: [{ ingredientId: t.beef.id, qty: 100 }] });
  assert.equal((await api(t.owner, 'GET', `/menu/items/${t.burger.id}/recipe`)).body.length, 2);
  assert.equal((await api(t.owner, 'GET', `/orders/${o.id}`)).body.costMinor, 15200);
  const movements = (await api(t.owner, 'GET', '/stock/movements')).body;
  assert.equal(movements.filter((m: any) => m.type === 'consumption').length, 2);
});

test('kitchen-ticket path also consumes stock, exactly once', async () => {
  const t = await setup('i3');
  await receipt(t, t.beef, 1000, 50000, 'a');
  await api(t.owner, 'POST', `/menu/items/${t.burger.id}/recipe`, { lines: [{ ingredientId: t.beef.id, qty: 200 }] });
  const o = await order(t, 1, 'o1');
  const ticket = (await api(t.owner, 'GET', '/kds/tickets')).body[0];
  await api(t.owner, 'POST', `/kds/tickets/${ticket.id}/status`, { status: 'preparing' });
  await api(t.owner, 'POST', `/kds/tickets/${ticket.id}/status`, { status: 'ready' });
  assert.equal((await stock(t))[0].qty, 800);
  assert.equal((await api(t.owner, 'GET', `/orders/${o.id}`)).body.status, 'ready');
});

test('sales are not blocked by missing stock: balance goes negative and is flagged', async () => {
  const t = await setup('i4');
  await api(t.owner, 'POST', `/menu/items/${t.burger.id}/recipe`, { lines: [{ ingredientId: t.beef.id, qty: 100 }] });
  const o = await order(t, 1, 'o1');
  assert.equal((await api(t.owner, 'POST', `/orders/${o.id}/status`, { status: 'preparing' })).status, 200);
  const row = (await stock(t))[0];
  assert.equal(row.qty, -100);
  assert.equal(row.negative, true);
  assert.equal(row.low, true);
});

test('adjustments need a reason, are signed integers, idempotent, and recorded as movements', async () => {
  const t = await setup('i5');
  await receipt(t, t.beef, 1000, 50000, 'a');
  const adj = (body: object) => api(t.owner, 'POST', '/stock/adjustments', { outletId: t.outlet.id, ingredientId: t.beef.id, ...body });
  assert.equal((await adj({ idempotencyKey: 'x1', qtyDelta: -100 })).status, 400);
  assert.equal((await adj({ idempotencyKey: 'x2', qtyDelta: 0, reason: 'waste' })).status, 400);
  assert.equal((await adj({ idempotencyKey: 'x3', qtyDelta: -100, reason: 'waste' })).status, 201);
  assert.equal((await adj({ idempotencyKey: 'x3', qtyDelta: -100, reason: 'waste' })).status, 200);
  const row = (await stock(t))[0];
  assert.equal(row.qty, 900);
  assert.equal(row.valueMinor, 45000);
  assert.ok((await api(t.owner, 'GET', '/stock/movements')).body.some((m: any) => m.reason === 'waste' && m.qty === -100));
});

test('food cost report reconciles revenue, cost and flags items without recipes', async () => {
  const t = await setup('i6');
  await receipt(t, t.beef, 1000, 50000, 'a');
  const salad = (await api(t.owner, 'POST', '/menu/items', { name: 'Salad', priceMinor: 50000, station: 'kitchen' })).body;
  await api(t.owner, 'POST', `/menu/items/${t.burger.id}/recipe`, { lines: [{ ingredientId: t.beef.id, qty: 200 }] });
  const o1 = await order(t, 1, 'o1');
  const o2 = (await api(t.owner, 'POST', '/orders', { idempotencyKey: 'o2', outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: salad.id, qty: 1 }] })).body;
  for (const o of [o1, o2]) await api(t.owner, 'POST', `/orders/${o.id}/status`, { status: 'preparing' });
  const rep = (await api(t.owner, 'GET', '/reports/food-cost')).body;
  assert.equal(rep.revenueMinor, 200000);
  assert.equal(rep.costMinor, 10000);
  assert.equal(rep.foodCostBp, 500);
  assert.deepEqual(rep.itemsWithoutRecipe, ['Salad']);
});

test('inventory is tenant-isolated and gated by the plan', async () => {
  const a = await setup('i7a');
  const b = await setup('i7b');
  assert.equal((await api(b.owner, 'POST', '/stock/receipts', { idempotencyKey: 'z', outletId: a.outlet.id, ingredientId: b.beef.id, qty: 1, totalCostMinor: 1 })).status, 400);
  assert.equal((await api(b.owner, 'POST', '/stock/receipts', { idempotencyKey: 'z2', outletId: b.outlet.id, ingredientId: a.beef.id, qty: 1, totalCostMinor: 1 })).status, 400);
  assert.equal((await api(b.owner, 'POST', `/menu/items/${a.burger.id}/recipe`, { lines: [{ ingredientId: b.beef.id, qty: 1 }] })).status, 404);
  await receipt(a, a.beef, 10, 100, 'k');
  assert.deepEqual(await stock(b), []);
  assert.deepEqual((await api(b.owner, 'GET', '/stock/movements')).body, []);

  const c = await setup('i7c', 'nopos-inv');
  assert.equal((await api(c.owner, 'GET', '/ingredients')).status, 402);
});

test('transfers move quantity and value between outlets, block overdraw, and are idempotent', async () => {
  const t = await setup('i8');
  const o2 = (await api(t.owner, 'POST', '/outlets', { name: 'Kandy' })).body;
  await receipt(t, t.beef, 1000, 50000, 'a');
  const tr = (body: object) => api(t.owner, 'POST', '/stock/transfers', { fromOutletId: t.outlet.id, toOutletId: o2.id, ingredientId: t.beef.id, ...body });
  assert.equal((await tr({ idempotencyKey: 't1', qty: 400 })).status, 201);
  assert.equal((await tr({ idempotencyKey: 't1', qty: 400 })).status, 200);
  assert.equal((await tr({ idempotencyKey: 't2', qty: 601 })).body.error, 'insufficient_stock');
  assert.equal((await api(t.owner, 'POST', '/stock/transfers', { idempotencyKey: 't3', fromOutletId: t.outlet.id, toOutletId: t.outlet.id, ingredientId: t.beef.id, qty: 1 })).status, 400);
  const rows = await stock(t);
  const src = rows.find(r => r.outletId === t.outlet.id), dst = rows.find(r => r.outletId === o2.id);
  assert.deepEqual([src.qty, src.valueMinor, dst.qty, dst.valueMinor], [600, 30000, 400, 20000]);
});

test('stock counts post the variance as a count correction; transfers cannot cross tenants', async () => {
  const t = await setup('i9');
  const other = await setup('i9b');
  await receipt(t, t.beef, 1000, 50000, 'a');
  const count = (n: number, key: string) => api(t.owner, 'POST', '/stock/counts', { idempotencyKey: key, outletId: t.outlet.id, ingredientId: t.beef.id, countedQty: n });
  const r = await count(900, 'c1');
  assert.equal(r.body.varianceQty, -100);
  assert.equal(r.body.varianceValueMinor, -5000);
  assert.equal((await count(900, 'c1')).status, 200);
  assert.equal((await count(900, 'c2')).body.varianceQty, 0);
  assert.equal((await count(-1, 'c3')).status, 400);
  assert.equal((await stock(t))[0].qty, 900);
  assert.equal((await api(t.owner, 'POST', '/stock/transfers', { idempotencyKey: 'x', fromOutletId: t.outlet.id, toOutletId: other.outlet.id, ingredientId: t.beef.id, qty: 1 })).status, 400);
});
