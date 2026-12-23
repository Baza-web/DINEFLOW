// Hotel: rooms are never sold twice, the guest's bill and the ledger always agree, and a restaurant
// bill signed to a room is paid once, at checkout.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { createPool, withTenant } from '../src/db.ts';
import * as F from '../src/foundation.ts';
import { chargePastNights } from '../src/hotel-pg.ts';
import { runMonitor } from '../src/monitor.ts';

const pool = createPool(process.env.DATABASE_URL ?? 'postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev');
let server: Server;
let base: string;

before(async () => {
  await F.seedPlans(pool, [
    { code: 'hotel', name: 'hotel', modules: ['organisation', 'pos', 'inventory', 'finance', 'hotel'], limits: {} },
    { code: 'pro', name: 'pro', modules: ['organisation', 'pos'], limits: {} },
  ]);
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
const plus = (iso: string, days: number) => new Date(Date.parse(iso) + days * 86_400_000).toISOString().slice(0, 10);

async function setup(name: string, rooms = ['101', '102'], planCode = 'hotel') {
  const admin = await login('platform', 'root@dineflow', 'platform-pass');
  const r = await api(admin, 'POST', '/platform/tenants', { name, country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode, ownerEmail: `o@${name}`, ownerPassword: 'owner-pass-1' });
  const tenantId = r.body.tenant.id as string;
  const owner = await login(tenantId, `o@${name}`, 'owner-pass-1');
  const outlet = (await api(owner, 'POST', '/outlets', { name: 'Beach Hotel' })).body;
  const call = (method: string, path: string, body?: object) => api(owner, method, path, body);
  if (planCode !== 'hotel') return { tenantId, owner, outlet, call, typeId: '', today: '' };
  const typeId = (await call('POST', '/hotel/room-types', { outletId: outlet.id, name: 'Deluxe', sleeps: 2, rateMinor: 10000 })).body.id as string;
  assert.equal((await call('POST', '/hotel/rooms', { roomTypeId: typeId, numbers: rooms })).status, 201);
  return { tenantId, owner, outlet, call, typeId, today: (await call('GET', '/hotel/setup')).body.today as string };
}
type T = Awaited<ReturnType<typeof setup>>;
const book = (t: T, from: number, nights: number, extra: object = {}) => t.call('POST', '/hotel/bookings', {
  idempotencyKey: key(), outletId: t.outlet.id, roomTypeId: t.typeId, arrival: plus(t.today, from), departure: plus(t.today, from + nights), guest: { name: 'Ama Perera', phone: '0771234567' }, guestsCount: 2, ...extra });
const act = (t: T, id: string, what: string, body: object = {}) => t.call('POST', `/hotel/bookings/${id}/${what}`, body);
const pay = (t: T, id: string, amountMinor: number, method = 'cash', idempotencyKey = key()) => act(t, id, 'payments', { idempotencyKey, amountMinor, method });
async function balances(t: T): Promise<Record<string, number>> {
  const tb = (await t.call('GET', '/reports/trial-balance')).body;
  assert.equal(tb.balanced, true);
  return Object.fromEntries(tb.rows.map((r: any) => [r.code, r.debitMinor - r.creditMinor]));
}
// Moves a stay into the past, as if the days had gone by.
const daysPass = (t: T, id: string, days: number) => withTenant(pool, t.tenantId, async c => {
  await c.query('UPDATE bookings SET arrival = arrival - $2::int, departure = departure - $2::int WHERE id = $1', [id, days]);
  const nights = (await c.query('DELETE FROM booking_nights WHERE booking_id = $1 RETURNING *', [id])).rows;
  for (const x of nights) await c.query('INSERT INTO booking_nights (tenant_id, booking_id, night, rate_minor, charged, total_minor, net_minor) VALUES ($1,$2,$3::date - $4::int,$5,$6,$7,$8)', [x.tenant_id, id, x.night, days, x.rate_minor, x.charged, x.total_minor, x.net_minor]);
});

test('the last room can be sold only once, however many people try at the same moment', async () => {
  const t = await setup('race', ['1', '2', '3']);
  const rs = await Promise.all(Array.from({ length: 10 }, () => book(t, 5, 2)));
  assert.deepEqual(rs.map(r => r.status).sort(), [201, 201, 201, 409, 409, 409, 409, 409, 409, 409]);
  assert.equal(new Set(rs.filter(r => r.status === 201).map(r => r.body.roomNumber)).size, 3);
  assert.ok(rs.filter(r => r.status === 409).every(r => r.body.error === 'room_not_available'));
  // The departure day is free for the next arrival.
  assert.equal((await book(t, 7, 1)).status, 201);
});

test('the same booking request sent twice makes one booking', async () => {
  const t = await setup('twice');
  const idempotencyKey = key();
  const rs = await Promise.all([1, 2, 3].map(() => book(t, 1, 1, { idempotencyKey })));
  assert.deepEqual(rs.map(r => r.status).sort(), [200, 200, 201]);
  assert.equal(new Set(rs.map(r => r.body.id)).size, 1);
});

test('nights are priced by season, then weekend, then the normal rate', async () => {
  const t = await setup('rates');
  const friday = Array.from({ length: 7 }, (_, i) => i + 1).find(i => new Date(plus(t.today, i)).getUTCDay() === 5)!;
  await t.call('POST', `/hotel/room-types/${t.typeId}`, { name: 'Deluxe', sleeps: 2, rateMinor: 10000, weekendRateMinor: 15000 });
  const season = { roomTypeId: t.typeId, name: 'Festival', firstNight: plus(t.today, friday + 1), lastNight: plus(t.today, friday + 1), rateMinor: 30000 };
  assert.equal((await t.call('POST', '/hotel/rates', season)).status, 201);
  assert.equal((await t.call('POST', '/hotel/rates', season)).body.error, 'rate_dates_overlap');
  const b = (await book(t, friday, 3)).body; // Fri, Sat (festival), Sun
  assert.deepEqual(b.nights.map((x: any) => x.rateMinor), [15000, 30000, 10000]);
  assert.equal(b.dueMinor, 55000);
});

test('deposit, restaurant bill signed to the room, nights and checkout all meet in one bill', async () => {
  const t = await setup('stay');
  await t.call('POST', '/shifts', { outletId: t.outlet.id, openingFloatMinor: 1000 });
  const b = (await book(t, 0, 2)).body;
  const depositKey = key();
  assert.equal((await pay(t, b.id, 5000, 'cash', depositKey)).status, 201);
  assert.equal((await pay(t, b.id, 5000, 'cash', depositKey)).body.dueMinor, 15000);
  assert.equal((await balances(t))['2300'], -5000);

  assert.equal((await act(t, b.id, 'check-in')).body.status, 'in_house');
  let bal = await balances(t);
  assert.equal(bal['2300'], 0);
  assert.equal(bal['1150'], -5000);

  const item = (await t.call('POST', '/menu/items', { name: 'Dinner', priceMinor: 3000 })).body;
  const order = (await t.call('POST', '/orders', { idempotencyKey: key(), outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: item.id, qty: 1 }] })).body;
  const roomKey = key();
  const signed = await Promise.all([1, 2].map(() => t.call('POST', `/orders/${order.id}/payments`, { idempotencyKey: roomKey, method: 'room', bookingId: b.id, amountMinor: 3000 })));
  assert.deepEqual(signed.map(r => r.status).sort(), [200, 201]);
  bal = await balances(t);
  assert.equal(bal['4000'], -3000);
  assert.equal(bal['1150'], -2000);
  assert.equal(bal['1010'], 0);

  // One dish was wrong: the refund comes off the room bill, not out of the drawer.
  const paid = (await t.call('GET', `/orders/${order.id}`)).body.payments[0];
  assert.equal((await t.call('POST', `/orders/${order.id}/refunds`, { idempotencyKey: key(), paymentId: paid.id, amountMinor: 500, reason: 'cold' })).status, 201);
  await t.call('POST', `/orders/${order.id}/discount`, { amountMinor: 500, reason: 'cold' });
  assert.equal((await t.call('POST', `/orders/${order.id}/status`, { status: 'completed' })).status, 200);
  assert.equal((await act(t, b.id, 'charges', { idempotencyKey: key(), description: 'Laundry', amountMinor: 700 })).status, 201);

  assert.equal((await act(t, b.id, 'check-out')).body.error, 'leaving_early');
  await daysPass(t, b.id, 2);
  assert.equal(await chargePastNights(pool), 2);
  assert.equal(await chargePastNights(pool), 0);
  assert.equal((await act(t, b.id, 'check-out')).body.error, 'bill_not_settled');
  const due = (await t.call('GET', `/hotel/bookings/${b.id}`)).body.dueMinor;
  assert.equal(due, 20000 + 3000 - 500 + 700 - 5000);
  assert.equal((await pay(t, b.id, due + 1, 'card')).body.error, 'exceeds_outstanding');
  assert.equal((await pay(t, b.id, due, 'card')).status, 201);
  assert.equal((await act(t, b.id, 'check-out')).body.status, 'checked_out');

  bal = await balances(t);
  assert.equal(bal['1150'], 0);
  assert.equal(bal['4300'], -20000);
  assert.equal(bal['4400'], -700);
  assert.equal(bal['4100'], 500);
  const shift = (await t.call('GET', '/shifts')).body[0];
  assert.equal(shift.expectedMinor, 6000); // the float and the cash deposit
  assert.equal((await t.call('POST', `/orders/${order.id}/refunds`, { idempotencyKey: key(), paymentId: paid.id, amountMinor: 500, reason: 'late' })).body.error, 'guest_checked_out');
  assert.equal((await act(t, b.id, 'refunds', { idempotencyKey: key(), method: 'card', amountMinor: 500, reason: 'late complaint' })).body.balanceMinor, 0);
  assert.equal((await t.call('GET', '/hotel/setup')).body.rooms.find((r: any) => r.id === b.roomId).housekeeping, 'dirty');
});

