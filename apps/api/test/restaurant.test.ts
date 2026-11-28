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
  store.plans.set('pro', { code: 'pro', modules: ['organisation', 'pos'], limits: {} });
  store.plans.set('orgonly', { code: 'orgonly', modules: ['organisation'], limits: {} });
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
  const burger = (await api(owner, 'POST', '/menu/items', { name: 'Burger', priceMinor: 1500, station: 'grill' })).body;
  const tea = (await api(owner, 'POST', '/menu/items', { name: 'Tea', priceMinor: 300, station: 'bar' })).body;
  return { tenantId, owner, outlet, burger, tea };
}

test('order totals use integer minor units and snapshot prices; price change does not alter existing orders', async () => {
  const t = await setup('r1');
  const o = (await api(t.owner, 'POST', '/orders', { idempotencyKey: 'k1', outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: t.burger.id, qty: 2 }, { itemId: t.tea.id, qty: 1 }] })).body;
  assert.equal(o.totalMinor, 3300);
  await api(t.owner, 'POST', `/menu/items/${t.burger.id}/price`, { priceMinor: 2000 });
  assert.equal((await api(t.owner, 'GET', `/orders/${o.id}`)).body.totalMinor, 3300);
  const o2 = (await api(t.owner, 'POST', '/orders', { idempotencyKey: 'k2', outletId: t.outlet.id, type: 'takeaway', items: [{ itemId: t.burger.id, qty: 1 }] })).body;
  assert.equal(o2.totalMinor, 2000);
  assert.equal(o2.number, 2);
});

test('order creation is idempotent and validates input', async () => {
  const t = await setup('r2');
  const body = { idempotencyKey: 'same', outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: t.tea.id, qty: 1 }] };
  const a = await api(t.owner, 'POST', '/orders', body);
  const b = await api(t.owner, 'POST', '/orders', body);
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal(b.body.id, a.body.id);
  assert.equal((await api(t.owner, 'GET', '/orders')).body.length, 1);
  for (const bad of [{ ...body, idempotencyKey: 'b1', items: [{ itemId: t.tea.id, qty: 0 }] }, { ...body, idempotencyKey: 'b2', items: [{ itemId: t.tea.id, qty: 1.5 }] },
    { ...body, idempotencyKey: 'b3', items: [] }, { ...body, idempotencyKey: 'b4', type: 'x' }, { ...body, idempotencyKey: 'b5', outletId: 'nope' }]) {
    assert.equal((await api(t.owner, 'POST', '/orders', bad)).status, 400);
  }
});

test('tenants cannot order other tenants\' items or outlets, nor read their orders', async () => {
  const a = await setup('r3a');
  const b = await setup('r3b');
  const o = (await api(a.owner, 'POST', '/orders', { idempotencyKey: 'k', outletId: a.outlet.id, type: 'dine_in', items: [{ itemId: a.tea.id, qty: 1 }] })).body;
  assert.equal((await api(b.owner, 'POST', '/orders', { idempotencyKey: 'x', outletId: b.outlet.id, type: 'dine_in', items: [{ itemId: a.tea.id, qty: 1 }] })).status, 400);
  assert.equal((await api(b.owner, 'POST', '/orders', { idempotencyKey: 'y', outletId: a.outlet.id, type: 'dine_in', items: [{ itemId: b.tea.id, qty: 1 }] })).status, 400);
  assert.equal((await api(b.owner, 'GET', `/orders/${o.id}`)).status, 404);
  assert.equal((await api(b.owner, 'POST', `/orders/${o.id}/payments`, { idempotencyKey: 'p', method: 'cash', amountMinor: 1 })).status, 404);
  assert.deepEqual((await api(b.owner, 'GET', '/kds/tickets')).body.filter((x: any) => x.orderId === o.id), []);
});

test('POS module requires the plan entitlement', async () => {
  const t = await setup('r4', 'orgonly');
  assert.equal((await api(t.owner, 'GET', '/orders')).status, 402);
});

test('orders route to one ticket per station and kitchen progress drives order status', async () => {
  const t = await setup('r5');
  const o = (await api(t.owner, 'POST', '/orders', { idempotencyKey: 'k', outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: t.burger.id, qty: 1 }, { itemId: t.tea.id, qty: 1 }] })).body;
  const grill = (await api(t.owner, 'GET', '/kds/tickets?station=grill')).body;
  const bar = (await api(t.owner, 'GET', '/kds/tickets?station=bar')).body;
  assert.equal(grill.length, 1);
  assert.equal(bar.length, 1);
  assert.equal((await api(t.owner, 'POST', `/kds/tickets/${grill[0].id}/status`, { status: 'ready' })).status, 409);
  assert.equal((await api(t.owner, 'POST', `/kds/tickets/${grill[0].id}/status`, { status: 'preparing' })).body.orderStatus, 'preparing');
  await api(t.owner, 'POST', `/kds/tickets/${grill[0].id}/status`, { status: 'ready' });
  assert.equal((await api(t.owner, 'GET', `/orders/${o.id}`)).body.status, 'preparing');
  await api(t.owner, 'POST', `/kds/tickets/${bar[0].id}/status`, { status: 'preparing' });
  assert.equal((await api(t.owner, 'POST', `/kds/tickets/${bar[0].id}/status`, { status: 'ready' })).body.orderStatus, 'ready');
});

test('payments: cash captures, card stays pending until verified, no overpay, idempotent, completion needs full payment', async () => {
  const t = await setup('r6');
  const o = (await api(t.owner, 'POST', '/orders', { idempotencyKey: 'k', outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: t.burger.id, qty: 1 }] })).body;
  const cash = await api(t.owner, 'POST', `/orders/${o.id}/payments`, { idempotencyKey: 'p1', method: 'cash', amountMinor: 500 });
  assert.equal(cash.body.status, 'captured');
  assert.equal((await api(t.owner, 'POST', `/orders/${o.id}/payments`, { idempotencyKey: 'p1', method: 'cash', amountMinor: 500 })).status, 200);
  assert.equal((await api(t.owner, 'GET', `/orders/${o.id}`)).body.paidMinor, 500);
  assert.equal((await api(t.owner, 'POST', `/orders/${o.id}/payments`, { idempotencyKey: 'p2', method: 'card', amountMinor: 1001 })).status, 409);

  const card = (await api(t.owner, 'POST', `/orders/${o.id}/payments`, { idempotencyKey: 'p3', method: 'card', amountMinor: 1000 })).body;
  assert.equal(card.status, 'pending');
  assert.equal((await api(t.owner, 'GET', `/orders/${o.id}`)).body.paidMinor, 500);

  for (const s of ['preparing', 'ready']) await api(t.owner, 'POST', `/orders/${o.id}/status`, { status: s });
  assert.equal((await api(t.owner, 'POST', `/orders/${o.id}/status`, { status: 'completed' })).body.error, 'order_not_fully_paid');
  await api(t.owner, 'POST', `/payments/${card.id}/verify`);
  assert.equal((await api(t.owner, 'POST', `/orders/${o.id}/status`, { status: 'completed' })).body.status, 'completed');
  assert.equal((await api(t.owner, 'POST', `/orders/${o.id}/status`, { status: 'preparing' })).status, 409);
});
