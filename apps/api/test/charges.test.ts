import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { chargesForTotal, chargesOn, type Rates } from '../src/charges.ts';
import { createPool, withTenant } from '../src/db.ts';
import * as F from '../src/foundation.ts';
import { runMonitor } from '../src/monitor.ts';

const pool = createPool(process.env.DATABASE_URL ?? 'postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev');
let server: Server, base: string;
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
const login = async (tenantId: string, email: string, password: string) => (await api(null, 'POST', '/auth/login', { tenantId, email, password })).body.token as string;
let n = 0;
const key = () => `k${++n}`;
const today = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);

const SSCL = { name: 'SSCL', bp: 250, onTop: false }, VAT = { name: 'VAT', bp: 1800, onTop: true };
const ADDED: Rates = { serviceBp: 1000, taxes: [SSCL, VAT], taxIncluded: false };
const INSIDE: Rates = { serviceBp: 1000, taxes: [{ ...VAT, onTop: false }], taxIncluded: true };

async function setup(name: string, rates?: Rates, planCode = 'full') {
  const admin = await login('platform', 'root@dineflow', 'platform-pass');
  const tenantId = (await api(admin, 'POST', '/platform/tenants', { name, country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode, ownerEmail: `o@${name}`, ownerPassword: 'owner-pass-1' })).body.tenant.id as string;
  const token = await login(tenantId, `o@${name}`, 'owner-pass-1');
  const own = (method: string, path: string, body?: object) => api(token, method, path, body);
  const outlet = (await own('POST', '/outlets', { name: 'Colombo' })).body;
  const kottu = (await own('POST', '/menu/items', { name: 'Kottu', priceMinor: 100_00, station: 'grill' })).body;
  const set = (r: Rates, taxNumber?: string) => own('POST', `/outlets/${outlet.id}/charges`, { ...r, taxNumber });
  if (rates) assert.equal((await set(rates, '134-7000')).status, 200);
  const order = (more: object = {}) => own('POST', '/orders', { idempotencyKey: key(), outletId: outlet.id, type: 'dine_in', items: [{ itemId: kottu.id, qty: 1 }], ...more });
  const pay = (id: string, amountMinor: number, method = 'cash') => own('POST', `/orders/${id}/payments`, { idempotencyKey: key(), method, amountMinor });
  const books = async () => Object.fromEntries((await own('GET', '/reports/trial-balance')).body.rows.map((r: any) => [r.code, r.creditMinor - r.debitMinor]));
  return { admin, tenantId, own, outlet, kottu, set, order, pay, books };
}
const clean = async () => assert.deepEqual(await runMonitor(pool), []);

test('the web app works a bill out with the same code as the server', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  assert.equal(read('../../web/src/lib/charges.ts'), read('../src/charges.ts'));
});

test('service charge and taxes on a bill, added to the price or already in it', () => {
  // 100.00 + 10% = 110.00; 2.5% of that = 2.75; 18% of 112.75 = 20.295
  const added = chargesOn(100_00, ADDED);
  assert.deepEqual([added.serviceMinor, added.taxes.map(t => t.minor), added.taxMinor, added.netMinor, added.totalMinor], [10_00, [2_75, 20_30], 23_05, 100_00, 133_05]);
  // 118.00 already holds 18.00; the service charge of 11.80 holds 1.80
  const inside = chargesOn(118_00, INSIDE);
  assert.deepEqual([inside.serviceMinor, inside.taxMinor, inside.netMinor, inside.totalMinor], [11_80, 19_80, 100_00, 129_80]);
  assert.deepEqual(chargesOn(0, ADDED).totalMinor, 0);
});