test('checking in needs a clean, empty room on the right day', async () => {
  const t = await setup('arrive', ['1']);
  const early = (await book(t, 1, 1)).body;
  assert.equal((await act(t, early.id, 'check-in')).body.error, 'not_arrival_day');
  const b = (await book(t, 0, 1)).body;
  await t.call('POST', `/hotel/rooms/${b.roomId}/housekeeping`, { status: 'dirty' });
  assert.equal((await act(t, b.id, 'check-in')).body.error, 'room_not_clean');
  await t.call('POST', `/hotel/rooms/${b.roomId}/housekeeping`, { status: 'clean' });
  assert.equal((await act(t, b.id, 'check-in')).status, 200);
  // The first guest is still in the room the next day.
  await daysPass(t, b.id, 1);
  await withTenant(pool, t.tenantId, c => c.query('UPDATE bookings SET arrival = arrival - 1, departure = departure - 1 WHERE id = $1', [early.id]));
  assert.equal((await act(t, early.id, 'check-in')).body.error, 'room_occupied');
});

test('a stay can be moved and extended, but not onto someone else', async () => {
  const t = await setup('move');
  const a = (await book(t, 1, 2, { roomId: undefined })).body;
  const b = (await book(t, 3, 2)).body;
  assert.equal(a.roomNumber, b.roomNumber);
  assert.equal((await act(t, a.id, 'change', { departure: plus(t.today, 4) })).body.error, 'room_not_available');
  const other = (await t.call('GET', '/hotel/setup')).body.rooms.find((r: any) => r.number !== a.roomNumber);
  const moved = (await act(t, a.id, 'change', { departure: plus(t.today, 4), roomId: other.id })).body;
  assert.equal(moved.roomNumber, other.number);
  assert.equal(moved.dueMinor, 30000);
  assert.equal((await t.call('POST', `/hotel/rooms/${other.id}`, { inService: false })).body.error, 'room_has_bookings');
  // Paid in full, then shortened: only the difference can be handed back.
  await pay(t, a.id, 30000, 'bank');
  const shorter = (await act(t, a.id, 'change', { departure: plus(t.today, 3) })).body;
  assert.equal(shorter.dueMinor, -10000);
  assert.equal((await act(t, a.id, 'refunds', { idempotencyKey: key(), method: 'bank', amountMinor: 10001, reason: 'x' })).body.error, 'exceeds_refundable');
  assert.equal((await act(t, a.id, 'refunds', { idempotencyKey: key(), method: 'bank', amountMinor: 10000, reason: 'shorter stay' })).body.dueMinor, 0);
});

