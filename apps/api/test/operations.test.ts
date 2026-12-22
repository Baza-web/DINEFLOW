// Money and stock integrity: every event and its ledger entry land together, exactly once,
// including when the same thing is attempted several times at the same moment.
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
  await F.seedPlans(pool, [
    { code: 'pro', name: 'pro', modules: ['organisation', 'pos', 'inventory', 'procurement', 'finance'], limits: {} },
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

async function setup(name: string, planCode = 'pro') {
  const admin = await login('platform', 'root@dineflow', 'platform-pass');
  const r = await api(admin, 'POST', '/platform/tenants', { name, country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode, ownerEmail: `o@${name}`, ownerPassword: 'owner-pass-1' });
  const tenantId = r.body.tenant.id as string;
  const owner = await login(tenantId, `o@${name}`, 'owner-pass-1');
  const outlet = (await api(owner, 'POST', '/outlets', { name: 'Colombo' })).body;
  const burger = (await api(owner, 'POST', '/menu/items', { name: 'Burger', category: 'Mains', priceMinor: 1000, station: 'grill' })).body;
  return { tenantId, owner, outlet, burger };
}
type T = Awaited<ReturnType<typeof setup>>;

let n = 0;
const key = () => `k${++n}`;
const order = async (t: T, extra: object = {}, qty = 1) =>
  api(t.owner, 'POST', '/orders', { idempotencyKey: key(), outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: t.burger.id, qty }], ...extra });
const pay = (t: T, orderId: string, amountMinor: number, method = 'cash', idempotencyKey = key()) =>
  api(t.owner, 'POST', `/orders/${orderId}/payments`, { idempotencyKey, method, amountMinor });
const refund = (t: T, orderId: string, paymentId: string, amountMinor: number, idempotencyKey = key()) =>
  api(t.owner, 'POST', `/orders/${orderId}/refunds`, { idempotencyKey, paymentId, amountMinor, reason: 'cold food' });
const status = (t: T, orderId: string, to: string) => api(t.owner, 'POST', `/orders/${orderId}/status`, { status: to });
async function balances(t: T): Promise<Record<string, number>> {
  const tb = (await api(t.owner, 'GET', '/reports/trial-balance')).body;
  assert.equal(tb.balanced, true);
  const out: Record<string, number> = {};
  for (const r of tb.rows) out[r.code] = r.debitMinor - r.creditMinor;
  return out;
}
const bal = async (t: T, code: string) => (await balances(t))[code] ?? 0;
async function ingredient(t: T, name = 'Beef') { return (await api(t.owner, 'POST', '/ingredients', { name, unit: 'g', reorderLevel: 10 })).body; }
const receive = (t: T, ingredientId: string, qty: number, totalCostMinor: number, extra: object = {}) =>
  api(t.owner, 'POST', '/stock/receipts', { idempotencyKey: key(), outletId: t.outlet.id, ingredientId, qty, totalCostMinor, ...extra });
const tally = (rs: { status: number }[]) => rs.map(r => r.status).sort();

test('simultaneous payments can never take more than the order total', async () => {
  const t = await setup('race-pay');
  const o = (await order(t)).body;
  const rs = await Promise.all(Array.from({ length: 8 }, () => pay(t, o.id, 1000)));
  assert.deepEqual(tally(rs), [201, 409, 409, 409, 409, 409, 409, 409]);
  assert.equal(await bal(t, '1000'), 1000);
  assert.equal(await bal(t, '4000'), -1000);
});

test('the same payment, order or refund sent twice at once is recorded once', async () => {
  const t = await setup('race-dup');
  const body = { idempotencyKey: 'same', outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: t.burger.id, qty: 1 }] };
  const orders = await Promise.all(Array.from({ length: 6 }, () => api(t.owner, 'POST', '/orders', body)));
  assert.equal(new Set(orders.map(o => o.body.id)).size, 1);
  assert.equal(orders.filter(o => o.status === 201).length, 1);
  const id = orders[0].body.id;
  const pays = await Promise.all(Array.from({ length: 6 }, () => pay(t, id, 1000, 'cash', 'pay-once')));
  assert.equal(new Set(pays.map(p => p.body.id)).size, 1);
  assert.equal(await bal(t, '4000'), -1000);
  const refunds = await Promise.all(Array.from({ length: 6 }, () => refund(t, id, pays[0].body.id, 400, 'refund-once')));
  assert.ok(refunds.every(r => r.status === 201));
  assert.equal(await bal(t, '4100'), 400);
});