test('a bill can be brought to any total to the cent, whatever the rates', () => {
  for (const r of [ADDED, INSIDE, { ...ADDED, serviceBp: 0 }, { ...ADDED, taxes: [] }, { ...INSIDE, serviceBp: 0 }, { serviceBp: 0, taxes: [], taxIncluded: false }] as Rates[]) {
    for (let total = 0; total < 3000; total++) {
      const c = chargesForTotal(total, r);
      assert.equal(c.totalMinor, total);
      assert.equal(c.priceMinor + c.serviceMinor + (r.taxIncluded ? 0 : c.taxMinor), total);
      assert.equal(c.taxes.reduce((s, t) => s + t.minor, 0), c.taxMinor);
      assert.ok(c.priceMinor >= 0 && c.netMinor >= 0 && c.netMinor + c.taxMinor <= total && c.taxes.every(t => t.minor >= 0));
    }
  }
});

test('part payments put exactly the tax on the bill into the books', async () => {
  const t = await setup('c1', ADDED);
  const o = (await t.order({ totalMinor: 133_05 })).body;
  assert.deepEqual([o.totalMinor, o.serviceMinor, o.taxMinor, o.netMinor], [133_05, 10_00, 23_05, 100_00]);
  assert.equal((await t.order({ totalMinor: 100_00 })).body.error, 'total_changed');
  for (const amount of [33_33, 1, 50_00]) assert.equal((await t.pay(o.id, amount)).status, 201);
  const card = (await t.pay(o.id, 133_05 - 83_34, 'card')).body;
  assert.equal((await t.books())['2400'] < 23_05, true);
  assert.equal((await t.own('POST', `/payments/${card.id}/verify`)).status, 200);
  const b = await t.books();
  assert.deepEqual([b['4000'], b['4050'], b['2400'], b['1000'], b['1010']], [100_00, 10_00, 23_05, -83_34, -49_71]);
  const tax = (await t.own('GET', `/reports/tax?from=${today}&to=${today}`)).body.outlets[0];
  assert.deepEqual([tax.salesMinor, tax.serviceMinor, tax.taxMinor, tax.receivedMinor, tax.taxNumber], [100_00, 10_00, 23_05, 133_05, '134-7000']);
  assert.deepEqual(tax.taxes.map((x: any) => [x.name, x.minor]), [['SSCL', 2_75], ['VAT', 20_30]]);
  assert.equal((await t.own('GET', '/reports/dashboard?days=7')).body.todaySalesMinor, 100_00);
  await clean();
});

test('a refund takes its tax back, and can come off the bill in the same step', async () => {
  const t = await setup('c2', ADDED);
  const o = (await t.order()).body;
  const p = (await t.pay(o.id, 133_05)).body;
  const back = (await t.own('POST', `/orders/${o.id}/refunds`, { idempotencyKey: key(), paymentId: p.id, amountMinor: 33_33, reason: 'cold', offBill: true })).body;
  assert.deepEqual([back.totalMinor, back.paidMinor, back.discountReason], [99_72, 99_72, 'cold']);
  assert.equal(back.taxTakenMinor, back.taxMinor);
  const b = await t.books();
  assert.deepEqual([b['2400'], b['4000'] + b['4100'], b['4050']], [back.taxMinor, back.netMinor, back.totalMinor - back.taxMinor - back.netMinor]);
  assert.equal((await t.own('POST', `/orders/${o.id}/refunds`, { idempotencyKey: key(), paymentId: p.id, amountMinor: 99_72, reason: 'all' })).status, 201);
  const zero = await t.books();
  assert.deepEqual([zero['2400'], zero['4050'], zero['4000'] + zero['4100']], [0, 0, 0]);
  assert.equal((await t.own('POST', `/orders/${o.id}/status`, { status: 'cancelled' })).status, 200);
  await clean();
});