test('cancelling keeps what the hotel is owed, returns the rest and frees the room', async () => {
  const t = await setup('cancel', ['1']);
  const b = (await book(t, 2, 2)).body;
  await pay(t, b.id, 8000, 'card');
  assert.equal((await act(t, b.id, 'cancel', { keepMinor: 9000, method: 'card', reason: 'x' })).body.error, 'exceeds_deposit');
  assert.equal((await act(t, b.id, 'cancel', { keepMinor: 3000, reason: 'x' })).body.error, 'refund_method_needed');
  const c = (await act(t, b.id, 'cancel', { keepMinor: 3000, method: 'card', reason: 'changed plans' })).body;
  assert.equal(c.status, 'cancelled');
  assert.equal(c.balanceMinor, 0);
  const bal = await balances(t);
  assert.equal(bal['2300'], 0);
  assert.equal(bal['4500'], -3000);
  assert.equal(bal['1010'], 3000);
  assert.equal((await book(t, 2, 2)).status, 201);
  assert.equal((await act(t, b.id, 'check-in')).body.error, 'booking_closed');
});

test('cleaning a room uses its supplies from stock, once', async () => {
  const t = await setup('clean', ['1']);
  const soap = (await t.call('POST', '/ingredients', { name: 'Soap', unit: 'each' })).body;
  await t.call('POST', '/stock/receipts', { idempotencyKey: key(), outletId: t.outlet.id, ingredientId: soap.id, qty: 10, totalCostMinor: 5000 });
  await t.call('POST', `/hotel/room-types/${t.typeId}`, { name: 'Deluxe', sleeps: 2, rateMinor: 10000, supplies: [{ ingredientId: soap.id, qty: 2 }] });
  const roomId = (await t.call('GET', '/hotel/setup')).body.rooms[0].id;
  await t.call('POST', `/hotel/rooms/${roomId}/housekeeping`, { status: 'dirty' });
  await Promise.all([1, 2, 3].map(() => t.call('POST', `/hotel/rooms/${roomId}/housekeeping`, { status: 'clean' })));
  assert.equal((await t.call('GET', '/stock')).body[0].qty, 8);
  const bal = await balances(t);
  assert.equal(bal['5150'], 1000);
  assert.equal(bal['1200'], 4000);
});

