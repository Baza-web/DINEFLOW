// Reservations: no table is promised twice, times are the restaurant's own, and a seated party's
// orders follow it from table to table until the bill is paid.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { createPool, withTenant } from '../src/db.ts';
import * as F from '../src/foundation.ts';

const pool = createPool(process.env.DATABASE_URL ?? 'postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev');
let server: Server;
let base: string;

before(async () => {
  await F.seedPlans(pool, [{ code: 'r', name: 'r', modules: ['organisation', 'pos', 'dining'], limits: {} }, { code: 'street', name: 's', modules: ['organisation', 'pos'], limits: {} }]);
  await F.seedPlatformAdmin(pool, 'root@dineflow', 'platform-pass', ['platform.tenant.manage']);
  server = createApp(pool, 'secret', { loginLimit: 1000 });
  await new Promise<void>(r => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });

const api = async (token: string | null, method: string, path: string, body?: object) => {
  const r = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: r.status, body: (await r.json()) as any };
};
const login = async (tenantId: string, email: string, password: string) => (await api(null, 'POST', '/auth/login', { tenantId, email, password })).body.token as string;
let n = 0;
const key = () => `k${++n}`;

async function setup(name: string, tables: [string, number][] = [['1', 2], ['2', 4], ['3', 6]], planCode = 'r', timezone = 'Asia/Colombo') {
  const admin = await login('platform', 'root@dineflow', 'platform-pass');
  const t = await api(admin, 'POST', '/platform/tenants', { name, country: 'LK', currency: 'LKR', timezone, planCode, ownerEmail: `o@${name}`, ownerPassword: 'owner-pass-1' });
  const tenantId = t.body.tenant.id as string;
  const owner = await login(tenantId, `o@${name}`, 'owner-pass-1');
  const call = (method: string, path: string, body?: object) => api(owner, method, path, body);
  const outlet = (await call('POST', '/outlets', { name: 'Main' })).body;
  if (planCode === 'r') for (const [label, seats] of tables) assert.equal((await call('POST', '/dining/tables', { outletId: outlet.id, label, seats })).status, 201);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date());
  const date = new Date(Date.parse(today) + 7 * 86_400_000).toISOString().slice(0, 10);
  return { tenantId, outlet, call, date, today };
}
type T = Awaited<ReturnType<typeof setup>>;
const reserve = (t: T, time: string, party: number, extra: object = {}) =>
  t.call('POST', '/dining/reservations', { idempotencyKey: key(), outletId: t.outlet.id, date: t.date, time, party, guest: { name: 'Ravi', phone: '0711111111' }, ...extra });
const act = (t: T, id: string, what: string, body: object = {}) => t.call('POST', `/dining/reservations/${id}/${what}`, body);

test('the smallest table that fits is chosen, and a table is never promised twice', async () => {
  const t = await setup('pick');
  assert.equal((await reserve(t, '19:00', 2)).body.table, '1');
  assert.equal((await reserve(t, '20:00', 2)).body.table, '2');
  assert.equal((await reserve(t, '19:30', 5)).body.table, '3');
  assert.equal((await reserve(t, '19:30', 2)).body.error, 'no_table_free');
  assert.equal((await reserve(t, '21:00', 2)).body.table, '1'); // free again the minute the first ends
  const many = await Promise.all(Array.from({ length: 8 }, () => reserve(t, '12:00', 2)));
  assert.equal(many.filter(r => r.status === 201).length, 3);
  assert.equal(new Set(many.filter(r => r.status === 201).map(r => r.body.tableId)).size, 3);
  assert.ok(many.filter(r => r.status !== 201).every(r => r.status === 409));
});

test('a repeated request makes one reservation, and times are the restaurant\'s own', async () => {
  const t = await setup('clock', [['1', 2]], 'r', 'America/New_York');
  const idempotencyKey = key();
  const rs = await Promise.all([1, 2, 3].map(() => reserve(t, '23:30', 2, { idempotencyKey })));
  assert.deepEqual(rs.map(r => r.status).sort(), [200, 200, 201]);
  assert.deepEqual([rs[0]!.body.date, rs[0]!.body.time, rs[0]!.body.minutes], [t.date, '23:30', 120]);
  const day = (await t.call('GET', `/dining/reservations?outletId=${t.outlet.id}&date=${t.date}`)).body;
  assert.equal(day.length, 1);
  assert.equal((await reserve(t, '10:00', 2, { date: '2020-01-01' })).body.error, 'time_in_past');
});

test('a chosen table may be small for the party, but must be free', async () => {
  const t = await setup('chosen');
  const small = (await t.call('GET', `/dining/tables?outletId=${t.outlet.id}`)).body[0];
  assert.equal((await reserve(t, '19:00', 8)).body.error, 'no_table_free');
  assert.equal((await reserve(t, '19:00', 8, { tableId: small.id })).status, 201);
  assert.equal((await reserve(t, '20:00', 2, { tableId: small.id })).body.error, 'table_not_free');
  assert.equal((await t.call('POST', `/dining/tables/${small.id}`, { label: '1', seats: 2, active: false })).body.error, 'table_has_reservations');
});