test('no service charge on takeaway, and a guest at a table may refuse it', async () => {
  const t = await setup('c3', INSIDE);
  const away = (await t.order({ type: 'takeaway' })).body;
  assert.deepEqual([away.serviceMinor, away.totalMinor], [0, 100_00]);
  const o = (await t.order({ discountMinor: 50_00, discountReason: 'friend' })).body;
  assert.deepEqual([o.serviceMinor, o.totalMinor], [5_00, 55_00]);
  const less = (await t.own('POST', `/orders/${o.id}/service`)).body;
  assert.deepEqual([less.serviceBp, less.totalMinor, less.discountReason], [0, 50_00, 'friend']);
  await t.pay(o.id, 50_00);
  assert.equal((await t.own('POST', `/orders/${o.id}/discount`, { amountMinor: 60_00, reason: 'x' })).body.error, 'already_paid_more_than_that');
  await clean();
});

test('new rates are for new orders, and a till without internet keeps the ones it had', async () => {
  const t = await setup('c4', ADDED);
  const before = (await t.order()).body;
  const menu = (await t.own('GET', '/menu/till')).body;
  assert.deepEqual(menu.rates[t.outlet.id], ADDED);
  await t.set({ serviceBp: 0, taxes: [], taxIncluded: false });
  assert.equal((await t.own('GET', `/orders/${before.id}`)).body.totalMinor, 133_05);
  assert.equal((await t.order()).body.totalMinor, 100_00);
  const sold = (await t.order({ offline: { menuId: menu.id, at: Date.now() - 60_000, ref: 'KT-1' } })).body;
  assert.equal(sold.totalMinor, 133_05);
  assert.equal((await t.pay(sold.id, 133_05)).status, 201);
  await clean();
});

test('a guest sees and sends the whole amount', async () => {
  const t = await setup('c5', ADDED);
  await t.own('POST', '/dining/tables', { outletId: t.outlet.id, label: '4', seats: 4 });
  const { codes } = (await t.own('POST', `/qr/outlets/${t.outlet.id}`, { mode: 'order' })).body;
  const [counter, table] = codes.map((c: any) => c.code);
  assert.deepEqual([(await api(null, 'GET', `/guest/${counter}`)).body.rates.serviceBp, (await api(null, 'GET', `/guest/${table}`)).body.rates.serviceBp], [0, 1000]);
  const ask = (totalMinor: number) => api(null, 'POST', `/guest/${table}/orders`, { idempotencyKey: key(), items: [{ itemId: t.kottu.id, qty: 1 }], totalMinor });
  assert.equal((await ask(100_00)).body.error, 'menu_changed');
  const asked = (await ask(133_05)).body;
  assert.deepEqual([asked.subtotalMinor, asked.totalMinor], [100_00, 133_05]);
  assert.equal((await t.own('POST', `/qr/orders/${asked.id}/accept`)).body.totalMinor, 133_05);
  await clean();
});

test('a cart without accounts can add tax; bad rates and other people are refused', async () => {
  const t = await setup('c6', { ...INSIDE, serviceBp: 0 }, 'street');
  const o = (await t.order()).body;
  await t.pay(o.id, o.totalMinor);
  assert.equal((await t.own('GET', `/reports/tax?from=${today}&to=${today}`)).body.outlets[0].taxMinor, 15_25);
  for (const wrong of [{ serviceBp: -1 }, { serviceBp: 10_001 }, { taxes: [{ name: '', bp: 1, onTop: false }] }, { taxes: [VAT, { ...VAT, name: 'vat' }] }, { taxes: 'x' }, { taxIncluded: 1 }]) {
    assert.equal((await t.own('POST', `/outlets/${t.outlet.id}/charges`, { ...ADDED, ...wrong })).status, 400);
  }
  const other = await setup('c7');
  assert.equal((await other.own('POST', `/outlets/${t.outlet.id}/charges`, ADDED)).status, 404);
  await withTenant(pool, t.tenantId, async client => { await client.query("DELETE FROM role_permissions WHERE permission = 'org.outlet.update' AND role_id IN (SELECT id FROM roles)"); });
  assert.equal((await t.set(ADDED)).status, 403);
  await clean();
});