test('occupancy report counts each sold night once', async () => {
  const t = await setup('report');
  await book(t, 0, 2);
  await book(t, 1, 1);
  const r = (await t.call('GET', `/hotel/report?from=${t.today}&to=${plus(t.today, 1)}`)).body;
  assert.equal(r.sold, 3);
  assert.equal(r.occupancyBp, 7500);
  assert.equal(r.averageRateMinor, 10000);
  assert.equal(r.revenuePerRoomMinor, 7500);

  // One room let twice tonight is one room sold, and a guest who never came is none.
  const u = await setup('report-day', ['1']);
  const first = (await book(u, 0, 1)).body;
  await act(u, first.id, 'check-in');
  await pay(u, first.id, 10000);
  assert.equal((await act(u, first.id, 'check-out')).status, 200);
  assert.equal((await book(u, 0, 1)).status, 201);
  const tonight = (await u.call('GET', `/hotel/report?from=${u.today}&to=${u.today}`)).body;
  assert.deepEqual([tonight.sold, tonight.occupancyBp, tonight.revenueMinor], [1, 10000, 20000]);
  const never = (await book(u, 1, 1)).body;
  await daysPass(u, never.id, 6);
  assert.equal((await u.call('GET', `/hotel/report?from=${plus(u.today, -5)}&to=${plus(u.today, -5)}`)).body.sold, 0);
});

const orderToRoom = async (t: T, bookingId: string, priceMinor: number) => {
  const item = (await t.call('POST', '/menu/items', { name: `Dish ${key()}`, priceMinor })).body;
  const order = (await t.call('POST', '/orders', { idempotencyKey: key(), outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: item.id, qty: 1 }] })).body;
  const p = await t.call('POST', `/orders/${order.id}/payments`, { idempotencyKey: key(), method: 'room', bookingId, amountMinor: priceMinor });
  assert.equal(p.status, 201);
  return { id: order.id as string, refund: async (amountMinor: number) => t.call('POST', `/orders/${order.id}/refunds`, { idempotencyKey: key(), paymentId: (await t.call('GET', `/orders/${order.id}`)).body.payments[0].id, amountMinor, reason: 'cold' }) };
};
const staff = async (t: T, email: string, permissions: string[]) => {
  const role = (await t.call('POST', '/roles', { name: email, permissions })).body;
  await t.call('POST', '/users', { email, password: 'staff-pass-1', roleIds: [role.id] });
  const token = await login(t.tenantId, email, 'staff-pass-1');
  return (method: string, path: string, body?: object) => api(token, method, path, body);
};

