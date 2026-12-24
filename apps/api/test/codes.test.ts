// Codes for everything people look up by hand: what a guest may see with one, what staff find with
// one, and what a guest in a hotel room can ask for.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { createPool } from '../src/db.ts';
import * as F from '../src/foundation.ts';
import { runMonitor } from '../src/monitor.ts';

const pool = createPool(process.env.DATABASE_URL ?? 'postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev');
let server: Server;
let base: string;

before(async () => {
  await F.seedPlans(pool, [{ code: 'hotel', name: 'hotel', modules: ['organisation', 'pos', 'inventory', 'dining', 'finance', 'hotel'], limits: {} }]);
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

async function setup(name: string) {
  const admin = await login('platform', 'root@dineflow', 'platform-pass');
  const tenantId = (await api(admin, 'POST', '/platform/tenants', { name, country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode: 'hotel', ownerEmail: `o@${name}`, ownerPassword: 'owner-pass-1' })).body.tenant.id as string;
  const token = await login(tenantId, `o@${name}`, 'owner-pass-1');
  const own = (method: string, path: string, body?: object) => api(token, method, path, body);
  const hotel = (await own('POST', '/outlets', { name: 'Bay Hotel' })).body, grill = (await own('POST', '/outlets', { name: 'Grill' })).body;
  const tea = (await own('POST', '/menu/items', { name: 'Tea', priceMinor: 100, station: 'bar' })).body;
  const typeId = (await own('POST', '/hotel/room-types', { outletId: hotel.id, name: 'Deluxe', sleeps: 2, rateMinor: 10000 })).body.id as string;
  await own('POST', '/hotel/rooms', { roomTypeId: typeId, numbers: ['101', '102'] });
  const tableId = (await own('POST', '/dining/tables', { outletId: grill.id, label: '4', seats: 4 })).body.id as string;
  const { today, rooms } = (await own('GET', '/hotel/setup')).body;
  const roomId = (number: string) => rooms.find((r: any) => r.number === number).id as string;
  const staff = async (who: string, permissions: string[]) => {
    const role = (await own('POST', '/roles', { name: who, permissions })).body;
    assert.equal((await own('POST', '/users', { email: `${who}@${name}`, password: 'staff-pass-1', roleIds: [role.id] })).status, 201);
    const t = await login(tenantId, `${who}@${name}`, 'staff-pass-1');
    return (method: string, path: string, body?: object) => api(t, method, path, body);
  };
  const book = async (number: string, extra: object = {}) => (await own('POST', '/hotel/bookings', { idempotencyKey: key(), outletId: hotel.id, roomTypeId: typeId, roomId: roomId(number), arrival: today, departure: plus(today, 1), guest: { name: 'Ama Perera', phone: '0771234567' }, guestsCount: 2, ...extra })).body;
  const codes = async (on = true, serviceOutletId: string | null = grill.id) => {
    const r = await own('POST', `/qr/rooms/${hotel.id}`, { on, serviceOutletId });
    assert.equal(r.status, 200);
    return Object.fromEntries(r.body.codes.map((c: any) => [c.room, c.code])) as Record<string, string>;
  };
  return { tenantId, own, hotel, grill, tea, tableId, today, roomId, staff, book, codes };
}
const guest = (method: string, path: string, body?: object) => api(null, method, `/guest/${path}`, body);
const ask = (code: string, kind: string, more: object = {}) => guest('POST', `${code}/requests`, { idempotencyKey: key(), kind, ...more });
const order = (code: string, more: object = {}, itemId: string) => guest('POST', `${code}/orders`, { idempotencyKey: key(), items: [{ itemId, qty: 2 }], totalMinor: 200, ...more });

test('the holder of a code sees one order, booking or reservation, and nothing private', async () => {
  const t = await setup('c1');
  const o = (await t.own('POST', '/orders', { idempotencyKey: key(), outletId: t.grill.id, type: 'dine_in', tableLabel: '9', items: [{ itemId: t.tea.id, qty: 2 }] })).body;
  assert.match(o.code, /^[A-HJ-NP-Z2-9]{12}$/);
  const seen = await guest('GET', o.code);
  assert.deepEqual([seen.status, seen.body.kind, seen.body.business, seen.body.outlet, seen.body.number, seen.body.table, seen.body.totalMinor, seen.body.paid], [200, 'order', 'c1', 'Grill', o.number, '9', 200, false]);
  assert.ok(!/station|tenant|payments|costMinor/.test(JSON.stringify(seen.body)));

  const b = await t.book('101');
  const before = (await guest('GET', b.code)).body;
  assert.deepEqual([before.kind, before.guestName, before.roomType, before.room, before.dueMinor, before.paidMinor], ['booking', 'Ama Perera', 'Deluxe', null, 10000, 0]);
  await t.own('POST', `/hotel/bookings/${b.id}/check-in`);
  await t.own('POST', `/hotel/bookings/${b.id}/payments`, { idempotencyKey: key(), method: 'card', amountMinor: 4000 });
  const inside = (await guest('GET', b.code)).body;
  assert.deepEqual([inside.status, inside.room, inside.totalMinor, inside.paidMinor, inside.dueMinor], ['in_house', '101', 10000, 4000, 6000]);
  assert.ok(!/0771234567|tenant|entries/.test(JSON.stringify(inside)));

  const r = (await t.own('POST', '/dining/reservations', { idempotencyKey: key(), outletId: t.grill.id, date: plus(t.today, 3), time: '19:30', party: 4, guest: { name: 'Ruwan', phone: '0719999999' } })).body;
  const table = (await guest('GET', r.code)).body;
  assert.deepEqual([table.kind, table.guestName, table.party, table.date, table.time, table.status], ['reservation', 'Ruwan', 4, plus(t.today, 3), '19:30', 'booked']);
  assert.ok(!table.phone && !JSON.stringify(table).includes('0719999999'));
  assert.equal((await guest('GET', 'ABCDEFGHJKLM')).body.error, 'code_not_found');
  // A code only shows: nothing can be ordered or asked for with it.
  assert.equal((await ask(o.code, 'towels')).status, 404);
});

test('staff find what a code belongs to, in their own business only', async () => {
  const t = await setup('c2'), other = await setup('c2b');
  const b = await t.book('101');
  await t.own('POST', `/hotel/bookings/${b.id}/check-in`);
  const rooms = await t.codes();
  const find = async (code: string) => (await t.own('GET', `/scan/${code}`)).body;
  assert.deepEqual((({ kind, id, outletId }) => ({ kind, id, outletId }))(await find(b.code)), { kind: 'booking', id: b.id, outletId: t.hotel.id });
  const full = await find(rooms['101']!), empty = await find(rooms['102']!);
  assert.deepEqual([full.kind, full.room, full.bookingId, empty.room, empty.bookingId], ['room', '101', b.id, '102', null]);
  const table = (await t.own('POST', `/qr/outlets/${t.grill.id}`, { mode: 'order' })).body.codes;
  assert.deepEqual(table.map((c: any) => c.table), [null, '4'], 'room codes are not among the table codes');
  const r = (await t.own('POST', '/dining/reservations', { idempotencyKey: key(), outletId: t.grill.id, tableId: t.tableId, date: plus(t.today, 1), time: '12:00', party: 2, guest: { name: 'Ruwan' } })).body;
  assert.deepEqual([(await find(r.code)).kind, (await find(r.code)).date], ['reservation', plus(t.today, 1)]);
  const at = await find(table[1].code);
  assert.deepEqual([at.kind, at.table, at.reservationId, at.outletId], ['table', '4', null, t.grill.id]);
  assert.equal((await find(table[0].code)).kind, 'counter');

  assert.equal((await other.own('GET', `/scan/${b.code}`)).body.error, 'code_not_found');
  assert.equal((await api(null, 'GET', `/scan/${b.code}`)).status, 401);
});

test('a guest asks from the room, and staff do it once', async () => {
  const t = await setup('c3');
  const { 101: code } = await t.codes() as any;
  assert.equal((await ask(code, 'towels')).body.error, 'room_not_occupied');
  const b = await t.book('101');
  await t.own('POST', `/hotel/bookings/${b.id}/check-in`);
  const idempotencyKey = key();
  const first = await ask(code, 'towels', { idempotencyKey });
  assert.deepEqual([first.status, first.body.status], [201, 'waiting']);
  assert.deepEqual([(await ask(code, 'towels', { idempotencyKey })).body.id, (await ask(code, 'towels')).body.error], [first.body.id, 'already_asked']);
  assert.equal((await ask(code, 'other')).status, 400);
  assert.equal((await ask(code, 'dance')).status, 400);
  const cot = (await ask(code, 'other', { note: 'A baby cot' })).body;

  const maid = await t.staff('maid', ['hotel.housekeeping.update']), cook = await t.staff('cook', ['menu.item.view']);
  assert.deepEqual((await maid('GET', '/qr/requests')).body.map((a: any) => [a.room, a.kind, a.note]), [['101', 'towels', null], ['101', 'other', 'A baby cot']]);
  assert.equal((await cook('GET', '/qr/requests')).status, 403);
  assert.equal((await maid('POST', `/qr/rooms/${t.hotel.id}`, { on: false, serviceOutletId: null })).status, 403);
  const both = await Promise.all([maid('POST', `/qr/requests/${first.body.id}/done`), t.own('POST', `/qr/requests/${first.body.id}/done`)]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
  assert.equal((await guest('GET', `requests/${first.body.id}`)).body.status, 'done');
  assert.equal((await guest('POST', `requests/${cot.id}/cancel`)).body.status, 'cancelled');
  assert.equal((await maid('POST', `/qr/requests/${cot.id}/done`)).body.error, 'already_done');
  assert.deepEqual((await maid('GET', '/qr/requests')).body, []);
  assert.equal((await ask(code, 'towels')).status, 201, 'they can ask again once it is done');
});

test('room service: ordered from the room, cooked by the restaurant, paid on the room bill', async () => {
  const t = await setup('c4');
  const { 101: code } = await t.codes() as any;
  assert.deepEqual((({ kind, room, staying, mode, outlet }) => ({ kind, room, staying, mode, outlet }))((await guest('GET', code)).body), { kind: 'place', room: '101', staying: false, mode: 'menu', outlet: 'Bay Hotel' });
  assert.equal((await order(code, {}, t.tea.id)).body.error, 'ordering_closed');
  const b = await t.book('101');
  await t.own('POST', `/hotel/bookings/${b.id}/check-in`);
  const sent = await order(code, {}, t.tea.id);
  assert.equal(sent.status, 201);
  const [w] = (await t.own('GET', '/qr/orders')).body;
  assert.deepEqual([w.room, w.guestName, w.outletId, w.tableLabel], [true, 'Room 101', t.grill.id, null]);
  const o = (await t.own('POST', `/qr/orders/${w.id}/accept`)).body;
  assert.deepEqual([o.outletId, o.type, o.guestName], [t.grill.id, 'dine_in', 'Room 101']);
  const mine = (await guest('GET', `orders/${sent.body.id}`)).body;
  assert.deepEqual([mine.order.code, mine.atTable], [o.code, true]);
  assert.equal((await t.own('POST', `/orders/${o.id}/payments`, { idempotencyKey: key(), method: 'room', bookingId: b.id, amountMinor: 200 })).status, 201);
  assert.equal((await guest('GET', b.code)).body.dueMinor, 10200);
  await runMonitor(pool).then(r => assert.deepEqual(r, []));
});

test('after the guest leaves, nothing they sent reaches the next one', async () => {
  const t = await setup('c5');
  const { 101: code } = await t.codes() as any;
  const b = await t.book('101');
  await t.own('POST', `/hotel/bookings/${b.id}/check-in`);
  await order(code, {}, t.tea.id);
  await ask(code, 'water');
  await t.own('POST', `/hotel/bookings/${b.id}/payments`, { idempotencyKey: key(), method: 'cash', amountMinor: 10000 });
  const out = await t.own('POST', `/hotel/bookings/${b.id}/check-out`, { leftOnTime: true });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual((await t.own('GET', '/qr/requests')).body, []);
  const [w] = (await t.own('GET', '/qr/orders')).body;
  assert.equal((await t.own('POST', `/qr/orders/${w.id}/accept`)).body.error, 'guest_party_left');
  assert.equal((await ask(code, 'water')).body.error, 'room_not_occupied');
});

test('codes in the rooms: off by default, without a kitchen, switched off, replaced', async () => {
  const t = await setup('c6'), other = await setup('c6b');
  assert.deepEqual((await t.own('GET', `/qr/rooms/${t.hotel.id}`)).body, { on: false, serviceOutletId: null, codes: [] });
  assert.equal((await t.own('POST', `/qr/rooms/${t.hotel.id}`, { on: true, serviceOutletId: other.grill.id })).body.error, 'invalid_outlet');
  const first = await t.codes(true, null);
  const b = await t.book('101');
  await t.own('POST', `/hotel/bookings/${b.id}/check-in`);
  const place = (await guest('GET', first['101']!)).body;
  assert.deepEqual([place.mode, place.staying, place.items], ['off', true, []]);
  assert.equal((await ask(first['101']!, 'clean')).status, 201);
  assert.equal((await order(first['101']!, {}, t.tea.id)).body.error, 'ordering_closed');

  assert.deepEqual(await t.codes(), first, 'the printed codes stay the same');
  const sent = (await order(first['101']!, {}, t.tea.id)).body;
  await t.own('POST', `/qr/outlets/${t.grill.id}`, { mode: 'off' });
  assert.equal((await guest('GET', `orders/${sent.id}`)).body.status, 'waiting', 'the tables were switched off, not the rooms');
  await t.codes(true, null);
  assert.equal((await guest('GET', `orders/${sent.id}`)).body.status, 'declined');

  const c = (await t.own('GET', `/qr/rooms/${t.hotel.id}`)).body.codes[0];
  const manager = await t.staff('rooms', ['hotel.room.manage', 'hotel.booking.view']);
  const next = (await manager('POST', `/qr/codes/${c.id}/renew`)).body.code;
  assert.deepEqual([(await guest('GET', c.code)).status, (await guest('GET', next)).body.room], [404, '101']);
  const counter = (await t.own('POST', `/qr/outlets/${t.grill.id}`, { mode: 'menu' })).body.codes[0];
  assert.equal((await manager('POST', `/qr/codes/${counter.id}/renew`)).status, 404, 'not the codes on the tables');
  await t.codes(false, null);
  assert.equal((await guest('GET', next)).status, 404);
});
