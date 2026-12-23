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
    { code: 'pro', name: 'pro', modules: ['organisation', 'pos', 'inventory', 'finance'], limits: {} },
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

async function setup(name: string, planCode = 'pro') {
  const admin = await login('platform', 'root@dineflow', 'platform-pass');
  const r = await api(admin, 'POST', '/platform/tenants', { name, country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode, ownerEmail: `o@${name}`, ownerPassword: 'owner-pass-1' });
  const tenantId = r.body.tenant.id as string;
  const token = await login(tenantId, `o@${name}`, 'owner-pass-1');
  const own = (method: string, path: string, body?: object) => api(token, method, path, body);
  const outlet = (await own('POST', '/outlets', { name: 'Colombo' })).body;
  const item = async (itemName: string, priceMinor: number, station: string) => (await own('POST', '/menu/items', { name: itemName, priceMinor, station })).body;
  const [burger, tea, coffee] = [await item('Burger', 1500, 'grill'), await item('Tea', 300, 'bar'), await item('Coffee', 500, 'bar')];
  const as = async (role: string, permissions: string[]) => {
    const { id } = (await own('POST', '/roles', { name: role, permissions })).body;
    await own('POST', '/users', { email: `${role}@${name}`, password: 'staff-pass-1', roleIds: [id] });
    const staff = await login(tenantId, `${role}@${name}`, 'staff-pass-1');
    return (method: string, path: string, body?: object) => api(staff, method, path, body);
  };
  const order = (...items: object[]) => own('POST', '/orders', { idempotencyKey: key(), outletId: outlet.id, type: 'dine_in', items });
  return { tenantId, own, as, outlet, item, burger, tea, coffee, order };
}
type T = Awaited<ReturnType<typeof setup>>;
const size = async (t: T) => (await t.own('POST', '/menu/options', { name: 'Size', min: 1, max: 1, choices: [{ name: 'Regular' }, { name: 'Large', priceMinor: 400 }], itemIds: [t.burger.id] })).body;
const extras = async (t: T, more: object = {}) => (await t.own('POST', '/menu/options', { name: 'Extras', min: 0, max: 2, choices: [{ name: 'Cheese', priceMinor: 150 }, { name: 'Egg', priceMinor: 100 }, { name: 'Bacon', priceMinor: 250 }], itemIds: [t.burger.id], ...more })).body;

test('choices set the price, are copied onto the order, and reach the kitchen', async () => {
  const t = await setup('m1', 'street');
  const s = await size(t), e = await extras(t);
  const o = await t.order({ itemId: t.burger.id, qty: 2, choices: [e.choices[2].id, s.choices[1].id, e.choices[0].id], note: 'cut in half' }, { itemId: t.tea.id, qty: 1 });
  assert.equal(o.status, 201);
  assert.equal(o.body.totalMinor, 2 * (1500 + 400 + 150 + 250) + 300);
  assert.deepEqual(o.body.lines[0].choices, [{ group: 'Size', name: 'Large', priceMinor: 400 }, { group: 'Extras', name: 'Cheese', priceMinor: 150 }, { group: 'Extras', name: 'Bacon', priceMinor: 250 }]);

  // The menu changing, or the question going away, leaves the order as it was sold.
  await t.own('POST', `/menu/options/${s.id}`, { name: 'Size', min: 1, max: 1, choices: [{ id: s.choices[1].id, name: 'Huge', priceMinor: 900 }], itemIds: [t.burger.id] });
  assert.equal((await t.own('POST', `/menu/options/${e.id}/remove`)).status, 200);
  assert.deepEqual((await t.own('GET', `/orders/${o.body.id}`)).body, o.body);
  const grill = (await t.own('GET', '/kds/tickets')).body.find((k: any) => k.station === 'grill');
  assert.deepEqual([grill.lines[0].note, grill.lines[0].choices.length], ['cut in half', 3]);
});