test('a card payment confirmed twice at once posts one sale', async () => {
  const t = await setup('race-verify');
  const o = (await order(t)).body;
  const p = (await pay(t, o.id, 1000, 'card')).body;
  assert.equal(p.status, 'pending');
  assert.equal(await bal(t, '4000'), 0);
  const rs = await Promise.all(Array.from({ length: 5 }, () => api(t.owner, 'POST', `/payments/${p.id}/verify`)));
  assert.ok(rs.every(r => r.body.status === 'captured'));
  assert.equal(await bal(t, '1010'), 1000);
  assert.equal(await bal(t, '4000'), -1000);
});

test('an order started twice at once uses its ingredients once', async () => {
  const t = await setup('race-consume');
  const beef = await ingredient(t);
  await receive(t, beef.id, 1000, 5000);
  await api(t.owner, 'POST', `/menu/items/${t.burger.id}/recipe`, { lines: [{ ingredientId: beef.id, qty: 100 }] });
  const o = (await order(t)).body;
  const ticket = (await api(t.owner, 'GET', '/kds/tickets')).body[0];
  const rs = await Promise.all([status(t, o.id, 'preparing'), status(t, o.id, 'preparing'), api(t.owner, 'POST', `/kds/tickets/${ticket.id}/status`, { status: 'preparing' })]);
  assert.equal(rs.filter(r => r.status === 200).length >= 1, true);
  assert.equal((await api(t.owner, 'GET', '/stock')).body[0].qty, 900);
  assert.equal(await bal(t, '5000'), 500);
  assert.equal(await bal(t, '1200'), 4500);
});

test('orders sharing ingredients in opposite recipe order do not deadlock', async () => {
  const t = await setup('race-deadlock');
  const a = await ingredient(t, 'A'), b = await ingredient(t, 'B');
  await receive(t, a.id, 10000, 10000); await receive(t, b.id, 10000, 10000);
  const other = (await api(t.owner, 'POST', '/menu/items', { name: 'Other', priceMinor: 500, station: 'grill' })).body;
  await api(t.owner, 'POST', `/menu/items/${t.burger.id}/recipe`, { lines: [{ ingredientId: a.id, qty: 1 }, { ingredientId: b.id, qty: 1 }] });
  await api(t.owner, 'POST', `/menu/items/${other.id}/recipe`, { lines: [{ ingredientId: b.id, qty: 1 }, { ingredientId: a.id, qty: 1 }] });
  const orders = await Promise.all(Array.from({ length: 12 }, (_, i) => order(t, { items: [{ itemId: i % 2 ? t.burger.id : other.id, qty: 1 }] })));
  const rs = await Promise.all(orders.map(o => status(t, o.body.id, 'preparing')));
  assert.ok(rs.every(r => r.status === 200), JSON.stringify(tally(rs)));
  assert.deepEqual((await api(t.owner, 'GET', '/stock')).body.map((s: any) => s.qty), [9988, 9988]);
  assert.equal(await bal(t, '5000'), 24);
});

test('if the ledger entry cannot be written, the payment is not recorded either', async () => {
  const t = await setup('atomic');
  const o = (await order(t)).body;
  await pool.query(`CREATE FUNCTION ledger_down() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'ledger down'; END $$ LANGUAGE plpgsql;
    CREATE TRIGGER ledger_down BEFORE INSERT ON journal_lines FOR EACH ROW EXECUTE FUNCTION ledger_down()`);
  try {
    assert.equal((await pay(t, o.id, 1000)).status, 500);
  } finally {
    await pool.query('DROP TRIGGER ledger_down ON journal_lines; DROP FUNCTION ledger_down()');
  }
  assert.equal((await api(t.owner, 'GET', `/orders/${o.id}`)).body.paidMinor, 0);
  assert.equal(await bal(t, '1000'), 0);
});

