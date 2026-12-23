// Ordinary mistakes with money and stock can be put right. After each one the books, the drawer and the
// records agree again, which the monitor checks independently.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { createPool, withPlatform } from '../src/db.ts';
import * as F from '../src/foundation.ts';
import { runMonitor } from '../src/monitor.ts';

const pool = createPool(process.env.DATABASE_URL ?? 'postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev');
let server: Server;
let base: string;

before(async () => {
  await F.seedPlans(pool, [
    { code: 'all', name: 'all', modules: ['organisation', 'pos', 'inventory', 'procurement', 'finance', 'hotel'], limits: {} },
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
const login = async (tenantId: string, email: string, password: string) => (await api(null, 'POST', '/auth/login', { tenantId, email, password })).body.token as string;
let n = 0;
const key = () => `k${++n}`;
const reason = 'typed wrong';

async function setup(name: string, planCode = 'all') {
  const admin = await login('platform', 'root@dineflow', 'platform-pass');
  const tenantId = (await api(admin, 'POST', '/platform/tenants', { name, country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode, ownerEmail: `o@${name}`, ownerPassword: 'owner-pass-1' })).body.tenant.id as string;
  const owner = await login(tenantId, `o@${name}`, 'owner-pass-1');
  const call = (method: string, path: string, body?: object) => api(owner, method, path, body);
  const ok = async (method: string, path: string, body?: object) => {
    const r = await call(method, path, body);
    assert.ok(r.status < 300, `${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const outlet = await ok('POST', '/outlets', { name: 'Main' });
  const staff = async (email: string, permissions: string[]) => {
    const role = await ok('POST', '/roles', { name: email, permissions });
    await ok('POST', '/users', { email, password: 'staff-pass-1', roleIds: [role.id] });
    const token = await login(tenantId, email, 'staff-pass-1');
    return (method: string, path: string, body?: object) => api(token, method, path, body);
  };
  const balance = async (code: string) => {
    const tb = await ok('GET', '/reports/trial-balance');
    assert.equal(tb.balanced, true);
    const row = tb.rows.find((r: any) => r.code === code);
    return row ? row.debitMinor - row.creditMinor : 0;
  };
  return { tenantId, call, ok, outlet, staff, balance };
}
type T = Awaited<ReturnType<typeof setup>>;
const quiet = async () => assert.deepEqual(await runMonitor(pool), []);
const open = (t: T, openingFloatMinor: number) => t.ok('POST', '/shifts', { outletId: t.outlet.id, openingFloatMinor, note: 'x' });
const cash = (t: T, id: string, kind: string, amountMinor: number) => t.call('POST', `/shifts/${id}/cash`, { idempotencyKey: key(), kind, amountMinor, reason: 'Ice' });
const shiftNow = async (t: T, id: string) => (await t.ok('GET', '/shifts')).find((s: any) => s.id === id);

async function supply(t: T) {
  const buyer = await t.staff(`b${key()}@x`, ['proc.po.view', 'proc.po.create']);
  const supplier = await t.ok('POST', '/suppliers', { name: `Mill ${key()}` });
  const rice = await t.ok('POST', '/ingredients', { name: `Rice ${key()}`, unit: 'g' });
  const po = (await buyer('POST', '/purchase-orders', { supplierId: supplier.id, outletId: t.outlet.id, lines: [{ ingredientId: rice.id, qty: 100, totalMinor: 1000 }] })).body;
  await t.ok('POST', `/purchase-orders/${po.id}/approve`);
  const receive = (qty: number) => t.call('POST', `/purchase-orders/${po.id}/receive`, { idempotencyKey: key(), lines: [{ ingredientId: rice.id, qty }] });
  const invoice = (invoiceNumber: string, totalMinor: number) => t.call('POST', '/supplier-invoices', { purchaseOrderId: po.id, invoiceNumber, invoiceDate: '2026-12-01', dueDate: '2026-12-31', totalMinor, acceptDifference: totalMinor > 1000 });
  const stock = async () => (await t.ok('GET', '/stock')).find((s: any) => s.ingredientId === rice.id);
  return { rice, po, receive, invoice, stock };
}

test('cash taken from the drawer by mistake goes back, also after the drawer was counted', async () => {
  const t = await setup('drawer');
  const s = await open(t, 1000);
  assert.equal((await cash(t, s.id, 'expense', 1001)).body.error, 'not_enough_in_drawer');
  const spent = (await cash(t, s.id, 'expense', 300)).body.movements[0];
  const undo = (id: string) => t.call('POST', `/cash-movements/${id}/undo`, { reason });
  const both = await Promise.all([undo(spent.id), undo(spent.id)]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409], 'only once, however often it is asked');
  const undone = await shiftNow(t, s.id);
  assert.equal(undone.expectedMinor, 1000);
  assert.deepEqual(undone.movements.map((m: any) => [m.amountMinor, m.undone, m.undoes]), [[-300, true, false], [300, false, true]]);
  assert.equal(await t.balance('6900'), 0);
  assert.equal((await undo(undone.movements[1].id)).body.error, 'cannot_be_undone');

  await cash(t, s.id, 'from_safe', 50);
  const banked = (await cash(t, s.id, 'bank', 400)).body.movements.at(-1);
  await t.ok('POST', `/shifts/${s.id}/close`, { countedMinor: 1050 });
  assert.equal(await t.balance('5200'), -400, 'the count was 400 over because nothing was banked');
  assert.equal((await undo(banked.id)).status, 200);
  const closed = await shiftNow(t, s.id);
  assert.equal(closed.expectedMinor, 1050);
  assert.deepEqual([await t.balance('5200'), await t.balance('1020')], [0, 0]);
  await quiet();
});

test('a drawer counted wrong can be counted again until the next one opens', async () => {
  const t = await setup('recount');
  const s = await open(t, 1000);
  const recount = (body: object) => t.call('POST', `/shifts/${s.id}/recount`, { reason, ...body });
  assert.equal((await recount({ countedMinor: 1 })).body.error, 'shift_still_open');
  await t.ok('POST', `/shifts/${s.id}/close`, { countedMinor: 100, bankedMinor: 100 });
  assert.equal(await t.balance('5200'), 900);
  assert.equal((await recount({ countedMinor: 990, bankedMinor: 991 })).status, 400);
  const r = (await recount({ countedMinor: 990, bankedMinor: 500 })).body;
  assert.deepEqual([r.countedMinor, r.bankedMinor, r.recounts[0].countedMinor, r.recounts[0].bankedMinor], [990, 500, 100, 100]);
  assert.deepEqual([await t.balance('5200'), await t.balance('1020')], [10, 500]);
  await quiet();
  await assert.rejects(withPlatform(pool, c => c.query('UPDATE cash_recounts SET new_counted_minor = 1')), /append-only/);
  await open(t, 490);
  assert.equal((await recount({ countedMinor: 1000 })).body.error, 'next_drawer_opened');
});

test('a supplier invoice and its payments can be taken back, and the right ones entered', async () => {
  const t = await setup('invoice');
  const p = await supply(t);
  await p.receive(100);
  const s = await open(t, 5000);
  const wrong = (await p.invoice('A1', 1200)).body;
  const paid = await t.ok('POST', `/supplier-invoices/${wrong.id}/payments`, { idempotencyKey: key(), amountMinor: 700, method: 'cash' });
  assert.equal((await shiftNow(t, s.id)).expectedMinor, 4300);
  const cancel = (id: string) => t.call('POST', `/supplier-invoices/${id}/cancel`, { reason });
  assert.equal((await cancel(wrong.id)).body.error, 'undo_payments_first');

  const undone = await Promise.all([1, 2].map(() => t.ok('POST', `/supplier-payments/${paid.payments[0].id}/undo`, { reason })));
  assert.deepEqual(undone.map(i => [i.status, i.dueMinor]), [['unpaid', 1200], ['unpaid', 1200]]);
  assert.equal((await shiftNow(t, s.id)).expectedMinor, 5000);
  await quiet();

  assert.equal((await cancel(wrong.id)).body.status, 'cancelled');
  assert.equal((await cancel(wrong.id)).status, 200, 'a repeated request changes nothing');
  assert.deepEqual([await t.balance('2000'), await t.balance('5050'), await t.balance('2100')], [0, 0, -1000]);
  assert.equal((await t.call('POST', `/supplier-invoices/${wrong.id}/payments`, { idempotencyKey: key(), amountMinor: 1, method: 'bank' })).body.error, 'invoice_cancelled');
  const right = await p.invoice('A1', 1000);
  assert.equal(right.status, 201, 'the number and the goods are free again');
  assert.equal(await t.balance('2000'), -1000);
  await quiet();
});

test('a supplier can take something off an invoice or give money back', async () => {
  const t = await setup('credit');
  const p = await supply(t);
  await p.receive(100);
  const s = await open(t, 0);
  const i = (await p.invoice('A1', 1000)).body;
  const credit = (how: string, amountMinor: number, idempotencyKey = key()) => t.call('POST', `/supplier-invoices/${i.id}/credits`, { how, amountMinor, reason: 'spoiled', idempotencyKey });
  assert.equal((await credit('cash', 1)).body.error, 'exceeds_paid');
  assert.equal((await credit('owed', 1001)).body.error, 'exceeds_outstanding');
  const off = await Promise.all([credit('owed', 200, 'same'), credit('owed', 200, 'same')]);
  assert.deepEqual(off.map(r => r.body.dueMinor), [800, 800]);
  const paid = await t.ok('POST', `/supplier-invoices/${i.id}/payments`, { idempotencyKey: key(), amountMinor: 800, method: 'bank' });
  assert.equal(paid.status, 'paid');
  const back = (await credit('cash', 300)).body;
  assert.deepEqual([back.status, back.dueMinor, back.moneyBackMinor], ['paid', 0, 300]);
  assert.equal((await shiftNow(t, s.id)).expectedMinor, 300);
  assert.equal((await credit('bank', 501)).body.error, 'exceeds_paid');
  assert.deepEqual([await t.balance('2000'), await t.balance('5050'), await t.balance('1020')], [0, -500, -800]);
  const undo = (kind: string) => t.call('POST', `/supplier-payments/${back.payments.find((x: any) => x.kind === kind).id}/undo`, { reason });
  assert.equal((await undo('payment')).body.error, 'undo_money_back_first');
  assert.equal((await undo('money_back')).body.moneyBackMinor, 0);
  assert.equal((await undo('credit')).body.dueMinor, 200);
  assert.equal((await shiftNow(t, s.id)).expectedMinor, 0);
  assert.equal(await t.balance('5050'), 0);
  await quiet();
});

test('a wrong delivery is cancelled, and what was used since is costed as if it had never come', async () => {
  const t = await setup('delivery');
  const p = await supply(t);
  const item = await t.ok('POST', '/menu/items', { name: 'Curry', priceMinor: 500 });
  await t.ok('POST', `/menu/items/${item.id}/recipe`, { lines: [{ ingredientId: p.rice.id, qty: 10 }] });
  // 20 at 5 each on the shelf before the purchase order at 10 each.
  await t.ok('POST', '/stock/receipts', { idempotencyKey: key(), outletId: t.outlet.id, ingredientId: p.rice.id, qty: 20, totalCostMinor: 100 });
  const received = (await p.receive(80)).body;
  const o = await t.ok('POST', '/orders', { idempotencyKey: key(), outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: item.id, qty: 1 }] });
  await t.ok('POST', `/orders/${o.id}/status`, { status: 'preparing' });
  assert.equal(await t.balance('5000'), 90);
  const cancel = () => t.call('POST', `/purchase-orders/${p.po.id}/cancel-delivery`, { key: received.deliveries[0].key, reason });

  const inv = (await p.invoice('A1', 800)).body;
  assert.equal((await cancel()).body.error, 'cancel_invoice_first');
  await t.ok('POST', `/supplier-invoices/${inv.id}/cancel`, { reason });
  const both = await Promise.all([cancel(), cancel()]);
  assert.deepEqual(both.map(r => [r.status, r.body.status, r.body.lines[0].receivedQty]), [[200, 'approved', 0], [200, 'approved', 0]]);
  const left = await p.stock();
  assert.deepEqual([left.qty, left.valueMinor, left.lastUnitCostMinor], [10, 50, 5]);
  assert.deepEqual([await t.balance('5000'), await t.balance('1200'), await t.balance('2100')], [50, 50, -100]);
  await quiet();

  const again = (await p.receive(8)).body;
  assert.deepEqual([again.status, again.deliveries.map((d: any) => [d.lines[0].qty, d.cancelled])], ['partial', [[80, true], [8, false]]]);
  assert.equal((await p.stock()).qty, 18);
  await quiet();
});

test('two wrong receipts taken back in either order leave the stock as if neither had come', async () => {
  for (const first of [0, 1]) {
    const t = await setup(`receipts${first}`);
    const salt = await t.ok('POST', '/ingredients', { name: 'Salt', unit: 'g' });
    const s = await open(t, 10_000);
    const receipt = (qty: number, totalCostMinor: number, paidFrom?: string) => t.ok('POST', '/stock/receipts', { idempotencyKey: key(), outletId: t.outlet.id, ingredientId: salt.id, qty, totalCostMinor, paidFrom });
    const waste = async () => t.ok('POST', '/stock/adjustments', { idempotencyKey: key(), outletId: t.outlet.id, ingredientId: salt.id, qtyDelta: -7, reason: 'waste' });
    const good = await receipt(50, 333);
    const a = await receipt(500, 9000, 'cash');
    await waste();
    const b = await receipt(5, 4000);
    await waste();
    const undo = (id: string) => t.call('POST', `/stock/receipts/${id}/undo`, { reason });
    for (const m of first ? [b, a] : [a, b]) assert.equal((await undo(m.id)).status, 200);
    assert.equal((await undo(a.id)).body.error, 'already_undone');
    const [left] = await t.ok('GET', '/stock');
    assert.deepEqual([left.qty, left.valueMinor], [36, 333 - 47 - 47]);
    assert.equal((await shiftNow(t, s.id)).expectedMinor, 10_000);
    assert.equal(await t.balance('2100'), -333);
    assert.equal((await undo(good.id)).status, 200);
    assert.deepEqual((await t.ok('GET', '/stock')).map((x: any) => [x.qty, x.negative]), [[-14, true]]);
    await quiet();
  }
});

async function hotel(t: T) {
  const type = await t.ok('POST', '/hotel/room-types', { outletId: t.outlet.id, name: 'Deluxe', sleeps: 2, rateMinor: 10_000 });
  await t.ok('POST', '/hotel/rooms', { roomTypeId: type.id, numbers: ['1', '2'] });
  const { today } = await t.ok('GET', '/hotel/setup');
  const plus = (d: number) => new Date(Date.parse(today) + d * 86_400_000).toISOString().slice(0, 10);
  const book = () => t.ok('POST', '/hotel/bookings', { idempotencyKey: key(), outletId: t.outlet.id, roomTypeId: type.id, arrival: today, departure: plus(1), guest: { name: 'Ama' }, guestsCount: 1 });
  const act = (id: string, what: string, body: object = {}) => t.call('POST', `/hotel/bookings/${id}/${what}`, body);
  const pay = async (id: string, method: string, amountMinor: number) => (await act(id, 'payments', { idempotencyKey: key(), method, amountMinor })).body;
  return { book, act, pay };
}

test('a guest payment on the wrong booking or in the wrong method is put right, in the drawer of that moment', async () => {
  const t = await setup('guestpay');
  const h = await hotel(t);
  const b = await h.book();
  const s = await open(t, 1000);
  await h.pay(b.id, 'cash', 4000);
  const paid = await h.pay(b.id, 'card', 6000);
  const entry = (method: string) => paid.entries.find((e: any) => e.method === method);
  assert.equal(paid.dueMinor, 0);
  await t.ok('POST', `/shifts/${s.id}/close`, { countedMinor: 11_000 });
  assert.equal(await t.balance('5200'), -6000);
  assert.equal((await h.act(b.id, 'undo', { entryId: entry('card').id, reason, method: 'card' })).body.error, 'cannot_be_undone');
  const fixed = (await h.act(b.id, 'undo', { entryId: entry('card').id, reason, method: 'cash' })).body;
  assert.equal(fixed.dueMinor, 0);
  assert.deepEqual([await t.balance('5200'), await t.balance('1010'), (await shiftNow(t, s.id)).expectedMinor], [0, 0, 11_000]);
  await quiet();

  const next = await open(t, 0);
  const gone = (await h.act(b.id, 'undo', { entryId: entry('cash').id, reason })).body;
  assert.equal(gone.dueMinor, 4000);
  assert.equal((await h.act(b.id, 'undo', { entryId: entry('cash').id, reason })).body.dueMinor, 4000, 'a repeated request changes nothing');
  assert.equal((await shiftNow(t, next.id)).expectedMinor, 0, 'today\'s drawer is not touched');
  assert.equal((await shiftNow(t, s.id)).expectedMinor, 7000);
  const other = await h.book();
  assert.equal((await h.act(other.id, 'undo', { entryId: entry('cash').id, reason })).status, 409, 'not through another booking');
  await quiet();
});

test('charges, and checking in the wrong guest, can be undone', async () => {
  const t = await setup('undostay');
  await t.ok('POST', `/outlets/${t.outlet.id}/stay-charges`, { taxes: [{ name: 'VAT', bp: 1800, onTop: true }], serviceBp: 1000, taxIncluded: false });
  const h = await hotel(t);
  const b = await h.book();
  await h.pay(b.id, 'bank', 3000);
  const checkIn = () => h.act(b.id, 'check-in');
  assert.equal((await checkIn()).body.status, 'in_house');
  const charged = (await h.act(b.id, 'charges', { idempotencyKey: key(), description: 'Laundry', amountMinor: 500 })).body;
  assert.equal((await h.act(b.id, 'undo-check-in')).body.error, 'stay_has_charges');
  const line = charged.entries.find((e: any) => e.kind === 'extra');
  const without = (await h.act(b.id, 'undo', { entryId: line.id, reason })).body;
  assert.equal(without.dueMinor, b.dueMinor - 3000);
  assert.deepEqual([await t.balance('4400'), await t.balance('2400'), await t.balance('4050')], [0, 0, 0]);
  assert.equal((await h.act(b.id, 'undo-check-in')).body.status, 'booked');
  assert.deepEqual([await t.balance('2300'), await t.balance('1150')], [-3000, 0]);
  await quiet();
  assert.equal((await checkIn()).body.status, 'in_house');
  assert.deepEqual([await t.balance('2300'), await t.balance('1150')], [0, -3000]);
  await quiet();
});

test('a deposit that was kept can still be given back, but no more than was kept', async () => {
  const t = await setup('kept');
  const h = await hotel(t);
  const b = await h.book();
  await h.pay(b.id, 'bank', 5000);
  const kept = (await h.act(b.id, 'cancel', { reason: 'ill', keepMinor: 3000, method: 'bank' })).body;
  assert.equal(kept.refundableMinor, 3000);
  const give = (amountMinor: number) => h.act(b.id, 'refunds', { idempotencyKey: key(), method: 'bank', amountMinor, reason: 'kindness' });
  const both = await Promise.all([give(2000), give(2000)]);
  assert.deepEqual(both.map(r => r.status).sort(), [201, 409]);
  assert.equal((await give(1000)).body.refundableMinor, 0);
  assert.deepEqual([await t.balance('4500'), await t.balance('1020'), await t.balance('1150')], [0, 0, 0]);
  await quiet();
});

test('corrections need the right of the work they correct, a reason, and stay inside the business', async () => {
  const t = await setup('rights'), other = await setup('rights2'), street = await setup('rights3', 'street');
  const cashier = await t.staff('c@rights', ['pos.shift.view', 'hotel.booking.view', 'hotel.booking.manage', 'hotel.folio.payment']);
  const s = await open(t, 1000), id = (await cash(t, s.id, 'expense', 10)).body.movements[0].id;
  assert.equal((await cashier('POST', `/cash-movements/${id}/undo`, { reason })).status, 403);
  assert.equal((await other.call('POST', `/cash-movements/${id}/undo`, { reason })).status, 404);
  assert.equal((await t.call('POST', `/cash-movements/${id}/undo`, {})).status, 400);
  for (const path of ['supplier-invoices/x/cancel', 'supplier-payments/x/undo', 'stock/receipts/x/undo', 'purchase-orders/x/cancel-delivery']) {
    assert.equal((await cashier('POST', `/${path}`, { reason, key: 'k' })).status, 403, path);
    assert.equal((await street.call('POST', `/${path}`, { reason, key: 'k' })).status, 402, path);
  }
  const h = await hotel(t), b = await h.book(), paid = await h.pay(b.id, 'bank', 100);
  assert.equal((await cashier('POST', `/hotel/bookings/${b.id}/undo`, { entryId: paid.entries[0].id, reason })).status, 403);
});