test('an order is refused unless every question is answered as the menu allows', async () => {
  const t = await setup('m2', 'street');
  const s = await size(t), e = await extras(t);
  const [regular, large] = s.choices.map((c: any) => c.id), [cheese, egg, bacon] = e.choices.map((c: any) => c.id);
  const other = await setup('m2b', 'street');
  const theirs = (await size(other)).choices[0].id;
  for (const choices of [[], [cheese], [regular, large], [regular, cheese, egg, bacon], [regular, cheese, cheese], [regular, theirs], ['nonsense']]) {
    assert.equal((await t.order({ itemId: t.burger.id, qty: 1, choices })).body.error, 'invalid_choice', JSON.stringify(choices));
  }
  assert.equal((await t.order({ itemId: t.tea.id, qty: 1, choices: [regular] })).body.error, 'invalid_choice');
  assert.equal((await t.order({ itemId: t.burger.id, qty: 1, choices: [regular], note: 'x'.repeat(101) })).status, 400);
  assert.equal((await t.order({ itemId: t.burger.id, qty: 1, choices: [regular] })).status, 201);

  assert.equal((await t.own('POST', `/menu/choices/${cheese}`, { available: false })).status, 200);
  assert.equal((await t.order({ itemId: t.burger.id, qty: 1, choices: [regular, cheese] })).body.error, 'invalid_choice');
  assert.equal((await other.own('POST', `/menu/choices/${egg}`, { available: false })).status, 404);
  assert.equal((await other.own('POST', `/menu/options/${s.id}/remove`)).status, 404);
  assert.equal((await other.own('POST', '/menu/options', { name: 'Size', min: 0, max: 1, choices: [{ name: 'A' }], itemIds: [t.burger.id] })).status, 400);
  assert.equal((await other.own('GET', '/menu/options')).body.length, 1);
});

