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
  store.plans.set('pro', { code: 'pro', modules: ['organisation', 'pos', 'inventory', 'procurement', 'finance'], limits: {} });
  store.plans.set('basic', { code: 'basic', modules: ['organisation', 'pos', 'inventory'], limits: {} });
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
  return { owner, outlet };
}
type T = Awaited<ReturnType<typeof setup>>;
const tb = async (t: T) => (await api(t.owner, 'GET', '/reports/trial-balance')).body as any;
const bal = (r: any, code: string) => r.rows.find((x: any) => x.code === code);

test('default chart is created per tenant and manual journals must balance', async () => {
  const t = await setup('f1');
  const accs = (await api(t.owner, 'GET', '/accounts')).body as any[];
  const cash = accs.find(a => a.code === '1000'), sales = accs.find(a => a.code === '4000');
  const post = (lines: object[], extra = {}) => api(t.owner, 'POST', '/journal', { memo: 'm', lines, ...extra });
  assert.equal((await post([{ accountId: cash.id, debitMinor: 100 }, { accountId: sales.id, creditMinor: 90 }])).body.error, 'unbalanced');
  assert.equal((await post([{ accountId: cash.id, debitMinor: 100 }])).status, 400);
  assert.equal((await post([{ accountId: cash.id, debitMinor: 100, creditMinor: 100 }, { accountId: sales.id, creditMinor: 0, debitMinor: 0 }])).status, 400);
  assert.equal((await post([{ accountId: cash.id, debitMinor: 1.5 }, { accountId: sales.id, creditMinor: 1.5 }])).status, 400);
  const ok = await post([{ accountId: cash.id, debitMinor: 100 }, { accountId: sales.id, creditMinor: 100 }], { idempotencyKey: 'j1' });
  assert.equal(ok.status, 201);
  assert.equal((await post([{ accountId: cash.id, debitMinor: 100 }, { accountId: sales.id, creditMinor: 100 }], { idempotencyKey: 'j1' })).body.id, ok.body.id);
  assert.equal((await api(t.owner, 'POST', '/accounts', { code: '1000', name: 'dup', type: 'asset' })).body.error, 'duplicate_code');
});

test('reversal mirrors the entry once, nets to zero, and keeps the original', async () => {
  const t = await setup('f2');
  const accs = (await api(t.owner, 'GET', '/accounts')).body as any[];
  const [cash, sales] = [accs.find(a => a.code === '1000'), accs.find(a => a.code === '4000')];
  const je = (await api(t.owner, 'POST', '/journal', { memo: 'm', lines: [{ accountId: cash.id, debitMinor: 500 }, { accountId: sales.id, creditMinor: 500 }] })).body;
  assert.equal((await api(t.owner, 'POST', `/journal/${je.id}/reverse`)).status, 201);
  assert.equal((await api(t.owner, 'POST', `/journal/${je.id}/reverse`)).body.error, 'already_reversed');
  const r = await tb(t);
  assert.equal(bal(r, '1000').debitMinor, 500);
  assert.equal(bal(r, '1000').creditMinor, 500);
  assert.equal(r.balanced, true);
  const list = (await api(t.owner, 'GET', '/journal')).body as any[];
  assert.equal(list.length, 2);
  assert.ok(list.find(j => j.id === je.id).reversedBy);
});

test('sales, goods receipts and cost of goods post automatically and the books stay balanced', async () => {
  const t = await setup('f3');
  const sup = (await api(t.owner, 'POST', '/suppliers', { name: 'S' })).body;
  const beef = (await api(t.owner, 'POST', '/ingredients', { name: 'Beef', unit: 'g' })).body;
  const burger = (await api(t.owner, 'POST', '/menu/items', { name: 'Burger', priceMinor: 150000, station: 'grill' })).body;
  await api(t.owner, 'POST', `/menu/items/${burger.id}/recipe`, { lines: [{ ingredientId: beef.id, qty: 200 }] });
  const mgrRole = (await api(t.owner, 'POST', '/roles', { name: 'A', permissions: ['proc.po.approve'] })).body;
  await api(t.owner, 'POST', '/users', { email: 'm@f3', password: 'manager-pass-1', roleIds: [mgrRole.id] });
  const mgr = await login((await api(t.owner, 'GET', '/outlets')).body[0].tenantId, 'm@f3', 'manager-pass-1');
  const po = (await api(t.owner, 'POST', '/purchase-orders', { supplierId: sup.id, outletId: t.outlet.id, lines: [{ ingredientId: beef.id, qty: 1000, unitCostMinor: 50 }] })).body;
  await api(mgr, 'POST', `/purchase-orders/${po.id}/approve`);
  await api(t.owner, 'POST', `/purchase-orders/${po.id}/receive`, { idempotencyKey: 'g', lines: [{ ingredientId: beef.id, qty: 1000 }] });
  await api(t.owner, 'POST', `/purchase-orders/${po.id}/receive`, { idempotencyKey: 'g', lines: [{ ingredientId: beef.id, qty: 1000 }] });

  const o = (await api(t.owner, 'POST', '/orders', { idempotencyKey: 'o', outletId: t.outlet.id, type: 'dine_in', items: [{ itemId: burger.id, qty: 1 }] })).body;
  await api(t.owner, 'POST', `/orders/${o.id}/status`, { status: 'preparing' });
  await api(t.owner, 'POST', `/orders/${o.id}/status`, { status: 'preparing' });
  await api(t.owner, 'POST', `/orders/${o.id}/payments`, { idempotencyKey: 'p1', method: 'cash', amountMinor: 100000 });
  const card = (await api(t.owner, 'POST', `/orders/${o.id}/payments`, { idempotencyKey: 'p2', method: 'card', amountMinor: 50000 })).body;
  let r = await tb(t);
  assert.equal(bal(r, '1010').debitMinor, 0); // pending card is not revenue yet
  await api(t.owner, 'POST', `/payments/${card.id}/verify`);
  await api(t.owner, 'POST', `/payments/${card.id}/verify`);
  r = await tb(t);
  assert.equal(bal(r, '1000').debitMinor, 100000);
  assert.equal(bal(r, '1010').debitMinor, 50000);
  assert.equal(bal(r, '4000').creditMinor, 150000);
  assert.equal(bal(r, '2100').creditMinor, 50000);
  assert.equal(bal(r, '5000').debitMinor, 10000);
  assert.equal(bal(r, '1200').debitMinor, 50000);
  assert.equal(bal(r, '1200').creditMinor, 10000);
  assert.equal(r.balanced, true);
});

test('finance is tenant-isolated and plan-gated; no postings without the module', async () => {
  const a = await setup('f4a');
  const b = await setup('f4b');
  const accsA = (await api(a.owner, 'GET', '/accounts')).body as any[];
  assert.equal((await api(b.owner, 'POST', '/journal', { memo: 'x', lines: [{ accountId: accsA[0].id, debitMinor: 1 }, { accountId: accsA[1].id, creditMinor: 1 }] })).body.error, 'invalid_line');
  assert.equal((await tb(b)).debitMinor, 0);
  const c = await setup('f4c', 'basic');
  assert.equal((await api(c.owner, 'GET', '/accounts')).status, 402);
});