test('discounts reduce the total, need a reason and permission, and cannot undercut what was paid', async () => {
  const t = await setup('discount');
  assert.equal((await order(t, { discountMinor: 200 })).status, 400);
  assert.equal((await order(t, { discountMinor: 1001, discountReason: 'x' })).status, 400);
  const o = (await order(t, { discountMinor: 200, discountReason: 'regular', tableLabel: 'T4', note: 'no onions' })).body;
  assert.deepEqual([o.subtotalMinor, o.discountMinor, o.totalMinor, o.tableLabel, o.note], [1000, 200, 800, 'T4', 'no onions']);
  assert.equal((await pay(t, o.id, 801)).status, 409);
  assert.equal((await pay(t, o.id, 700)).status, 201);
  assert.equal((await api(t.owner, 'POST', `/orders/${o.id}/discount`, { amountMinor: 301, reason: 'x' })).status, 409);
  assert.equal((await api(t.owner, 'POST', `/orders/${o.id}/discount`, { amountMinor: 300, reason: 'late' })).body.totalMinor, 700);

  const role = (await api(t.owner, 'POST', '/roles', { name: 'Cashier', permissions: ['pos.order.create', 'pos.order.view'] })).body;
  await api(t.owner, 'POST', '/users', { email: 'c@discount', password: 'cashier-pass', roleIds: [role.id] });
  const cashier = await login(t.tenantId, 'c@discount', 'cashier-pass');
  const body = { idempotencyKey: key(), outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: t.burger.id, qty: 1 }] };
  assert.equal((await api(cashier, 'POST', '/orders', { ...body, discountMinor: 1, discountReason: 'x' })).status, 403);
  assert.equal((await api(cashier, 'POST', '/orders', body)).status, 201);
});

test('refunds are capped per payment, and money must be returned before an order is cancelled', async () => {
  const t = await setup('refund');
  const o = (await order(t)).body;
  const p = (await pay(t, o.id, 600)).body;
  const card = (await pay(t, o.id, 400, 'card')).body;
  assert.equal((await refund(t, o.id, card.id, 100)).status, 409, 'an unconfirmed payment has nothing to refund');
  assert.equal((await status(t, o.id, 'cancelled')).body.error, 'refund_before_cancelling');
  const rs = await Promise.all([refund(t, o.id, p.id, 400), refund(t, o.id, p.id, 400)]);
  assert.deepEqual(tally(rs), [201, 409]);
  assert.equal((await refund(t, o.id, p.id, 200)).body.paidMinor, 0);
  const cancelled = (await status(t, o.id, 'cancelled')).body;
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(cancelled.payments.map((x: any) => x.status), ['captured', 'voided']);
  assert.equal((await api(t.owner, 'POST', `/payments/${card.id}/verify`)).status, 409, 'a voided payment stays void');
  assert.equal(await bal(t, '1000'), 0);
  assert.equal(await bal(t, '4100'), 600);
});

test('cash shift: one open per outlet; expected cash counts sales and refunds; the difference is posted', async () => {
  const t = await setup('shift');
  const opens = await Promise.all([1, 2, 3].map(() => api(t.owner, 'POST', '/shifts', { outletId: t.outlet.id, openingFloatMinor: 5000 })));
  assert.deepEqual(tally(opens), [201, 409, 409]);
  const shift = opens.find(r => r.status === 201)!.body;
  const o = (await order(t, {}, 3)).body;
  const cash = (await pay(t, o.id, 2000)).body;
  const card = (await pay(t, o.id, 1000, 'card')).body;
  await api(t.owner, 'POST', `/payments/${card.id}/verify`);
  await refund(t, o.id, cash.id, 500);
  await refund(t, o.id, card.id, 300);
  assert.equal((await api(t.owner, 'GET', '/shifts')).body[0].expectedMinor, 6500);
  const closed = (await api(t.owner, 'POST', `/shifts/${shift.id}/close`, { countedMinor: 6400 })).body;
  assert.deepEqual([closed.expectedMinor, closed.countedMinor, closed.varianceMinor], [6500, 6400, -100]);
  assert.equal((await api(t.owner, 'POST', `/shifts/${shift.id}/close`, { countedMinor: 1 })).status, 409);
  assert.equal(await bal(t, '5200'), 100);
  assert.equal(await bal(t, '1000'), 1400);
  await pay(t, (await order(t)).body.id, 1000);
  assert.equal((await api(t.owner, 'GET', '/shifts')).body[0].expectedMinor, 6500, 'a closed shift never changes');
});

