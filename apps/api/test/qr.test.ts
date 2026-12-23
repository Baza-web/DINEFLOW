import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { createPool, withTenant } from '../src/db.ts';
import * as F from '../src/foundation.ts';
import { runMonitor } from '../src/monitor.ts';

const pool = createPool(process.env.DATABASE_URL ?? 'postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev');
let server: Server;
let base: string;

before(async () => {
  await F.seedPlans(pool, [
    { code: 'full', name: 'full', modules: ['organisation', 'pos', 'inventory', 'dining', 'finance'], limits: {} },
    { code: 'street', name: 'street', modules: ['organisation', 'pos'], limits: {} },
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
const login = async (tenantId: string, email: string, password: string) =>
  (await api(null, 'POST', '/auth/login', { tenantId, email, password })).body.token as string;
let n = 0;
const key = () => `k${++n}`;

async function setup(name: string, planCode = 'full') {
  const admin = await login('platform', 'root@dineflow', 'platform-pass');
  const tenantId = (await api(admin, 'POST', '/platform/tenants', { name, country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode, ownerEmail: `o@${name}`, ownerPassword: 'owner-pass-1' })).body.tenant.id as string;
  const token = await login(tenantId, `o@${name}`, 'owner-pass-1');
  const own = (method: string, path: string, body?: object) => api(token, method, path, body);
  const outlet = (await own('POST', '/outlets', { name: 'Colombo' })).body;
  const kottu = (await own('POST', '/menu/items', { name: 'Kottu', priceMinor: 1000, station: 'grill' })).body;
  const tea = (await own('POST', '/menu/items', { name: 'Tea', priceMinor: 100, station: 'bar' })).body;
  const size = (await own('POST', '/menu/options', { name: 'Size', min: 1, max: 1, choices: [{ name: 'Regular' }, { name: 'Large', priceMinor: 400 }], itemIds: [kottu.id] })).body;
  if (planCode === 'full') await own('POST', '/dining/tables', { outletId: outlet.id, label: '4', seats: 4 });
  const mode = (m: string) => own('POST', `/qr/outlets/${outlet.id}`, { mode: m });
  const { codes } = (await mode('order')).body;
  const guest = (method: string, code: string, rest = '', body?: object) => api(null, method, `/guest/${code}${rest}`, body);
  const large = { itemId: kottu.id, qty: 2, choices: [size.choices[1].id] };
  const ask = (code: string, more: object = {}) => guest('POST', code, '/orders', { idempotencyKey: key(), items: [large], totalMinor: 2800, guestName: 'Nimal', ...more });
  return { admin, tenantId, own, outlet, kottu, tea, size, mode, codes, counter: codes[0].code as string, table: codes[1]?.code as string, guest, ask };
}

const brief = ({ number, status, totalMinor, paid }: any) => ({ number, status, totalMinor, paid });

test('a guest orders from a table, staff accept, and the guest follows it to paid', async () => {
  const t = await setup('q1');
  assert.deepEqual(t.codes.map((c: any) => c.table), [null, '4']);
  const menu = (await t.guest('GET', t.table)).body;
  assert.deepEqual([menu.business, menu.outlet, menu.table, menu.currency, menu.mode, menu.items.length], ['q1', 'Colombo', '4', 'LKR', 'order', 2]);
  assert.ok(!/station|uses|tenant/.test(JSON.stringify(menu)));

  const k = key();
  const sent = await Promise.all([t.ask(t.table, { idempotencyKey: k, note: 'no onions', guestName: undefined }), t.ask(t.table, { idempotencyKey: k, guestName: undefined })]);
  assert.deepEqual(sent.map(r => r.status).sort(), [200, 201]);
  assert.equal(sent[0]!.body.id, sent[1]!.body.id);
  const id = sent[0]!.body.id, look = async () => (await api(null, 'GET', `/guest/orders/${id}`)).body;
  assert.deepEqual([(await look()).status, (await look()).order], ['waiting', null]);
  assert.equal((await t.own('GET', '/orders')).body.length, 0);

  const [w] = (await t.own('GET', '/qr/orders')).body;
  assert.deepEqual([w.id, w.tableLabel, w.totalMinor, w.lines[0].name, w.lines[0].choices[0].name], [id, '4', 2800, 'Kottu', 'Large']);
  const both = await Promise.all([t.own('POST', `/qr/orders/${id}/accept`), t.own('POST', `/qr/orders/${id}/accept`)]);
  assert.deepEqual(both.map(r => r.status), [200, 200]);
  assert.equal(both[0]!.body.id, both[1]!.body.id);
  const o = both[0]!.body;
  assert.deepEqual([o.type, o.tableLabel, o.totalMinor, o.lines.length], ['dine_in', '4', 2800, 1]);
  assert.deepEqual([(await t.own('GET', '/orders')).body.length, (await t.own('GET', '/qr/orders')).body.length], [1, 0]);
  assert.deepEqual(brief((await look()).order), { number: 1, status: 'new', totalMinor: 2800, paid: false });
  await t.own('POST', `/orders/${o.id}/payments`, { idempotencyKey: key(), method: 'cash', amountMinor: 2800 });
  await t.own('POST', `/orders/${o.id}/status`, { status: 'completed' });
  assert.deepEqual(brief((await look()).order), { number: 1, status: 'completed', totalMinor: 2800, paid: true });
  assert.equal((await api(null, 'POST', `/guest/orders/${id}/cancel`)).body.status, 'accepted');
  assert.deepEqual(await runMonitor(pool), []);
});

test('at a counter the guest gives a name, which the kitchen sees', async () => {
  const t = await setup('q2', 'street');
  assert.equal((await t.ask(t.counter, { guestName: ' ' })).body.error, 'name_needed');
  const { id } = (await t.ask(t.counter)).body;
  const o = (await t.own('POST', `/qr/orders/${id}/accept`)).body;
  assert.deepEqual([o.type, o.guestName, o.tableLabel], ['takeaway', 'Nimal', null]);
  assert.equal((await t.own('GET', '/kds/tickets')).body[0].guestName, 'Nimal');
});

test('an order at a table joins the party that is seated there', async () => {
  const t = await setup('q3');
  const at = new Date(Date.now() + 5.5 * 36e5 + 6e4).toISOString();
  const r = await t.own('POST', '/dining/reservations', { idempotencyKey: key(), outletId: t.outlet.id, date: at.slice(0, 10), time: at.slice(11, 16), party: 2, minutes: 60, guest: { name: 'Kamal', phone: '0771234567' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((await t.own('POST', `/dining/reservations/${r.body.id}/seat`)).status, 200);
  const late = (await t.ask(t.table)).body.id;
  const o = (await t.own('POST', `/qr/orders/${(await t.ask(t.table)).body.id}/accept`)).body;
  const finish = () => t.own('POST', `/dining/reservations/${r.body.id}/finish`);
  assert.equal((await finish()).status, 409);
  await t.own('POST', `/orders/${o.id}/status`, { status: 'cancelled' });
  assert.equal((await finish()).status, 200);
  assert.equal((await t.own('POST', `/qr/orders/${late}/accept`)).body.error, 'guest_party_left');
});

test('nothing is made at a price or from a menu the guest did not see', async () => {
  const t = await setup('q4');
  assert.equal((await t.ask(t.table, { totalMinor: 1 })).body.error, 'menu_changed');
  const [a, b] = [(await t.ask(t.table)).body.id, (await t.ask(t.table, { items: [{ itemId: t.tea.id, qty: 1 }], totalMinor: 100 })).body.id];
  await t.own('POST', `/menu/items/${t.kottu.id}/price`, { priceMinor: 1100 });
  await t.own('POST', `/menu/items/${t.tea.id}`, { available: false });
  for (const id of [a, b]) assert.deepEqual([(await t.own('POST', `/qr/orders/${id}/accept`)).body.error, (await api(null, 'GET', `/guest/orders/${id}`)).body.status], ['guest_order_changed', 'waiting']);
  assert.equal((await t.ask(t.table, { items: [{ itemId: t.tea.id, qty: 1 }], totalMinor: 100 })).body.error, 'menu_changed');
  assert.equal((await t.guest('GET', t.table)).body.items.length, 1);
  assert.equal((await t.own('POST', `/qr/orders/${a}/decline`, { reason: 'Price changed, please order again' })).status, 200);
  assert.deepEqual([(await api(null, 'GET', `/guest/orders/${a}`)).body.status, (await api(null, 'GET', `/guest/orders/${a}`)).body.reason], ['declined', 'Price changed, please order again']);
  assert.equal((await t.own('POST', `/qr/orders/${a}/accept`)).body.error, 'guest_order_gone');
  assert.equal((await t.own('GET', '/orders')).body.length, 0);
});

test('a guest can take an order back, and one nobody answers lapses', async () => {
  const t = await setup('q5');
  const [a, b] = [(await t.ask(t.table)).body.id, (await t.ask(t.table)).body.id];
  assert.equal((await api(null, 'POST', `/guest/orders/${a}/cancel`)).body.status, 'cancelled');
  await withTenant(pool, t.tenantId, c => c.query(`UPDATE qr_orders SET created_at = now() - interval '31 minutes' WHERE id = $1`, [b]));
  assert.equal((await api(null, 'GET', `/guest/orders/${b}`)).body.status, 'expired');
  for (const id of [a, b]) assert.equal((await t.own('POST', `/qr/orders/${id}/accept`)).status, 409);
  assert.equal((await t.own('GET', '/qr/orders')).body.length, 0);
});

test('a code opens one place only, and only while it should', async () => {
  const t = await setup('q6'), other = await setup('q6b');
  const { id } = (await t.ask(t.table)).body;
  assert.equal((await api(null, 'GET', `/guest/orders/${t.outlet.id}`)).status, 404);
  assert.equal((await other.own('POST', `/qr/orders/${id}/accept`)).status, 404);
  assert.equal((await other.own('GET', `/qr/outlets/${t.outlet.id}`)).status, 404);
  assert.equal((await other.own('POST', `/qr/outlets/${t.outlet.id}`, { mode: 'off' })).status, 404);
  assert.equal((await other.ask(other.table, { items: [{ itemId: t.tea.id, qty: 1 }], totalMinor: 100 })).body.error, 'menu_changed');
  for (const path of ['/qr/orders', `/qr/outlets/${t.outlet.id}`]) assert.equal((await api(null, 'GET', path)).status, 401);
  for (const code of ['x', 'AAAAAAAAAAAA', "';--"]) assert.equal((await t.guest('GET', encodeURIComponent(code))).status, 404);

  assert.equal((await t.mode('menu')).status, 200);
  assert.equal((await t.guest('GET', t.table)).body.mode, 'menu');
  assert.equal((await t.ask(t.table)).body.error, 'ordering_closed');
  const renewed = (await t.own('POST', `/qr/codes/${t.codes[1].id}/renew`)).body.code;
  assert.deepEqual([(await t.guest('GET', t.table)).status, (await t.guest('GET', renewed)).status], [404, 200]);
  await t.mode('order');
  const again = (await t.ask(renewed)).body.id;
  await t.own('POST', `/qr/codes/${t.codes[1].id}/renew`).then(r => { t.table = r.body.code; });
  assert.deepEqual([(await api(null, 'GET', `/guest/orders/${again}`)).body.status, (await t.own('GET', '/qr/orders')).body.length], ['declined', 0]);
  assert.equal((await t.own('POST', `/qr/orders/${again}/accept`)).body.error, 'guest_order_gone');
  const last = (await t.ask(t.table)).body.id;
  await t.mode('off');
  assert.equal((await t.guest('GET', t.table)).status, 404);
  assert.equal((await api(null, 'GET', `/guest/orders/${last}`)).body.status, 'declined');
  await t.mode('order');
  await api(t.admin, 'POST', `/platform/tenants/${t.tenantId}/status`, { status: 'suspended' });
  assert.equal((await t.guest('GET', t.table)).status, 404);
});

test('a prankster cannot flood the staff', async () => {
  const t = await setup('q7');
  const all = await Promise.all(Array.from({ length: 9 }, () => t.ask(t.table)));
  assert.equal(all.filter(r => r.status === 201).length, 5);
  assert.ok(all.filter(r => r.status !== 201).every(r => r.body.error === 'too_many_waiting'));
  for (const bad of [{ items: [] }, { items: [null] }, { items: Array(31).fill({ itemId: t.tea.id, qty: 1 }) }, { items: [{ itemId: t.tea.id, qty: 100 }] }, { note: 'x'.repeat(201) }, { guestName: 'x'.repeat(41) }, { items: [{ itemId: t.tea.id, qty: 1, note: 'a\u0000b' }], totalMinor: 100 }, { totalMinor: '1' }, { idempotencyKey: 'x'.repeat(61) }]) assert.equal((await t.ask(t.counter, bad)).status, 400);
  assert.equal((await t.ask(t.counter, { extra: 'x'.repeat(60_000) })).status, 413);
  // Rubbish does not use up what the code allows, and a request that arrived is answered again even then.
  for (let i = 0; i < 70; i++) await t.ask(t.counter, { items: [] });
  const k = key(), first = await t.ask(t.counter, { idempotencyKey: k });
  assert.equal(first.status, 201);
  let blocked = 0;
  for (let i = 0; i < 70 && !blocked; i++) {
    const r = await t.ask(t.counter);
    if (r.status === 429) blocked++; else await api(null, 'POST', `/guest/orders/${r.body.id}/cancel`);
  }
  assert.equal(blocked, 1);
  assert.equal((await t.ask(t.counter, { idempotencyKey: k })).body.id, first.body.id);
});
