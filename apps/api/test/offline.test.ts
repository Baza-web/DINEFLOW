import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { createPool, withPlatform, withTenant } from '../src/db.ts';
import * as F from '../src/foundation.ts';
import { runMonitor } from '../src/monitor.ts';

const pool = createPool(process.env.DATABASE_URL ?? 'postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev');
let server: Server;
let base: string;
const HOUR = 36e5, DAY = 24 * HOUR;

before(async () => {
  await F.seedPlans(pool, [
    { code: 'full', name: 'full', modules: ['organisation', 'pos', 'inventory', 'dining', 'finance', 'franchise'], limits: {} },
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
  const r = await api(admin, 'POST', '/platform/tenants', { name, country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode, ownerEmail: `o@${name}`, ownerPassword: 'owner-pass-1' });
  const tenantId = r.body.tenant.id as string;
  const token = await login(tenantId, `o@${name}`, 'owner-pass-1');
  const own = (method: string, path: string, body?: object) => api(token, method, path, body);
  const outlet = (await own('POST', '/outlets', { name: 'Colombo' })).body;
  const kottu = (await own('POST', '/menu/items', { name: 'Kottu', priceMinor: 1000, station: 'grill' })).body;
  const size = (await own('POST', '/menu/options', { name: 'Size', min: 1, max: 1, choices: [{ name: 'Regular' }, { name: 'Large', priceMinor: 400 }], itemIds: [kottu.id] })).body;
  const menu = (await own('GET', '/menu/till')).body;
  const sell = (more: object = {}, agoMs = HOUR, menuId = menu.id) => own('POST', '/orders', { idempotencyKey: key(), outletId: outlet.id, type: 'takeaway', items: [{ itemId: kottu.id, qty: 1, choices: [size.choices[1].id] }], offline: { menuId, at: Date.now() - agoMs, ref: 'KT-7' }, ...more });
  const pay = (id: string, more: object = {}, agoMs = 15 * DAY) => own('POST', `/orders/${id}/payments`, { idempotencyKey: key(), method: 'cash', amountMinor: 1400, takenAt: Date.now() - agoMs, ...more });
  return { tenantId, own, outlet, kottu, size, menu, sell, pay };
}
const day = (ago: number) => new Date(Date.now() - ago + 5.5 * HOUR).toISOString().slice(0, 10);

test('a sale made without internet is charged as the customer was, whatever the menu says now', async () => {
  const t = await setup('f1', 'street');
  assert.equal((await t.own('GET', '/menu/till')).body.id, t.menu.id);
  await t.own('POST', `/menu/items/${t.kottu.id}/price`, { priceMinor: 9000 });
  await t.own('POST', `/menu/options/${t.size.id}/remove`);
  await t.own('POST', `/menu/items/${t.kottu.id}`, { available: false });
  const now = (await t.own('GET', '/menu/till')).body;
  assert.notEqual(now.id, t.menu.id);

  const o = await t.sell();
  assert.deepEqual([o.status, o.body.totalMinor, o.body.tillRef, o.body.lines[0].choices[0].name], [201, 1400, 'KT-7', 'Large']);
  assert.ok(Math.abs(Date.now() - HOUR - o.body.createdAt) < 5000 && o.body.history[0].at === o.body.createdAt);
  assert.equal((await t.sell({}, HOUR, now.id)).body.error, 'invalid_item');
  assert.equal((await t.sell({ offline: undefined })).body.error, 'invalid_item');

  const other = await setup('f1b', 'street');
  assert.equal((await other.sell({}, HOUR, t.menu.id)).body.error, 'sale_too_old');
  assert.equal((await t.sell({}, 15 * DAY)).body.error, 'sale_too_old');
  for (const offline of [null, {}, { menuId: t.menu.id, at: 'x', ref: 'A' }, { menuId: t.menu.id, at: 1.5, ref: 'A' }, { menuId: t.menu.id, at: Date.now(), ref: 'too-long-a-reference' }]) assert.equal((await t.sell({ offline })).status, 400);
  // A clock that runs ahead does not put a sale in the future.
  assert.ok((await t.sell({}, -5 * HOUR)).body.createdAt <= Date.now() + 1000);
});

test('sending it again changes nothing, even when the first try did arrive', async () => {
  const t = await setup('f2');
  const k = key(), p = key();
  assert.equal((await t.sell({ idempotencyKey: k, offline: undefined, totalMinor: 1300 })).body.error, 'total_changed');
  const online = await t.sell({ idempotencyKey: k, offline: undefined, totalMinor: 1400 });
  assert.equal(online.body.tillRef, null);
  const again = await Promise.all([t.sell({ idempotencyKey: k }, 0), t.sell({ idempotencyKey: k }, 0)]);
  for (const r of again) assert.deepEqual([r.status, r.body.id, r.body.tillRef, r.body.createdAt], [200, online.body.id, 'KT-7', online.body.createdAt]);
  assert.deepEqual((await Promise.all([t.pay(online.body.id, { idempotencyKey: p }), t.pay(online.body.id, { idempotencyKey: p })])).map(r => r.status).sort(), [200, 201]);
  const o = (await t.own('GET', `/orders/${online.body.id}`)).body;
  assert.deepEqual([o.paidMinor, o.payments.length], [1400, 1]);
});

test('late cash counts on the day and in the drawer it was taken', async () => {
  const t = await setup('f3');
  await t.own('GET', '/accounts');
  const first = (await t.own('POST', '/shifts', { outletId: t.outlet.id, openingFloatMinor: 500 })).body;
  await withTenant(pool, t.tenantId, c => c.query(`UPDATE cash_shifts SET opened_at = now() - interval '50 hours' WHERE id = $1`, [first.id]));
  const counted = (await t.own('POST', `/shifts/${first.id}/close`, { countedMinor: 1900, bankedMinor: 0 })).body;
  assert.equal(counted.varianceMinor, 1400);
  await withTenant(pool, t.tenantId, c => c.query(`UPDATE cash_shifts SET closed_at = now() - interval '40 hours' WHERE id = $1`, [first.id]));
  const second = (await t.own('POST', '/shifts', { outletId: t.outlet.id, openingFloatMinor: 1900 })).body;

  const o = (await t.sell({}, 48 * HOUR)).body;
  assert.equal((await t.pay(o.id)).status, 201);
  const shifts = (await t.own('GET', '/shifts')).body;
  assert.equal(shifts.find((s: any) => s.id === first.id).lateMinor, 1400);
  assert.deepEqual([shifts.find((s: any) => s.id === first.id).varianceMinor, shifts.find((s: any) => s.id === second.id).expectedMinor], [0, 1900]);

  const dash = (await t.own('GET', '/reports/dashboard?days=7')).body;
  assert.deepEqual(dash.daily.filter((d: any) => d.salesMinor || d.orders), [{ date: day(48 * HOUR), salesMinor: 1400, orders: 1 }]);
  const pl = async (d: string) => (await t.own('GET', `/reports/profit-and-loss?from=${d}&to=${d}`)).body.revenueMinor;
  assert.deepEqual([await pl(day(48 * HOUR)), await pl(day(0))], [1400, 0]);
  // The drawer held 1,900 and the books now agree: 1,400 of sales, and nothing over.
  const balance = async () => { const tb = (await t.own('GET', '/reports/trial-balance')).body; return Object.fromEntries((tb.rows ?? tb.accounts ?? tb).map((a: any) => [a.code, a.debitMinor - a.creditMinor])); };
  const now = await balance();
  assert.deepEqual([now['1000'], now['4000'], now['5200'] ?? 0], [1400, -1400, 0]);

  // Sold just now: the open drawer. A later payment on the same order is an ordinary one.
  const fresh = (await t.sell({}, 0)).body;
  await t.pay(fresh.id, { amountMinor: 400 });
  await t.pay(fresh.id, { amountMinor: 1000, takenAt: undefined });
  assert.equal((await t.own('GET', '/shifts')).body.find((s: any) => s.id === second.id).expectedMinor, 3300);
  assert.equal((await t.pay(fresh.id, { amountMinor: 1, method: 'room', bookingId: 'x' })).status, 400);
  assert.deepEqual(await runMonitor(pool), []);
});

test('a late sale never changes a period whose royalty is already worked out', async () => {
  const t = await setup('f4'), boss = await setup('f4-boss');
  const agreement = (await withPlatform(pool, async c => (await c.query(
    `INSERT INTO franchise_agreements (franchisor_tenant_id, franchisee_tenant_id, royalty_model, basis, flat_rate_bp, created_by, starts_on) SELECT $1, $2, 'flat', 'gross_sales', 500, id, '2020-01-01' FROM users WHERE tenant_id = $1 LIMIT 1 RETURNING id, created_by`, [boss.tenantId, t.tenantId])).rows[0]));
  await withPlatform(pool, c => c.query(`INSERT INTO royalty_statements (agreement_id, period_start, period_end, gross_sales_minor, computed_royalty_minor, royalty_due_minor, computed_by) VALUES ($1, $2, $3, 0, 0, 0, $4)`, [agreement.id, day(5 * DAY), day(2 * DAY), agreement.created_by]));
  const [covered, after] = [(await t.sell({}, 3 * DAY)).body, (await t.sell({}, DAY)).body];
  for (const o of [covered, after]) assert.equal((await t.pay(o.id)).status, 201);
  const daily = (await t.own('GET', '/reports/dashboard?days=7')).body.daily.filter((d: any) => d.salesMinor).map((d: any) => d.date);
  assert.deepEqual(daily, [day(DAY), day(0)]);
  assert.deepEqual(await runMonitor(pool), []);
});

// Two drawers: one counted 40 hours ago with nothing in it, one open since then.
async function twoDrawers(t: Awaited<ReturnType<typeof setup>>, countedMinor = 0) {
  const first = (await t.own('POST', '/shifts', { outletId: t.outlet.id, openingFloatMinor: 0 })).body;
  await t.own('POST', `/shifts/${first.id}/close`, { countedMinor, bankedMinor: 0 });
  await withTenant(pool, t.tenantId, c => c.query(`UPDATE cash_shifts SET opened_at = now() - interval '50 hours', closed_at = now() - interval '40 hours' WHERE id = $1`, [first.id]));
  const second = (await t.own('POST', '/shifts', { outletId: t.outlet.id, openingFloatMinor: countedMinor })).body;
  await withTenant(pool, t.tenantId, c => c.query(`UPDATE cash_shifts SET opened_at = now() - interval '39 hours' WHERE id = $1`, [second.id]));
  return async () => { const all = (await t.own('GET', '/shifts')).body; return [first, second].map(s => all.find((x: any) => x.id === s.id).expectedMinor); };
}

test('cash belongs to the drawer it was paid into, not the one open when the order was taken', async () => {
  const t = await setup('f5');
  const drawers = await twoDrawers(t);
  const o = (await t.sell({}, 45 * HOUR)).body;
  assert.equal((await t.pay(o.id, {}, 30 * HOUR)).status, 201);
  assert.deepEqual(await drawers(), [0, 1400]);
  assert.deepEqual(await runMonitor(pool), []);
});

test('an ordinary order cannot be paid into a drawer that is already counted', async () => {
  const t = await setup('f6');
  const drawers = await twoDrawers(t);
  const k = key(), old = (await t.sell({ idempotencyKey: k, offline: undefined })).body;
  await withTenant(pool, t.tenantId, c => c.query(`UPDATE orders SET created_at = now() - interval '45 hours' WHERE id = $1`, [old.id]));
  assert.equal((await t.sell({ idempotencyKey: k }, 0)).body.tillRef, null);
  await t.pay(old.id, {}, 45 * HOUR);
  assert.deepEqual(await drawers(), [0, 1400]);
});

test('cash counted before the books began is not counted again when its sale arrives', async () => {
  const t = await setup('f7', 'street');
  await twoDrawers(t, 1400);
  const admin = await login('platform', 'root@dineflow', 'platform-pass');
  const up = await api(admin, 'POST', `/platform/tenants/${t.tenantId}/subscription`, { planCode: 'full' });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const cash = async () => { const tb = (await t.own('GET', '/reports/trial-balance')).body; const a = (tb.rows ?? tb.accounts ?? tb).find((x: any) => x.code === '1000'); return a.debitMinor - a.creditMinor; };
  const before = await cash();
  await t.pay((await t.sell({}, 45 * HOUR)).body.id);
  assert.deepEqual([before, await cash()], [1400, 1400]);
  assert.deepEqual(await runMonitor(pool), []);
});