test('closing a shift while payments arrive never loses one', async () => {
  const t = await setup('shift-race');
  const shift = (await api(t.owner, 'POST', '/shifts', { outletId: t.outlet.id, openingFloatMinor: 0 })).body;
  const orders = await Promise.all(Array.from({ length: 10 }, () => order(t)));
  const [closed] = await Promise.all([api(t.owner, 'POST', `/shifts/${shift.id}/close`, { countedMinor: 0 }), ...orders.map(o => pay(t, o.body.id, 1000))]);
  const attached = await withTenant(pool, t.tenantId, c => c.query('SELECT COALESCE(SUM(amount_minor),0) AS s FROM payments WHERE shift_id = $1', [shift.id]));
  assert.equal(closed.body.expectedMinor, Number(attached.rows[0].s));
});

test('stock and ledger agree after receipts, waste, counts, consumption and negative stock', async () => {
  const t = await setup('stock-ledger');
  const beef = await ingredient(t);
  await api(t.owner, 'POST', `/menu/items/${t.burger.id}/recipe`, { lines: [{ ingredientId: beef.id, qty: 100 }] });
  const agree = async (label: string) => {
    const s = (await api(t.owner, 'GET', '/stock')).body[0];
    assert.equal(await bal(t, '1200'), s.valueMinor, label);
    return s;
  };
  await receive(t, beef.id, 1000, 10000, { paidFrom: 'cash' });
  assert.equal(await bal(t, '1000'), -10000);
  await agree('receipt');
  const adj = { outletId: t.outlet.id, ingredientId: beef.id };
  await api(t.owner, 'POST', '/stock/adjustments', { ...adj, idempotencyKey: key(), qtyDelta: -100, reason: 'waste' });
  await agree('waste');
  assert.equal(await bal(t, '5100'), 1000);
  await api(t.owner, 'POST', '/stock/counts', { ...adj, idempotencyKey: key(), countedQty: 850 });
  await agree('count');
  await status(t, (await order(t, {}, 10)).body.id, 'preparing');
  const negative = (await api(t.owner, 'GET', '/stock')).body[0];
  assert.equal(negative.qty, -150);
  await receive(t, beef.id, 1000, 10000);
  const after = (await api(t.owner, 'GET', '/stock')).body[0];
  assert.equal(after.qty, 850);
  assert.equal(after.valueMinor, 8500, 'only what is on the shelf carries value');
  await agree('receipt after going negative');
});

async function receivedPo(t: T, name: string) {
  const beef = await ingredient(t);
  const sup = (await api(t.owner, 'POST', '/suppliers', { name: 'Farm' })).body;
  const role = (await api(t.owner, 'POST', '/roles', { name: 'Approver', permissions: ['proc.po.approve'] })).body;
  await api(t.owner, 'POST', '/users', { email: `m@${name}`, password: 'manager-pass-1', roleIds: [role.id] });
  const manager = await login(t.tenantId, `m@${name}`, 'manager-pass-1');
  const po = (await api(t.owner, 'POST', '/purchase-orders', { supplierId: sup.id, outletId: t.outlet.id, lines: [{ ingredientId: beef.id, qty: 100, unitCostMinor: 50 }] })).body;
  await api(manager, 'POST', `/purchase-orders/${po.id}/approve`);
  return { po, beef };
}

test('two people receiving the same delivery at once cannot over-receive it', async () => {
  const t = await setup('race-po');
  const { po, beef } = await receivedPo(t, 'race-po');
  const rs = await Promise.all([1, 2, 3].map(() => api(t.owner, 'POST', `/purchase-orders/${po.id}/receive`, { idempotencyKey: key(), lines: [{ ingredientId: beef.id, qty: 60 }] })));
  assert.deepEqual(tally(rs), [200, 400, 400]);
  assert.equal((await api(t.owner, 'GET', '/stock')).body[0].qty, 60);
  assert.equal(await bal(t, '2100'), -3000);
});