test('only money a guest has paid can be paid back, and too much taken off goes back on the bill', async () => {
  const t = await setup('back');
  const b = (await book(t, 0, 1)).body;
  await act(t, b.id, 'check-in');
  const dinner = await orderToRoom(t, b.id, 3000);
  await act(t, b.id, 'adjustments', { idempotencyKey: key(), amountMinor: 13000, reason: 'bad stay' });
  assert.equal((await dinner.refund(3000)).status, 201);
  const now = (await t.call('GET', `/hotel/bookings/${b.id}`)).body;
  assert.deepEqual([now.dueMinor, now.refundableMinor], [-3000, 0]);
  assert.equal((await act(t, b.id, 'refunds', { idempotencyKey: key(), method: 'cash', amountMinor: 1, reason: 'x' })).body.error, 'exceeds_refundable');
  const out = await act(t, b.id, 'check-out');
  assert.equal(out.body.status, 'checked_out');
  assert.equal(out.body.balanceMinor, 0);
  const bal = await balances(t);
  assert.deepEqual([bal['1000'], bal['1150'], bal['4300']], [0, 0, -10000]);
});

test('paying a deposit back, and a dearer room at the old price, need their own permission', async () => {
  const t = await setup('desk');
  const suite = (await t.call('POST', '/hotel/room-types', { outletId: t.outlet.id, name: 'Suite', sleeps: 2, rateMinor: 50000 })).body.id;
  await t.call('POST', '/hotel/rooms', { roomTypeId: suite, numbers: ['901'] });
  const roomId = (await t.call('GET', '/hotel/setup')).body.rooms.find((r: any) => r.number === '901').id;
  const desk = await staff(t, 'desk', ['hotel.booking.view', 'hotel.booking.manage', 'hotel.folio.payment']);
  const b = (await book(t, 1, 1)).body;
  await pay(t, b.id, 4000, 'card');
  const refused = await desk('POST', `/hotel/bookings/${b.id}/cancel`, { keepMinor: 0, method: 'cash', reason: 'x' });
  assert.deepEqual([refused.status, refused.body.error], [403, 'refund_needs_permission']);
  const upgrade = await desk('POST', `/hotel/bookings/${b.id}/change`, { roomId });
  assert.deepEqual([upgrade.status, upgrade.body.error], [403, 'price_needs_permission']);
  assert.equal((await desk('POST', `/hotel/bookings/${b.id}/change`, { roomId, reprice: true })).body.dueMinor, 46000);
  assert.equal((await desk('POST', `/hotel/bookings/${b.id}/cancel`, { keepMinor: 4000, reason: 'x' })).status, 200);
  const c = (await book(t, 1, 1)).body;
  assert.equal((await act(t, c.id, 'change', { roomId })).body.dueMinor, 10000, 'someone who may set prices can give the upgrade away');
});

test('a guest cannot leave with nights or orders left hanging', async () => {
  const t = await setup('leave', ['1']);
  const b = (await book(t, 0, 1)).body;
  await act(t, b.id, 'check-in');
  const dinner = await orderToRoom(t, b.id, 3000);
  await pay(t, b.id, 13000, 'card');
  assert.equal((await act(t, b.id, 'check-out')).body.error, 'orders_unfinished');
  await t.call('POST', `/orders/${dinner.id}/status`, { status: 'completed' });
  await daysPass(t, b.id, 3);
  assert.equal((await act(t, b.id, 'check-out')).body.error, 'stayed_past_departure');
  const free = async () => (await t.call('GET', `/hotel/availability?outletId=${t.outlet.id}&arrival=${t.today}&departure=${plus(t.today, 1)}`)).body[0].rooms.length;
  assert.equal(await free(), 0, 'the guest is still in the room');
  assert.equal((await act(t, b.id, 'check-out', { leftOnTime: true })).body.status, 'checked_out');
  assert.equal(await free(), 1);
});

test('a guest who arrives after midnight can still check in for the night before', async () => {
  const t = await setup('late');
  const b = (await book(t, 0, 1)).body;
  await daysPass(t, b.id, 1);
  const r = (await act(t, b.id, 'check-in')).body;
  assert.equal(r.status, 'in_house');
  assert.equal(r.balanceMinor, 10000);
  const missed = (await book(t, 0, 1)).body;
  await daysPass(t, missed.id, 2);
  assert.equal((await act(t, missed.id, 'check-in')).body.error, 'stay_is_over');
});

