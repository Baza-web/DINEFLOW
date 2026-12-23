import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { request } from 'node:http';
import { createApp, OWNER_PERMISSIONS } from '../src/app.ts';
import { passwordProblem } from '../src/auth.ts';
import { createPool } from '../src/db.ts';
import * as F from '../src/foundation.ts';
import { DEFAULT_PLANS, PLATFORM_PERMISSIONS, seedPlatform } from '../src/seed.ts';

const url = process.env.DATABASE_URL ?? 'postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev';
const pool = createPool(url);
const servers: Server[] = [];
const serve = async (opts: object) => {
  const s = createApp(pool, 'secret', opts);
  await new Promise<void>(r => s.listen(0, r));
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
let base: string, admin: string;
const call = async (at: string, token: string | null, method: string, path: string, body?: object, headers: Record<string, string> = {}) => {
  const r = await fetch(at + path, { method, body: body && JSON.stringify(body), headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  return { status: r.status, body: (await r.json()) as any, headers: r.headers };
};
const api = (token: string | null, method: string, path: string, body?: object) => call(base, token, method, path, body);
const signIn = (at: string, tenantId: string, email: string, password: string, extra: object = {}, headers = {}) => call(at, null, 'POST', '/auth/login', { tenantId, email, password, ...extra }, headers);

before(async () => {
  await F.seedPlans(pool, DEFAULT_PLANS);
  await F.seedPlatformAdmin(pool, 'root@dineflow', 'platform-pass', PLATFORM_PERMISSIONS);
  base = await serve({ loginLimit: 1000 });
  admin = (await signIn(base, 'platform', 'root@dineflow', 'platform-pass')).body.token;
});
after(() => { servers.forEach(s => s.close()); });

async function setup(name: string, planCode = 'pro') {
  const r = await api(admin, 'POST', '/platform/tenants', { name, country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode, ownerEmail: `owner@${name.toLowerCase()}`, ownerPassword: 'first-key-77' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const tenantId = r.body.tenant.id as string, email = `owner@${name.toLowerCase()}`;
  const owner = (await signIn(base, tenantId, email, 'first-key-77')).body.token as string;
  const outlet = (await api(owner, 'POST', '/outlets', { name: 'Main' })).body.id as string;
  const item = (await api(owner, 'POST', '/menu/items', { name: 'Tea', priceMinor: 10000, station: 'bar' })).body.id as string;
  const staff = async (who: string, permissions: string[]) => {
    const role = (await api(owner, 'POST', '/roles', { name: who, permissions })).body.id;
    const id = (await api(owner, 'POST', '/users', { email: `${who}@${name.toLowerCase()}`, password: 'staff-key-77', roleIds: [role] })).body.id as string;
    return { id, token: (await signIn(base, tenantId, `${who}@${name.toLowerCase()}`, 'staff-key-77')).body.token as string };
  };
  return { tenantId, email, owner, outlet, item, staff };
}
const CASHIER = ['org.outlet.view', 'menu.item.view', 'pos.order.view', 'pos.order.create', 'pos.order.status', 'pos.payment.create', 'pos.shift.view', 'pos.shift.manage'];

test('two businesses cannot share a name, and an address signs in however it is typed', async () => {
  await setup('Alpha');
  const again = await api(admin, 'POST', '/platform/tenants', { name: 'ALPHA', country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode: 'street', ownerEmail: 'b@b', ownerPassword: 'first-key-77' });
  assert.deepEqual([again.status, again.body.error], [409, 'name_in_use']);
  assert.equal((await signIn(base, 'alpha', 'Owner@Alpha', 'first-key-77')).status, 200);
});

test('strangers cannot lock out a device its owner uses, nor write their own address', async () => {
  const t = await setup('Beta'), at = await serve({ loginLimit: 3, trustedProxies: 1 });
  const from = (a: string) => ({ 'x-forwarded-for': `1.1.1.1, ${a}` });
  const first = await signIn(at, t.tenantId, t.email, 'first-key-77', {}, from('7.7.7.7'));
  assert.equal(first.status, 200);
  const guess = async (a: string) => (await signIn(at, 'Beta', t.email, 'wrong', {}, from(a))).status;
  assert.deepEqual([await guess('9.9.9.9'), await guess('9.9.9.9'), await guess('9.9.9.9'), await guess('9.9.9.9')], [401, 401, 401, 429]);
  assert.equal((await signIn(at, t.tenantId, t.email, 'first-key-77', {}, from('8.8.8.8'))).status, 200, 'another address is not held up');
  // Many addresses together reach the limit of the account itself.
  for (let i = 0; i < 40; i++) await guess(`10.0.0.${i}`);
  assert.equal((await signIn(at, t.tenantId, t.email, 'first-key-77', {}, from('8.8.4.4'))).status, 429);
  assert.equal((await signIn(at, t.tenantId, t.email, 'first-key-77', { device: first.body.device }, from('8.8.4.4'))).status, 200, 'the known device still gets in');
  const other = await setup('Gamma');
  const theirs = (await signIn(base, other.tenantId, other.email, 'first-key-77')).body.device;
  for (const device of [theirs, `${first.body.device}x`, 'x', 5]) assert.equal((await signIn(at, t.tenantId, t.email, 'first-key-77', { device }, from('8.8.4.4'))).status, 429, 'somebody else\'s device proves nothing');
  assert.ok((await F.auditFor(pool, t.tenantId)).some((e: any) => e.action === 'auth.refused'));
});

test('an owner who lost the password gets a new one from the platform, and only owners do', async () => {
  const t = await setup('Delta'), cook = await t.staff('cook', ['kds.ticket.view']);
  const reset = (email: string, password: string, token = admin) => api(token, 'POST', `/platform/tenants/${t.tenantId}/owner-password`, { email, password });
  assert.equal((await reset(t.email, 'another-key-1', t.owner)).status, 401);
  assert.equal((await reset('cook@delta', 'another-key-1')).status, 404);
  assert.equal((await reset(t.email, 'delta123')).body.error, 'password_too_common');
  assert.equal((await reset(t.email, 'another-key-1')).status, 200);
  assert.equal((await api(t.owner, 'GET', '/users')).status, 401, 'signed out everywhere');
  assert.equal((await signIn(base, t.tenantId, t.email, 'another-key-1')).status, 200);
  assert.equal((await api(cook.token, 'GET', '/kds/tickets')).status, 200);
  assert.deepEqual((await api(admin, 'GET', '/platform/tenants')).body.find((x: any) => x.id === t.tenantId).owners, [t.email]);
});

test('turning access off and on again does not bring old sessions back', async () => {
  const t = await setup('Epsilon'), s = await t.staff('desk', ['org.outlet.view']);
  assert.equal((await api(s.token, 'GET', '/outlets')).status, 200);
  await api(t.owner, 'POST', `/users/${s.id}/deactivate`);
  await api(t.owner, 'POST', `/users/${s.id}/reactivate`);
  assert.equal((await api(s.token, 'GET', '/outlets')).status, 401);
});

test('passwords that are guessed first are refused', () => {
  for (const p of ['password', 'Password1!', '12345678', 'qwerty123', 'aaaaaaaa', 'dineflow2026', '19901225', 'nimal123']) assert.equal(passwordProblem(p, ['nimal@x.lk']), 'password_too_common', p);
  for (const p of ['first-key-77', 'kottu and tea', '493028571043857']) assert.equal(passwordProblem(p, ['nimal@x.lk']), undefined, p);
  assert.equal(passwordProblem('short'), 'password_too_short');
});

test('once the kitchen has started, cancelling needs a manager and a reason', async () => {
  const t = await setup('Zeta'), cashier = await t.staff('cashier', CASHIER);
  const order = async () => (await api(cashier.token, 'POST', '/orders', { idempotencyKey: `${Math.random()}`, outletId: t.outlet, type: 'takeaway', items: [{ itemId: t.item, qty: 1 }] })).body.id;
  const set = (token: string, id: string, status: string, reason?: string) => api(token, 'POST', `/orders/${id}/status`, { status, reason });
  assert.equal((await set(cashier.token, await order(), 'cancelled')).status, 200, 'a mistake just entered is simply cancelled');
  const id = await order();
  await set(cashier.token, id, 'preparing');
  assert.deepEqual([(await set(cashier.token, id, 'cancelled', 'left')).body.error, (await set(t.owner, id, 'cancelled')).body.error], ['cancel_needs_permission', 'cancel_needs_reason']);
  const done = await set(t.owner, id, 'cancelled', 'customer left');
  assert.deepEqual([done.status, done.body.cancelReason], [200, 'customer left']);
});

test('late cash cannot be put into a drawer that a colleague counted, and an old price is on record', async () => {
  const t = await setup('Eta'), a = await t.staff('anna', CASHIER), b = await t.staff('ben', CASHIER);
  const menuId = (await api(b.token, 'GET', '/menu/till')).body.id;
  const shift = (await api(a.token, 'POST', '/shifts', { outletId: t.outlet, openingFloatMinor: 0 })).body.id;
  const at = Date.now();
  await new Promise(r => setTimeout(r, 20));
  assert.equal((await api(a.token, 'POST', `/shifts/${shift}/close`, { countedMinor: 0, bankedMinor: 0 })).status, 200);
  assert.equal((await api(t.owner, 'POST', `/menu/items/${t.item}/price`, { priceMinor: 20000 })).status, 200);
  const sale = (await api(b.token, 'POST', '/orders', { idempotencyKey: 'late', outletId: t.outlet, type: 'takeaway', items: [{ itemId: t.item, qty: 1 }], offline: { menuId, at, ref: 'B-1' } }));
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const pay = (token: string) => api(token, 'POST', `/orders/${sale.body.id}/payments`, { idempotencyKey: 'late-pay', method: 'cash', amountMinor: sale.body.totalMinor, takenAt: at });
  assert.equal((await pay(b.token)).body.error, 'drawer_counted_by_someone_else');
  const paid = await pay(t.owner);
  assert.equal(paid.status, 201, JSON.stringify(paid.body));
  assert.ok((await F.auditFor(pool, t.tenantId)).some((e: any) => e.action === 'order.old_price'));
});

test('a lost database connection and a nonsense address do not hurt the server', async () => {
  await pool.query('SELECT 1');
  const killer = createPool(url);
  await killer.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()');
  await killer.end();
  await new Promise(r => setTimeout(r, 200));
  const status = await new Promise(resolve => { const r = request(`${base}`, { path: '//' }, x => { x.resume(); resolve(x.statusCode); }); r.end(); });
  assert.equal(status, 400);
  const health = await api(null, 'GET', '/health');
  assert.deepEqual([health.status, health.headers.get('x-content-type-options'), health.headers.get('cache-control')], [200, 'nosniff', 'no-store']);
});

// Last, because it signs the platform administrator of the tests above out.
test('a lost or stolen platform administrator is replaced from the server, not by restarting with other settings', async () => {
  assert.equal((await seedPlatform(pool, 'second@dineflow', 'some-other-key-1')).email, 'root@dineflow');
  assert.equal((await F.platformAdmins(pool)).length, 1);
  const run = (email: string, password: string) => spawnSync('node', ['apps/api/src/admin.ts'], { env: { ...process.env, DATABASE_URL: url, PLATFORM_ADMIN_EMAIL: email, PLATFORM_ADMIN_PASSWORD: password }, encoding: 'utf8' });
  assert.equal(run('new@dineflow', 'short').status, 1);
  const r = run('new@dineflow', 'a-much-better-key');
  assert.equal(r.status, 0, r.stderr);
  assert.equal((await api(admin, 'GET', '/platform/tenants')).status, 401);
  assert.equal((await signIn(base, 'platform', 'root@dineflow', 'platform-pass')).status, 401);
  assert.equal((await signIn(base, 'platform', 'new@dineflow', 'a-much-better-key')).status, 200);
  assert.ok(OWNER_PERMISSIONS.includes('pos.order.void'));
});