test('supplier invoices: limited to goods received, entered once, paid once', async () => {
  const t = await setup('invoice');
  const { po, beef } = await receivedPo(t, 'invoice');
  const inv = (invoiceNumber: string, totalMinor: number) => api(t.owner, 'POST', '/supplier-invoices', { purchaseOrderId: po.id, invoiceNumber, invoiceDate: '2026-12-01', dueDate: '2026-12-31', totalMinor });
  assert.equal((await inv('A1', 1)).status, 409, 'nothing received yet');
  await api(t.owner, 'POST', `/purchase-orders/${po.id}/receive`, { idempotencyKey: key(), lines: [{ ingredientId: beef.id, qty: 100 }] });
  assert.deepEqual(tally(await Promise.all([inv('A1', 3000), inv('A2', 3000)])), [201, 409]);
  const first = (await api(t.owner, 'GET', '/supplier-invoices')).body[0];
  assert.equal((await inv(first.invoiceNumber.toLowerCase(), 100)).body.error, 'invoice_already_entered');
  assert.equal(await bal(t, '2100'), -2000);
  assert.equal(await bal(t, '2000'), -3000);

  const settle = (amountMinor: number, idempotencyKey: string) => api(t.owner, 'POST', `/supplier-invoices/${first.id}/payments`, { amountMinor, method: 'bank', idempotencyKey });
  assert.deepEqual(tally(await Promise.all([settle(2000, 's1'), settle(2000, 's2')])), [200, 409]);
  assert.equal((await settle(1000, 's3')).body.status, 'paid');
  assert.equal((await settle(1000, 's3')).body.paidMinor, 3000, 'a retry changes nothing');
  assert.equal(await bal(t, '2000'), 0);
  assert.equal(await bal(t, '1020'), -3000);
  await assert.rejects(withTenant(pool, t.tenantId, c => c.query('UPDATE supplier_invoices SET total_minor = 1')), /append-only/);
});

test('profit and loss and balance sheet agree with the ledger, in the tenant\'s own days', async () => {
  const t = await setup('statements');
  const o = (await order(t, {}, 5)).body;
  const p = (await pay(t, o.id, 5000)).body;
  await refund(t, o.id, p.id, 1000);
  const acc = (await api(t.owner, 'GET', '/accounts')).body as any[];
  const id = (code: string) => acc.find(a => a.code === code).id;
  await api(t.owner, 'POST', '/journal', { memo: 'Rent', lines: [{ accountId: id('6100'), debitMinor: 1500 }, { accountId: id('1000'), creditMinor: 1500 }] });
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());
  const pl = (await api(t.owner, 'GET', `/reports/profit-and-loss?from=${today}&to=${today}`)).body;
  assert.deepEqual([pl.revenueMinor, pl.costOfSalesMinor, pl.expensesMinor, pl.netProfitMinor], [4000, 0, 1500, 2500]);
  const bs = (await api(t.owner, 'GET', `/reports/balance-sheet?asOf=${today}`)).body;
  assert.equal(bs.balanced, true);
  assert.deepEqual([bs.assetsMinor, bs.earningsMinor], [2500, 2500]);
  const past = (await api(t.owner, 'GET', '/reports/profit-and-loss?from=2020-01-01&to=2020-12-31')).body;
  assert.equal(past.netProfitMinor, 0);
  assert.equal((await api(t.owner, 'GET', '/reports/profit-and-loss?from=2026-02-30&to=2026-03-01')).status, 400);

  // 20:00 UTC on 30 June is already 1 July in Colombo.
  await withTenant(pool, t.tenantId, c => c.query(`WITH e AS (INSERT INTO journal_entries (tenant_id, number, at, memo, source, by) SELECT $1, 9999, '2026-06-30T20:00:00Z', 'edge', 'manual', id FROM users LIMIT 1 RETURNING id)
    INSERT INTO journal_lines (journal_entry_id, account_id, debit_minor, credit_minor) SELECT e.id, a.id, CASE WHEN a.code = '1000' THEN 77 ELSE 0 END, CASE WHEN a.code = '4000' THEN 77 ELSE 0 END FROM e, accounts a WHERE a.code IN ('1000','4000')`, [t.tenantId]));
  assert.equal((await api(t.owner, 'GET', '/reports/profit-and-loss?from=2026-06-01&to=2026-06-30')).body.revenueMinor, 0);
  assert.equal((await api(t.owner, 'GET', '/reports/profit-and-loss?from=2026-07-01&to=2026-07-01')).body.revenueMinor, 77);
});