test('one booking that fails does not stop the night audit for the others', async () => {
  await chargePastNights(pool); // clears what other tests left
  const [bad, good] = [await setup('audit-bad'), await setup('audit-good')];
  const [x, y] = [(await book(bad, 0, 2)).body, (await book(good, 0, 2)).body];
  for (const [t, b] of [[bad, x], [good, y]] as const) { await act(t, b.id, 'check-in'); await daysPass(t, b.id, 1); }
  await withTenant(pool, bad.tenantId, c => c.query(`UPDATE bookings SET checked_in_by = NULL WHERE id = $1`, [x.id]));
  await assert.rejects(chargePastNights(pool), /1 of 2 bookings failed/);
  assert.equal((await good.call('GET', `/hotel/bookings/${y.id}`)).body.balanceMinor, 10000);
  await withTenant(pool, bad.tenantId, c => c.query(`UPDATE bookings SET checked_in_by = created_by WHERE id = $1`, [x.id]));
  assert.equal(await chargePastNights(pool), 1);
});

test('things done at the same moment wait for each other instead of failing', async () => {
  const t = await setup('busy', ['1', '2', '3', '4']);
  const soap = (await t.call('POST', '/ingredients', { name: 'Soap', unit: 'each' })).body;
  await t.call('POST', '/stock/receipts', { idempotencyKey: key(), outletId: t.outlet.id, ingredientId: soap.id, qty: 1000, totalCostMinor: 5000 });
  await t.call('POST', `/hotel/room-types/${t.typeId}`, { name: 'Deluxe', sleeps: 2, rateMinor: 10000, supplies: [{ ingredientId: soap.id, qty: 1 }] });
  const rooms = (await t.call('GET', '/hotel/setup')).body.rooms;
  const answered = (what: string, rs: { status: number; body: any }[], allowed: string[] = []) => { for (const r of rs) assert.ok(r.status < 300 || allowed.includes(r.body.error), `${what}: ${r.status} ${JSON.stringify(r.body)}`); };

  for (let i = 0; i < 15; i++) {
    const b = (await book(t, 30 + i * 3, 1)).body;
    answered('change and book', await Promise.all([act(t, b.id, 'change', { departure: plus(t.today, 32 + i * 3) }), book(t, 30 + i * 3, 1)]));

    const stay = (await book(t, 0, 1)).body;
    answered('check in', [await act(t, stay.id, 'check-in')]);
    const other = rooms.find((r: any) => r.id !== stay.roomId).id;
    answered('move and charge', await Promise.all([act(t, stay.id, 'change', { roomId: other }), act(t, stay.id, 'charges', { idempotencyKey: key(), description: 'Laundry', amountMinor: 500 })]));
    answered('pay', [await pay(t, stay.id, 10500, 'card')]);
    answered('check out and clean', await Promise.all([act(t, stay.id, 'check-out'), t.call('POST', `/hotel/rooms/${other}/housekeeping`, { status: 'dirty' }).then(() => t.call('POST', `/hotel/rooms/${other}/housekeeping`, { status: 'clean' }))]));
    for (const r of rooms) await t.call('POST', `/hotel/rooms/${r.id}/housekeeping`, { status: 'clean' });

    const shift = (await t.call('POST', '/shifts', { outletId: t.outlet.id, openingFloatMinor: 0, note: 'x' })).body;
    const gone = (await book(t, 200, 1)).body;
    await pay(t, gone.id, 2000);
    answered('cancel and close the drawer', await Promise.all([act(t, gone.id, 'cancel', { keepMinor: 500, method: 'cash', reason: 'x' }), t.call('POST', `/shifts/${shift.id}/close`, { countedMinor: 2000, bankedMinor: 2000, note: 'x' })]));
  }
  await balances(t);
});