test('seat, order, change table, pay, and only then free the table', async () => {
  const t = await setup('seat');
  const r = (await reserve(t, '19:00', 2)).body, other = (await reserve(t, '21:00', 2, { tableId: undefined })).body;
  assert.equal(other.table, '1');
  const item = (await t.call('POST', '/menu/items', { name: 'Curry', priceMinor: 1000 })).body;
  const order = { outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: item.id, qty: 1 }], reservationId: r.id };
  assert.equal((await t.call('POST', '/orders', { ...order, idempotencyKey: key() })).body.error, 'invalid_reservation');
  assert.equal((await act(t, r.id, 'seat')).body.status, 'seated');
  assert.equal((await act(t, other.id, 'seat')).body.error, 'table_occupied');
  assert.equal((await act(t, r.id, 'cancel')).body.error, 'reservation_closed');
  const o = (await t.call('POST', '/orders', { ...order, idempotencyKey: key() })).body;
  assert.equal(o.tableLabel, '1');
  const floor = (await t.call('GET', `/dining/tables?outletId=${t.outlet.id}`)).body;
  await t.call('POST', '/outlets', { name: 'No tables' });
  assert.deepEqual((await t.call('GET', '/dining/outlets')).body, [t.outlet.id]);
  assert.equal(floor[0].seatedId, r.id);
  assert.equal(floor[0].openOrders, 1);
  const moved = (await act(t, r.id, 'change', { tableId: floor[1].id })).body;
  assert.equal(moved.table, '2');
  assert.equal((await t.call('GET', `/orders/${o.id}`)).body.tableLabel, '2');
  assert.equal((await act(t, r.id, 'finish')).body.error, 'orders_not_paid');
  await t.call('POST', `/orders/${o.id}/payments`, { idempotencyKey: key(), method: 'cash', amountMinor: 1000 });
  assert.equal((await act(t, r.id, 'finish')).body.status, 'done');
  assert.equal((await act(t, other.id, 'seat')).status, 200);
});

test('a table is not finished while any order for it is unpaid, refunded ones included', async () => {
  const t = await setup('unpaid');
  const item = (await t.call('POST', '/menu/items', { name: 'Curry', priceMinor: 1000 })).body;
  const seat = async () => { const r = (await reserve(t, '19:00', 2)).body; await act(t, r.id, 'seat'); return r.id as string; };
  const order = (reservationId: string) => t.call('POST', '/orders', { idempotencyKey: key(), outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: item.id, qty: 1 }], reservationId });
  const id = await seat();
  const o = (await order(id)).body;
  const p = (await t.call('POST', `/orders/${o.id}/payments`, { idempotencyKey: key(), method: 'cash', amountMinor: 1000 })).body;
  await t.call('POST', `/orders/${o.id}/refunds`, { idempotencyKey: key(), paymentId: p.id, amountMinor: 1000, reason: 'wrong card' });
  assert.equal((await act(t, id, 'finish')).body.error, 'orders_not_paid');
  await t.call('POST', `/orders/${o.id}/status`, { status: 'cancelled' });
  assert.equal((await act(t, id, 'finish')).status, 200);

  // An order placed just as the table is finished lands before it, which stops the finish, or not at all.
  for (let i = 0; i < 20; i++) {
    const r = await seat();
    const [placed, finished] = await Promise.all([order(r), act(t, r, 'finish')]);
    assert.equal(placed.status === 201, finished.status !== 200, `${placed.status} and ${finished.status}`);
    if (placed.status === 201) { await t.call('POST', `/orders/${placed.body.id}/status`, { status: 'cancelled' }); await act(t, r, 'finish'); }
  }
});

test('a party coming now is not given a table where walk-in guests are sitting', async () => {
  const t = await setup('walkin', [['1', 2], ['2', 2]], 'r', 'UTC');
  const item = (await t.call('POST', '/menu/items', { name: 'Tea', priceMinor: 100 })).body;
  await t.call('POST', '/orders', { idempotencyKey: key(), outletId: t.outlet.id, type: 'dine_in', tableLabel: '1', items: [{ itemId: item.id, qty: 1 }] });
  const now = new Date().toISOString();
  assert.equal((await reserve(t, now.slice(11, 16), 2, { date: now.slice(0, 10), minutes: 60 })).body.table, '2');
  assert.equal((await reserve(t, '12:00', 2)).body.table, '1');
});

test('two parties cannot be seated at one table at the same moment', async () => {
  const t = await setup('both', [['1', 4]]);
  const [a, b] = [(await reserve(t, '12:00', 2)).body, (await reserve(t, '15:00', 2)).body];
  const rs = await Promise.all([act(t, a.id, 'seat'), act(t, b.id, 'seat')]);
  assert.deepEqual(rs.map(r => r.status).sort(), [200, 409]);
});

test('a no-show frees the table; other tenants and plans see nothing', async () => {
  const [t, x, s] = [await setup('noshow', [['1', 2]]), await setup('stranger'), await setup('cart', [], 'street')];
  const r = (await reserve(t, '19:00', 2)).body;
  assert.equal((await act(x, r.id, 'cancel')).status, 404);
  assert.equal((await x.call('GET', `/dining/tables?outletId=${t.outlet.id}`)).body.length, 0);
  assert.equal((await s.call('GET', `/dining/tables?outletId=${s.outlet.id}`)).status, 402);
  assert.equal((await act(t, r.id, 'no-show')).body.status, 'no_show');
  assert.equal((await reserve(t, '19:00', 2)).status, 201);
  const guests = await withTenant(pool, t.tenantId, c => c.query('SELECT 1 FROM guests'));
  assert.equal(guests.rowCount, 1); // the same person, not one more each time
});