test('dashboard figures match the profit and loss revenue, and hide what the plan does not include', async () => {
  const t = await setup('dash');
  const o = (await order(t, { discountMinor: 500, discountReason: 'x' }, 3)).body;
  const p = (await pay(t, o.id, 2500)).body;
  await refund(t, o.id, p.id, 100);
  await order(t);
  const d = (await api(t.owner, 'GET', '/reports/dashboard?days=7')).body;
  assert.equal(d.daily.length, 7);
  assert.deepEqual(d.current, { salesMinor: 2400, orders: 2, averageOrderMinor: 1750 });
  assert.equal(d.previous.averageOrderMinor, null);
  assert.equal(d.todaySalesMinor, 2400);
  const pl = (await api(t.owner, 'GET', `/reports/profit-and-loss?from=${d.today}&to=${d.today}`)).body;
  assert.equal(pl.revenueMinor, d.todaySalesMinor);
  assert.deepEqual(d.topItems.map((i: any) => [i.name, i.qty]), [['Burger', 4]]);
  assert.deepEqual(d.byMethod, [{ name: 'cash', salesMinor: 2400 }]);
  assert.deepEqual(d.attention, { openOrders: 2, pendingPayments: 0, openShifts: 0, lowStock: 0, ordersToApprove: 0, overdueInvoices: 0 });
  assert.equal((await api(t.owner, 'GET', '/reports/dashboard?days=8')).status, 400);

  const s = await setup('dash-street', 'street');
  const sd = (await api(s.owner, 'GET', '/reports/dashboard')).body;
  assert.deepEqual([sd.attention.lowStock, sd.attention.ordersToApprove, sd.attention.overdueInvoices], [null, null, null]);
  assert.equal(sd.current.salesMinor, 0);
});

test('moving an order from the till keeps the kitchen screen in step', async () => {
  const t = await setup('kds-sync');
  const o = (await order(t, { tableLabel: 'T1' })).body;
  assert.equal((await api(t.owner, 'GET', '/kds/tickets')).body[0].tableLabel, 'T1');
  await status(t, o.id, 'preparing');
  assert.equal((await api(t.owner, 'GET', '/kds/tickets')).body[0].status, 'preparing');
  await status(t, o.id, 'ready');
  assert.deepEqual((await api(t.owner, 'GET', '/kds/tickets')).body, []);
});

test('menu items can be edited and taken off sale; the open list leaves out finished orders', async () => {
  const t = await setup('menu-edit');
  assert.equal((await api(t.owner, 'POST', `/menu/items/${t.burger.id}`, { available: 'no' })).status, 400);
  assert.equal((await api(t.owner, 'POST', `/menu/items/${t.burger.id}`, { available: false, name: 'Big Burger' })).status, 200);
  const item = (await api(t.owner, 'GET', '/menu/items')).body[0];
  assert.deepEqual([item.name, item.category, item.available], ['Big Burger', 'Mains', false]);
  assert.equal((await order(t)).status, 400);
  await api(t.owner, 'POST', `/menu/items/${t.burger.id}`, { available: true });
  const a = (await order(t)).body, b = (await order(t)).body;
  await status(t, a.id, 'cancelled');
  assert.deepEqual((await api(t.owner, 'GET', '/orders?open=true')).body.map((o: any) => o.id), [b.id]);
  assert.equal((await api(t.owner, 'GET', '/orders')).body.length, 2);
  assert.equal((await api(t.owner, 'GET', '/orders?limit=0')).status, 400);
});