test('hotel data and actions stay inside the plan, the role and the tenant', async () => {
  const [a, b, street] = [await setup('ten-a'), await setup('ten-b'), await setup('ten-c', [], 'pro')];
  const booking = (await book(a, 0, 1)).body;
  assert.equal((await b.call('GET', `/hotel/bookings/${booking.id}`)).status, 404);
  assert.equal((await act(b, booking.id, 'check-in')).status, 404);
  assert.equal((await book(b, 0, 1, { roomTypeId: a.typeId })).body.error, 'invalid_room');
  assert.equal((await b.call('GET', '/guests?q=Ama')).body.length, 0);
  assert.equal((await street.call('GET', '/hotel/setup')).status, 402);

  const role = (await a.call('POST', '/roles', { name: 'Desk', permissions: ['hotel.booking.view', 'hotel.booking.manage'] })).body;
  await a.call('POST', '/users', { email: 'desk@a', password: 'desk-pass-1', roleIds: [role.id] });
  const desk = await login(a.tenantId, 'desk@a', 'desk-pass-1');
  assert.equal((await api(desk, 'POST', `/hotel/bookings/${booking.id}/adjustments`, { idempotencyKey: key(), amountMinor: 1, reason: 'x' })).status, 403);
  assert.equal((await api(desk, 'POST', '/hotel/bookings', { idempotencyKey: key(), outletId: a.outlet.id, roomTypeId: a.typeId, arrival: a.today, departure: plus(a.today, 1), guest: { name: 'X' }, guestsCount: 1, rateMinor: 1 })).status, 403);

  const cleaning = (await a.call('POST', '/roles', { name: 'Cleaning', permissions: ['hotel.housekeeping.update'] })).body;
  await a.call('POST', '/users', { email: 'clean@a', password: 'clean-pass-1', roleIds: [cleaning.id] });
  const cleaner = await login(a.tenantId, 'clean@a', 'clean-pass-1');
  const seen = await api(cleaner, 'GET', '/hotel/setup');
  assert.equal(seen.body.rooms.length, 2);
  assert.ok(!JSON.stringify(seen.body).includes('Ama'), 'housekeeping sees rooms, not guests');
  assert.equal((await api(cleaner, 'GET', `/hotel/bookings/${booking.id}`)).status, 403);
  assert.equal((await api(cleaner, 'GET', '/guests?q=Ama')).status, 402, 'refused; this plan has no reservations module to allow it through either');
  assert.equal((await api(cleaner, 'POST', `/hotel/rooms/${booking.roomId}/housekeeping`, { status: 'dirty' })).status, 200);
});