test('a question must make sense before it is saved', async () => {
  const t = await setup('m3', 'street');
  const good = { name: 'Spice', min: 1, max: 1, choices: [{ name: 'Mild' }, { name: 'Hot' }], itemIds: [] };
  for (const bad of [{ min: 2, max: 1 }, { min: 3, max: 3 }, { max: 0 }, { choices: [] }, { choices: [{ name: 'Hot' }, { name: 'hot' }] }, { choices: [{ name: 'Hot', priceMinor: -5 }] }, { choices: [{ id: t.tea.id, name: 'Hot' }] }, { name: '' }, { itemIds: ['x'] }]) {
    assert.equal((await t.own('POST', '/menu/options', { ...good, ...bad })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await t.own('GET', '/menu/options')).body.length, 0);
  assert.equal((await t.own('POST', '/menu/options', good)).status, 201);
});

test('choices add to and leave out stock, and never put any back', async () => {
  const t = await setup('m4');
  const ing = async (name: string) => (await t.own('POST', '/ingredients', { name, unit: 'g', reorderLevel: 0 })).body.id as string;
  const [beef, cheese] = [await ing('Beef'), await ing('Cheese')];
  for (const id of [beef, cheese]) await t.own('POST', '/stock/receipts', { idempotencyKey: key(), outletId: t.outlet.id, ingredientId: id, qty: 1000, totalCostMinor: 10000 });
  await t.own('POST', `/menu/items/${t.burger.id}/recipe`, { lines: [{ ingredientId: beef, qty: 100 }, { ingredientId: cheese, qty: 20 }] });
  const g = await extras(t, { max: 3, choices: [{ name: 'Double beef', priceMinor: 600, uses: [{ ingredientId: beef, qty: 100 }] }, { name: 'No cheese', uses: [{ ingredientId: cheese, qty: -50 }] }] });
  const o = (await t.order({ itemId: t.burger.id, qty: 2, choices: g.choices.map((c: any) => c.id) })).body;
  await t.own('POST', `/orders/${o.id}/status`, { status: 'preparing' });
  const held = Object.fromEntries((await t.own('GET', '/stock')).body.map((s: any) => [s.name, s.qty]));
  assert.deepEqual(held, { Beef: 600, Cheese: 1000 });
  assert.equal((await t.own('GET', `/orders/${o.id}`)).body.costMinor, 4000);
  assert.deepEqual(await runMonitor(pool), []);

  assert.equal((await t.own('POST', '/menu/options', { name: 'X', min: 0, max: 1, choices: [{ name: 'A', uses: [{ ingredientId: t.tea.id, qty: 1 }] }], itemIds: [] })).status, 400);
  // Someone without recipes neither sees nor loses them.
  const editor = await t.as('editor', ['menu.item.view', 'menu.item.update']);
  const seen = (await editor('GET', '/menu/options')).body[0];
  assert.equal(seen.choices[0].uses, undefined);
  const { id, ...rest } = seen;
  assert.equal((await editor('POST', `/menu/options/${id}`, { ...rest, name: 'Add-ons' })).status, 200);
  assert.deepEqual((await t.own('GET', '/menu/options')).body[0].choices.map((c: any) => c.uses.length), [1, 1]);
  assert.equal((await editor('POST', `/menu/options/${id}`, { ...rest, choices: [{ ...rest.choices[0], uses: [] }] })).status, 403);
  assert.equal((await editor('POST', `/menu/options/${id}`, { ...rest, choices: [{ ...rest.choices[0], priceMinor: 1 }] })).body.error, 'menu_price_needs_permission');
});

const meal = (t: T, more: object = {}) => t.own('POST', '/menu/items', { name: 'Meal', priceMinor: 1700, parts: [{ name: 'Main', items: [{ itemId: t.burger.id }] }, { name: 'Drink', items: [{ itemId: t.tea.id }, { itemId: t.coffee.id, extraMinor: 100 }] }], ...more });

test('a combo has one price, and each part goes to its own station and uses its own recipe', async () => {
  const t = await setup('m5');
  const s = await size(t);
  const beans = (await t.own('POST', '/ingredients', { name: 'Beans', unit: 'g', reorderLevel: 0 })).body.id;
  await t.own('POST', '/stock/receipts', { idempotencyKey: key(), outletId: t.outlet.id, ingredientId: beans, qty: 100, totalCostMinor: 1000 });
  await t.own('POST', `/menu/items/${t.coffee.id}/recipe`, { lines: [{ ingredientId: beans, qty: 10 }] });
  const m = (await meal(t)).body;
  const [main, drink] = m.parts;
  const parts = [{ partId: main.id, itemId: t.burger.id, choices: [s.choices[1].id] }, { partId: drink.id, itemId: t.coffee.id }];
  const o = (await t.order({ itemId: m.id, qty: 2, parts, note: 'No sugar' })).body;
  assert.equal(o.totalMinor, 2 * (1700 + 400 + 100));
  const top = o.lines.filter((l: any) => !l.partOf);
  assert.deepEqual(top.map((l: any) => [l.name, l.unitPriceMinor]), [['Meal', 1700]]);
  assert.deepEqual(o.lines.filter((l: any) => l.partOf === top[0].id).map((l: any) => [l.name, l.unitPriceMinor, l.qty]), [['Burger', 400, 2], ['Coffee', 100, 2]]);
  const tickets = (await t.own('GET', '/kds/tickets')).body;
  assert.deepEqual(tickets.map((k: any) => [k.station, k.lines.map((l: any) => [l.name, l.comboName, l.note])]).sort(), [['bar', [['Coffee', 'Meal', 'No sugar']]], ['grill', [['Burger', 'Meal', 'No sugar']]]]);

  await t.own('POST', `/orders/${o.id}/status`, { status: 'preparing' });
  assert.equal((await t.own('GET', '/stock')).body[0].qty, 80);
  assert.deepEqual((await t.own('GET', '/reports/food-cost')).body.itemsWithoutRecipe, ['Burger']);
  assert.deepEqual((await t.own('GET', '/reports/dashboard')).body.topItems.map((i: any) => [i.name, i.qty, i.valueMinor]), [['Meal', 2, o.totalMinor]]);
  assert.deepEqual(await runMonitor(pool), []);

  await withPlatform(pool, c => c.query('UPDATE order_lines SET unit_price_minor = unit_price_minor + 1 WHERE id = $1', [top[0].id]));
  assert.deepEqual((await runMonitor(pool))!.map(p => p.check), ['order_total']);
  await withPlatform(pool, c => c.query('UPDATE order_lines SET unit_price_minor = unit_price_minor - 1 WHERE id = $1', [top[0].id]));

  for (const wrong of [[], [parts[0]], [parts[0], parts[0]], [parts[0], { partId: drink.id, itemId: t.burger.id, choices: [s.choices[0].id] }], [{ ...parts[0], choices: [] }, parts[1]], [...parts, parts[1]]]) {
    assert.equal((await t.order({ itemId: m.id, qty: 1, parts: wrong })).body.error, 'invalid_choice', JSON.stringify(wrong));
  }
  assert.equal((await t.order({ itemId: t.tea.id, qty: 1, parts: [parts[1]] })).body.error, 'invalid_choice');
  await t.own('POST', `/menu/items/${t.coffee.id}`, { available: false });
  assert.equal((await t.order({ itemId: m.id, qty: 1, parts })).body.error, 'invalid_item');
});

test('combos cannot hold combos, keep their part ids, and need the price permission for extras', async () => {
  const t = await setup('m6', 'street');
  const other = await setup('m6b', 'street');
  const m = (await meal(t)).body;
  const holding = (itemId: string) => [{ name: 'All', items: [{ itemId }] }];
  assert.equal((await meal(t, { parts: holding(m.id) })).body.error, 'combo_in_combo');
  assert.equal((await t.own('POST', `/menu/items/${t.burger.id}`, { parts: holding(t.tea.id) })).body.error, 'combo_in_combo');
  assert.equal((await t.own('POST', `/menu/items/${m.id}`, { parts: holding(m.id) })).body.error, 'combo_in_combo');
  for (const parts of [[], holding(other.tea.id), [{ name: 'Empty', items: [] }], [{ name: 'Twice', items: [{ itemId: t.tea.id }, { itemId: t.tea.id }] }]]) assert.equal((await meal(t, { parts })).status, 400);
  assert.equal((await t.own('GET', '/menu/items')).body.length, 4);

  const editor = await t.as('editor', ['menu.item.view', 'menu.item.update']);
  const [main, drink] = m.parts;
  assert.equal((await editor('POST', `/menu/items/${m.id}`, { parts: [drink, { ...main, name: 'Burger' }] })).status, 200);
  assert.deepEqual((await t.own('GET', '/menu/items')).body.find((i: any) => i.id === m.id).parts.map((p: any) => [p.id, p.name]), [[drink.id, 'Drink'], [main.id, 'Burger']]);
  assert.equal((await editor('POST', `/menu/items/${m.id}`, { parts: [{ ...drink, items: [{ itemId: t.coffee.id, extraMinor: 0 }] }] })).body.error, 'menu_price_needs_permission');
});

test('two edits at the same moment cannot put a combo inside a combo', async () => {
  const t = await setup('m7', 'street');
  for (let i = 0; i < 6; i++) {
    const [a, b] = [await t.item(`A${i}`, 100, 'bar'), await t.item(`B${i}`, 100, 'bar')];
    const into = (id: string, itemId: string) => t.own('POST', `/menu/items/${id}`, { parts: [{ name: 'All', items: [{ itemId }] }] });
    const done = await Promise.all([into(a.id, b.id), into(b.id, a.id)]);
    assert.deepEqual(done.map(r => r.status).sort(), [200, 400]);
  }
});

test('what is asked of a whole combo reaches every cook and the stock', async () => {
  const t = await setup('m8');
  const [bun, nuts] = await Promise.all(['Bun', 'Nuts'].map(async name => (await t.own('POST', '/ingredients', { name, unit: 'each', reorderLevel: 0 })).body.id as string)) as [string, string];
  for (const id of [bun, nuts]) await t.own('POST', '/stock/receipts', { idempotencyKey: key(), outletId: t.outlet.id, ingredientId: id, qty: 100, totalCostMinor: 1000 });
  await t.own('POST', `/menu/items/${t.burger.id}/recipe`, { lines: [{ ingredientId: bun, qty: 2 }, { ingredientId: nuts, qty: 3 }] });
  const m = (await meal(t)).body;
  const g = (await t.own('POST', '/menu/options', { name: 'Meal', min: 0, max: 3, itemIds: [m.id], choices: [{ name: 'Large', priceMinor: 400, uses: [{ ingredientId: bun, qty: 1 }] }, { name: 'No nuts', uses: [{ ingredientId: nuts, qty: -5 }] }] })).body;
  const [main, drink] = m.parts;
  const o = await t.order({ itemId: m.id, qty: 2, choices: g.choices.map((c: any) => c.id), parts: [{ partId: main.id, itemId: t.burger.id }, { partId: drink.id, itemId: t.tea.id }] });
  assert.equal(o.body.totalMinor, 2 * 2100);
  const tickets = (await t.own('GET', '/kds/tickets')).body;
  assert.deepEqual(tickets.map((k: any) => k.lines.map((l: any) => [l.name, l.choices.map((c: any) => c.name)])).sort(), [[['Burger', ['Large', 'No nuts']]], [['Tea', ['Large', 'No nuts']]]]);
  await t.own('POST', `/orders/${o.body.id}/status`, { status: 'preparing' });
  assert.deepEqual(Object.fromEntries((await t.own('GET', '/stock')).body.map((s: any) => [s.name, s.qty])), { Bun: 94, Nuts: 100 });
  assert.deepEqual(await runMonitor(pool), []);
});

test('an extra price cannot be lost, or a recipe seen, by someone who may do neither', async () => {
  const t = await setup('m9');
  const beef = (await t.own('POST', '/ingredients', { name: 'Beef', unit: 'g', reorderLevel: 0 })).body.id;
  const g = (await t.own('POST', '/menu/options', { name: 'Size', min: 1, max: 1, itemIds: [t.burger.id], choices: [{ name: 'Regular' }, { name: 'Large', priceMinor: 400, uses: [{ ingredientId: beef, qty: 50 }] }] })).body;
  const [regular, large] = g.choices;
  const m = (await meal(t)).body, [main, drink] = m.parts;
  const editor = await t.as('editor', ['menu.item.view', 'menu.item.update']);
  const save = (choices: object[]) => editor('POST', `/menu/options/${g.id}`, { name: 'Size', min: 1, max: 1, itemIds: [t.burger.id], choices });
  for (const choices of [[{ name: 'large' }], [{ id: regular.id, name: 'Large' }], [{ name: 'Huge', priceMinor: 100 }]]) assert.equal((await save(choices)).body.error, 'menu_price_needs_permission', JSON.stringify(choices));
  const ok = await save([{ id: regular.id, name: 'Regular' }, { id: large.id, name: 'Large', priceMinor: 400 }, { name: 'Small' }]);
  assert.deepEqual([ok.status, ok.body.choices.length, 'uses' in ok.body.choices[1]], [200, 3, false]);
  assert.equal((await editor('POST', `/menu/items/${m.id}`, { parts: [main, { name: 'Drink', items: drink.items.map((i: any) => ({ itemId: i.itemId })) }] })).body.error, 'menu_price_needs_permission');
  assert.equal((await editor('POST', `/menu/items/${m.id}`, { parts: [main, { name: 'Drink', items: drink.items }] })).status, 200);
});

test('a combo can be changed while its items are being ordered', async () => {
  const t = await setup('m10', 'street');
  const m = (await meal(t)).body;
  const items = [t.coffee, t.tea, t.burger].sort((a, b) => (a.id < b.id ? 1 : -1)).map(i => ({ itemId: i.id, qty: 1 }));
  for (let i = 0; i < 15; i++) {
    const done = await Promise.all([t.order(...items), t.own('POST', `/menu/items/${m.id}`, { parts: m.parts }), t.order(...items), t.own('POST', `/menu/items/${m.id}`, { parts: m.parts })]);
    assert.deepEqual(done.map(r => r.status), [201, 200, 201, 200]);
  }
});