test('service charge and tax on rooms: on every line, in the books, in the report, and off again when money is taken off', async () => {
  const t = await setup('roomtax');
  const VAT = { name: 'VAT', bp: 1800, onTop: false }, LEVY = { name: 'Levy', bp: 250, onTop: false };
  const before = (await book(t, 0, 1)).body;
  const rates = (body: object) => t.call('POST', `/outlets/${t.outlet.id}/stay-charges`, body);
  assert.equal((await rates({ serviceBp: 1000, taxes: [{ name: '', bp: 1, onTop: false }], taxIncluded: false })).status, 400);
  assert.equal((await rates({ serviceBp: 1000, taxes: [LEVY, VAT], taxIncluded: false, taxNumber: 'T-1' })).status, 200);
  assert.deepEqual([before.stay.totalMinor, (await t.call('GET', `/hotel/bookings/${before.id}`)).body.dueMinor], [10000, 10000], 'a booking keeps the rates it was made with');
  const outlet = (await t.call('GET', '/outlets')).body[0];
  assert.deepEqual([outlet.serviceBp, outlet.stayRates.serviceBp, outlet.taxNumber], [0, 1000, 'T-1'], 'food has its own rates');

  // 10,000 + 10% = 11,000; levy 275 and VAT 1,980 on that: 13,255 a night.
  const free = (await t.call('GET', `/hotel/availability?outletId=${t.outlet.id}&arrival=${t.today}&departure=${plus(t.today, 2)}`)).body;
  assert.equal(free[0].totalMinor, 26510);
  const b = (await book(t, 0, 2)).body;
  assert.deepEqual([b.dueMinor, b.stay.serviceMinor, b.stay.taxes.map((x: any) => x.minor)], [26510, 2000, [550, 3960]]);
  assert.equal((await pay(t, b.id, 5000)).status, 201);
  await act(t, b.id, 'check-in');
  await daysPass(t, b.id, 1);
  await chargePastNights(pool);
  // Laundry at 1,000: 100 service, 27.5 levy and 198 VAT.
  const extra = (await act(t, b.id, 'charges', { idempotencyKey: key(), description: 'Laundry', amountMinor: 1000 })).body;
  assert.equal(extra.stay.totalMinor, 26510 + 1326);
  let g = await balances(t);
  assert.deepEqual([g['4300'], g['4400'], g['4050'], g['2400']], [-10000, -1000, -1100, -(2255 + 226)]);

  // Half off: half of every charge comes off with it.
  const off = (await act(t, b.id, 'adjustments', { idempotencyKey: key(), reason: 'No hot water', amountMinor: 27836 / 2 })).body;
  assert.deepEqual([off.stay.totalMinor, off.stay.serviceMinor, off.stay.taxes.map((x: any) => x.minor)], [13918, 1050, [289, 2079]]);
  const report = async (from = t.today, to = t.today) => (await t.call('GET', `/reports/tax?from=${from}&to=${to}`)).body.outlets;
  const all = (await report(plus(t.today, -1)))[0];
  g = await balances(t);
  assert.deepEqual([all.rooms, all.taxMinor, all.serviceMinor, all.taxMinor + all.serviceMinor + all.salesMinor], [true, -g['2400']!, -g['4050']!, all.totalMinor]);
  assert.equal(all.taxes.reduce((s: number, x: any) => s + x.minor, 0), all.taxMinor);
  assert.equal((await report(plus(t.today, -1), plus(t.today, -1)))[0].taxMinor, 2255, 'a night counts on its own day');

  // Leaving a night early: the part taken off that was not needed goes back, with its charges.
  await act(t, b.id, 'change', { departure: t.today });
  const left = (await t.call('GET', `/hotel/bookings/${b.id}`)).body;
  assert.equal(left.dueMinor, 13255 + 1326 - 13918 - 5000);
  await act(t, b.id, 'refunds', { idempotencyKey: key(), method: 'cash', amountMinor: left.refundableMinor, reason: 'Left early' });
  const out = await act(t, b.id, 'check-out');
  assert.equal(out.status, 200, JSON.stringify(out.body));
  // Everything given back afterwards leaves no tax and no service charge behind.
  const paid = out.body.refundableMinor;
  if (paid) assert.equal((await act(t, b.id, 'refunds', { idempotencyKey: key(), method: 'cash', amountMinor: paid, reason: 'Complaint' })).status, 201);
  const end = (await t.call('GET', `/hotel/bookings/${b.id}`)).body;
  assert.deepEqual([end.balanceMinor, end.stay.totalMinor, end.stay.serviceMinor, end.stay.taxes.map((x: any) => x.minor)], [0, 0, 0, [0, 0]]);
  g = await balances(t);
  assert.deepEqual([g['4050'] ?? 0, g['2400'] ?? 0, g['1150'] ?? 0], [0, 0, 0]);
  assert.deepEqual((await runMonitor(pool))!.filter((x: any) => x.tenant === 'roomtax'), []);
});

test('room prices that include tax, and nights added later keep the rates of the booking', async () => {
  const t = await setup('roomtax2');
  await t.call('POST', `/outlets/${t.outlet.id}/stay-charges`, { serviceBp: 0, taxes: [{ name: 'VAT', bp: 1800, onTop: false }], taxIncluded: true });
  const b = (await book(t, 0, 1)).body;
  assert.deepEqual([b.dueMinor, b.stay.taxes[0].minor], [10000, 1525]);
  await t.call('POST', `/outlets/${t.outlet.id}/stay-charges`, { serviceBp: 1000, taxes: [], taxIncluded: false });
  const longer = (await act(t, b.id, 'change', { departure: plus(t.today, 2) })).body;
  assert.deepEqual([longer.dueMinor, longer.stay.serviceMinor, longer.stay.taxes[0].minor], [20000, 0, 3050]);
  await act(t, b.id, 'check-in');
  await daysPass(t, b.id, 1);
  await chargePastNights(pool);
  const g = await balances(t);
  assert.deepEqual([g['4300'], g['2400'], g['1150']], [-8475, -1525, 10000]);
  const r = (await t.call('GET', `/hotel/report?outletId=${t.outlet.id}&from=${plus(t.today, -1)}&to=${plus(t.today, -1)}`)).body;
  assert.equal(r.averageRateMinor, 8475, 'income is without tax');
  assert.deepEqual(await runMonitor(pool), []);
});
