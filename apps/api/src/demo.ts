// Fills an empty database with fictional businesses for demonstrations: a kottu cart, a restaurant
// network with a franchisee, and a hotel, each with weeks of trading. Everything goes through the real
// API, one day at a time; after each day the whole database is moved back by a day.
//   DATABASE_URL=… PLATFORM_ADMIN_EMAIL=… PLATFORM_ADMIN_PASSWORD=… DEMO_PASSWORD=… npm run demo [days]
import { chargesOn, NO_CHARGES, type Rates } from './charges.ts';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createApp } from './app.ts';
import { createPool, withPlatform } from './db.ts';
import * as F from './foundation.ts';
import { chargePastNights } from './hotel-pg.ts';
import type { Group, Part } from './menu-pg.ts';
import { runMonitor } from './monitor.ts';
import { seedPlatform } from './seed.ts';

const need = (name: string) => { const v = process.env[name]; if (!v) { console.error(`Set ${name}`); process.exit(1); } return v; };
const DAYS = Number(process.argv[2] ?? 35);
const ZONE = 'Asia/Colombo';
const PASSWORD = need('DEMO_PASSWORD');
const pool = createPool(need('DATABASE_URL'));
const adminEmail = need('PLATFORM_ADMIN_EMAIL'), adminPassword = need('PLATFORM_ADMIN_PASSWORD');
await seedPlatform(pool, adminEmail, adminPassword);
// Dates are rewritten for every row, so this must never touch a database with real business in it.
if ((await F.listTenants(pool)).length) { console.error('This database already has restaurants in it. Demo data needs an empty one.'); process.exit(1); }

const server = createApp(pool, randomUUID() + randomUUID(), { loginLimit: 1000 });
await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
type Call = (method: string, path: string, body?: object) => Promise<any>;
const as = (token: string | null): Call => async (method, path, body) => {
  const r = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} });
  const data = await r.json() as any;
  if (!r.ok) throw Object.assign(new Error(`${method} ${path}: ${r.status} ${JSON.stringify(data)}`), { code: data.error });
  return data;
};
const login = async (tenantId: string, email: string, password: string) => as((await as(null)('POST', '/auth/login', { tenantId, email, password })).token);
// For things that may simply not be possible, such as booking a room when the hotel is full.
const unless = async <T>(codes: string[], work: Promise<T>) => { try { return await work; } catch (e) { if (codes.includes((e as { code: string }).code)) return undefined; throw e; } };
const key = () => ({ idempotencyKey: randomUUID() });
const eight = async (jobs: (() => Promise<unknown>)[]) => { const q = [...jobs]; await Promise.all(Array.from({ length: 8 }, async () => { for (let j; (j = q.shift());) await j(); })); };

let seed = 42; // the same businesses every time
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const pick = <T>(a: readonly T[]): T => a[int(0, a.length - 1)]!;
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date());
const plus = (n: number) => new Date(Date.parse(today()) + n * 86_400_000).toISOString().slice(0, 10);
const weekday = (daysAgo: number) => new Date(Date.parse(plus(-daysAgo))).getUTCDay();
const BUSY = [1.15, .75, .8, .85, .95, 1.25, 1.35]; // Sunday first

const columns = (await pool.query(`SELECT table_name AS t, array_agg(column_name || ' ' || data_type) AS cols FROM information_schema.columns JOIN information_schema.tables USING (table_schema, table_name)
  WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND data_type IN ('date', 'timestamp with time zone') AND table_name NOT IN ('schema_migrations', 'users', 'monitor_runs') GROUP BY 1`)).rows as { t: string; cols: string[] }[];
async function endOfDay() {
  await withPlatform(pool, async c => {
    for (const { t, cols } of columns) {
      // Far away and back again, so that no row passes through a date another row still holds.
      const shift = (days: string) => c.query(`UPDATE "${t}" SET ${cols.map(x => { const [name, type] = x.split(' '); return type === 'date' ? `"${name}" = "${name}" ${days}` : `"${name}" = "${name}" ${days} * interval '1 day'`; }).join(', ')}`);
      // Nights carry their date in words too, on the bill and in the key that stops a second posting.
      const written = t === 'folio_entries' ? ['description', `kind = 'night'`] : t === 'journal_entries' ? ['source_key', `source = 'room_night'`] : undefined;
      const rewrite = (days: string) => written && c.query(`UPDATE ${t} SET ${written[0]} = left(${written[0]}, -10) || (right(${written[0]}, 10)::date ${days}) WHERE ${written[1]}`);
      await c.query(`ALTER TABLE "${t}" DISABLE TRIGGER USER`);
      for (const days of ['- 100001', '+ 100000']) { await shift(days); await rewrite(days); }
      await c.query(`ALTER TABLE "${t}" ENABLE TRIGGER USER`);
    }
  });
  await chargePastNights(pool);
}

// ---------- Setting up ----------
type Dish = [name: string, category: string, price: number, station: string, recipe: Record<string, number>];
interface Outlet { id: string; name: string; perDay: number; float: number }
interface Business { name: string; own: Call; outlets: Outlet[]; dishes: (Dish & { id?: string })[]; ids: string[]; stock: Record<string, { id: string; price: number }>; suppliers: { id: string; name: string; sells: string[] }[]; cashShare: number; dineIn: number; manager: Call; asks: Group[]; combos: { id: string; parts: Part[] }[] }

const PANTRY: Record<string, [unit: string, reorder: number, price: number, supplier: string]> = {
  Chicken: ['g', 8000, 1.35, 'Negombo Fish and Meat'], Prawns: ['g', 4000, 3.2, 'Negombo Fish and Meat'], Fish: ['g', 6000, 1.9, 'Negombo Fish and Meat'],
  Rice: ['g', 15000, .24, 'Lanka Dry Goods'], Flour: ['g', 12000, .22, 'Lanka Dry Goods'], Egg: ['each', 120, 48, 'Lanka Dry Goods'], 'Coconut milk': ['ml', 8000, .55, 'Lanka Dry Goods'], 'Tea leaves': ['g', 600, 2.1, 'Lanka Dry Goods'], 'Coffee beans': ['g', 1000, 4.8, 'Lanka Dry Goods'],
  'Fresh milk': ['ml', 9000, .46, 'Highland Dairy'], 'King coconut': ['each', 30, 120, 'Highland Dairy'], Lime: ['each', 60, 22, 'Highland Dairy'],
};
const DISHES: Dish[] = [
  ['Chicken Kottu', 'Mains', 1450, 'kitchen', { Chicken: 140, Flour: 160, Egg: 1 }], ['Rice and Curry', 'Mains', 1200, 'kitchen', { Rice: 230, Fish: 80, 'Coconut milk': 80 }], ['Seafood Fried Rice', 'Mains', 2200, 'kitchen', { Rice: 200, Prawns: 90, Egg: 1 }],
  ['Lamprais', 'Mains', 1850, 'kitchen', { Rice: 220, Chicken: 120, 'Coconut milk': 60 }], ['Devilled Prawns', 'Mains', 2650, 'kitchen', { Prawns: 200 }], ['Fish Ambul Thiyal', 'Mains', 1950, 'kitchen', { Fish: 190 }], ['Grilled Chicken Burger', 'Mains', 1850, 'grill', { Chicken: 180, Flour: 90 }],
  ['Egg Hopper', 'Short eats', 180, 'grill', { Egg: 1, Flour: 40, 'Coconut milk': 40 }], ['Fish Cutlet', 'Short eats', 150, 'grill', { Fish: 35, Flour: 20 }], ['Vegetable Roti', 'Short eats', 160, 'grill', { Flour: 70 }],
  ['Watalappan', 'Desserts', 480, 'kitchen', { Egg: 1, 'Coconut milk': 90 }], ['Curd and Treacle', 'Desserts', 520, 'kitchen', { 'Fresh milk': 160 }],
  ['Masala Tea', 'Drinks', 450, 'bar', { 'Tea leaves': 4, 'Fresh milk': 120 }], ['Iced Coffee', 'Drinks', 700, 'bar', { 'Coffee beans': 16, 'Fresh milk': 150 }], ['King Coconut', 'Drinks', 350, 'bar', { 'King coconut': 1 }], ['Lime Soda', 'Drinks', 420, 'bar', { Lime: 2 }],
];
const CART: Dish[] = [['Chicken Kottu', 'Kottu', 850, 'grill', {}], ['Cheese Kottu', 'Kottu', 1100, 'grill', {}], ['Egg Kottu', 'Kottu', 700, 'grill', {}], ['Vegetable Kottu', 'Kottu', 600, 'grill', {}], ['Egg Roti', 'Roti', 200, 'grill', {}], ['Plain Tea', 'Drinks', 60, 'grill', {}], ['Milk Tea', 'Drinks', 120, 'grill', {}], ['Ginger Beer', 'Drinks', 250, 'grill', {}]];

const admin = await login('platform', adminEmail, adminPassword);
async function open(b: { name: string; plan: string; domain: string; outlets: [string, number][]; dishes: Dish[]; cashShare: number; dineIn: number }): Promise<Business & { tenantId: string }> {
  const { tenant } = await admin('POST', '/platform/tenants', { name: b.name, country: 'LK', currency: 'LKR', timezone: ZONE, planCode: b.plan, ownerEmail: `owner@${b.domain}`, ownerPassword: PASSWORD });
  await admin('POST', `/platform/tenants/${tenant.id}/status`, { status: 'active' });
  const own = await login(tenant.id, `owner@${b.domain}`, PASSWORD);
  const r: Business & { tenantId: string } = {
    tenantId: tenant.id, name: b.name, own, outlets: [], dishes: b.dishes, ids: [], stock: {}, suppliers: [], cashShare: b.cashShare, dineIn: b.dineIn, manager: own, asks: [], combos: [],
  };
  let brandId: string | undefined;
  if (b.outlets.length > 1) {
    const company = await own('POST', '/companies', { name: `${b.name} (Pvt) Ltd`, country: 'LK', currency: 'LKR' });
    brandId = (await own('POST', '/brands', { name: b.name, companyId: company.id })).id;
  }
  for (const [name, perDay] of b.outlets) r.outlets.push({ id: (await own('POST', '/outlets', { name, brandId })).id, name, perDay, float: 1_000_000 });
  for (const [name, category, price, station] of b.dishes) r.ids.push((await own('POST', '/menu/items', { name, category, priceMinor: price * 100, station })).id);
  if (b.dishes.some(d => Object.keys(d[4]).length)) {
    for (const [name, [unit, reorderLevel, price]] of Object.entries(PANTRY)) r.stock[name] = { id: (await own('POST', '/ingredients', { name, unit, reorderLevel })).id, price };
    for (const [i, d] of b.dishes.entries()) await own('POST', `/menu/items/${r.ids[i]}/recipe`, { lines: Object.entries(d[4]).map(([n, qty]) => ({ ingredientId: r.stock[n]!.id, qty })) });
    for (const name of new Set(Object.values(PANTRY).map(p => p[3]))) r.suppliers.push({ id: (await own('POST', '/suppliers', { name, contact: 'orders@supplier.example' })).id, name, sells: Object.keys(PANTRY).filter(k => PANTRY[k]![3] === name) });
  }
  await addOptions(r);
  return r;
}
type Ask = [name: string, min: number, max: number, items: string[], choices: [name: string, price: number, uses?: Record<string, number>][]];
const HOT: Ask[4] = [['Medium', 0], ['Mild', 0], ['Extra hot', 0]];
const CART_ASKS: Ask[] = [['Spice', 1, 1, ['Chicken Kottu', 'Cheese Kottu', 'Egg Kottu', 'Vegetable Kottu'], HOT], ['Extras', 0, 3, ['Chicken Kottu', 'Egg Kottu', 'Vegetable Kottu'], [['Cheese', 250], ['Extra egg', 100], ['Extra chicken', 300]]]];
const ASKS: Ask[] = [
  ['Spice', 1, 1, ['Chicken Kottu', 'Rice and Curry', 'Devilled Prawns'], HOT],
  ['Burger extras', 0, 2, ['Grilled Chicken Burger'], [['Fried egg', 150, { Egg: 1 }], ['Double chicken', 650, { Chicken: 180 }], ['No bun', 0, { Flour: -90 }]]],
  ['Milk', 1, 1, ['Masala Tea', 'Iced Coffee'], [['Fresh milk', 0], ['Coconut milk', 120, { 'Fresh milk': -150, 'Coconut milk': 120 }], ['No milk', 0, { 'Fresh milk': -150 }]]],
];
async function addOptions(b: Business) {
  const idOf = (dish: string) => b.ids[b.dishes.findIndex(d => d[0] === dish)]!;
  const stocked = Object.keys(b.stock).length > 0;
  for (const [name, min, max, items, choices] of stocked ? ASKS : CART_ASKS) {
    b.asks.push(await b.own('POST', '/menu/options', { name, min, max, itemIds: items.map(idOf), choices: choices.map(([choice, price, uses = {}]) => ({ name: choice, priceMinor: price * 100, ...(stocked && { uses: Object.entries(uses).map(([n, qty]) => ({ ingredientId: b.stock[n]!.id, qty })) }) })) }));
  }
  const part = (name: string, ...items: [string, number][]) => ({ name, items: items.map(([dish, extra]) => ({ itemId: idOf(dish), extraMinor: extra * 100 })) });
  const [name, price, parts] = stocked
    ? ['Burger Meal', 2100, [part('Burger', ['Grilled Chicken Burger', 0]), part('Drink', ['Lime Soda', 0], ['Masala Tea', 0], ['Iced Coffee', 200])]] as const
    : ['Kottu and Drink', 850, [part('Kottu', ['Chicken Kottu', 100], ['Egg Kottu', 0], ['Cheese Kottu', 300]), part('Drink', ['Milk Tea', 0], ['Ginger Beer', 120])]] as const;
  b.combos.push(await b.own('POST', '/menu/items', { name, category: 'Combos', priceMinor: price * 100, parts }));
}
async function hire(b: Business, domain: string, people: [name: string, role: string, allows: (permission: string) => boolean][]) {
  const all = (await b.own('GET', '/roles')).flatMap((r: { permissions: string[] }) => r.permissions) as string[];
  for (const [name, role, allows] of people) {
    const roles = await b.own('GET', '/roles');
    const id = roles.find((r: { name: string }) => r.name === role)?.id ?? (await b.own('POST', '/roles', { name: role, permissions: all.filter(allows) })).id;
    await b.own('POST', '/users', { email: `${name}@${domain}`, password: PASSWORD, roleIds: [id] });
    if (role === 'Manager') b.manager = await login(b.name, `${name}@${domain}`, PASSWORD);
  }
}
const oneOf = (...list: string[]) => (p: string) => ['org.outlet.view', ...list].includes(p);
const CASHIER = oneOf('menu.item.view', 'pos.order.view', 'pos.order.create', 'pos.order.status', 'pos.payment.create', 'pos.payment.verify', 'pos.shift.view', 'pos.shift.manage');
const KITCHEN = oneOf('kds.ticket.view', 'kds.ticket.update');
const MANAGER = (p: string) => !p.startsWith('franchise') && !p.startsWith('org.company') && !p.startsWith('fin.');

// ---------- Trading ----------
// Cheaper, quicker things sell more often.
const popular = (b: Business) => b.dishes.flatMap((d, i) => Array.from({ length: d[2] < 500 ? 3 : d[2] < 1500 ? 4 : 1 }, () => i));
const COMBOS = .15;
const answers = (b: Business, itemId: string) => b.asks.filter(g => g.itemIds.includes(itemId)).flatMap(g => (g.min ? [rnd() < .6 ? g.choices[0]! : pick(g.choices)] : rnd() < .3 ? [pick(g.choices)] : [])).map(c => c.id);
async function order(b: Business, outlet: Outlet, extra: object = {}) {
  const list = popular(b), chosen = new Map<number, number>();
  for (let i = int(1, 4); i--;) { const k = pick(list); chosen.set(k, (chosen.get(k) ?? 0) + int(1, 2)); }
  const items: object[] = [...chosen].map(([k, qty]) => ({ itemId: b.ids[k], qty, choices: answers(b, b.ids[k]!), ...(rnd() < .04 && { note: pick(['No onions', 'Sauce on the side', 'Allergic to nuts']) }) }));
  if (rnd() < COMBOS) {
    const combo = pick(b.combos);
    items.push({ itemId: combo.id, qty: 1, parts: combo.parts.map(p => { const { itemId } = pick(p.items); return { partId: p.id, itemId, choices: answers(b, itemId) }; }) });
  }
  const dineIn = rnd() < b.dineIn;
  return b.own('POST', '/orders', { ...key(), outletId: outlet.id, type: dineIn ? 'dine_in' : pick(['takeaway', 'takeaway', 'delivery']), ...(dineIn && !('reservationId' in extra) && { tableLabel: String(int(1, 12)) }), items, ...extra });
}
async function pay(b: Business, o: { id: string; totalMinor: number }, how?: object) {
  const method = how ?? { method: rnd() < b.cashShare ? 'cash' : 'card' };
  const p = await b.own('POST', `/orders/${o.id}/payments`, { ...key(), amountMinor: o.totalMinor, ...method });
  if ('method' in method && method.method === 'card') await b.own('POST', `/payments/${p.id}/verify`);
  return p;
}
async function sale(b: Business, outlet: Outlet, extra?: object, how?: object) {
  const o = await order(b, outlet, extra);
  const plain = !extra && !how;
  if (plain && rnd() < .012) return void await b.own('POST', `/orders/${o.id}/status`, { status: 'cancelled' });
  if (plain && rnd() < .05) { const d = Math.round(o.totalMinor / 1000) * 100; o.totalMinor = (await b.own('POST', `/orders/${o.id}/discount`, { amountMinor: d, reason: 'Regular customer' })).totalMinor; }
  const p = await pay(b, o, how);
  await b.own('POST', `/orders/${o.id}/status`, { status: 'completed' });
  if (plain && rnd() < .01) await b.own('POST', `/orders/${o.id}/refunds`, { ...key(), paymentId: p.id, amountMinor: Math.round(o.totalMinor / 200) * 100, reason: 'Wrong dish' });
}

// Once a week, each outlet buys what it will use in the next eight days or so.
async function restock(b: Business, daysLeft: number) {
  const list = popular(b);
  for (const outlet of b.outlets) {
    const held = new Map<string, number>((await b.own('GET', `/stock?outletId=${outlet.id}`)).map((s: { ingredientId: string; qty: number }) => [s.ingredientId, s.qty]));
    const wanted = (name: string) => outlet.perDay * 3.75 * 9.5 * list.reduce((s, i) => s + (b.dishes[i]![4][name] ?? 0), 0) / list.length + outlet.perDay * 9.5 * COMBOS * (b.dishes.find(d => d[0] === 'Grilled Chicken Burger')![4][name] ?? 0);
    for (const s of b.suppliers) {
      const lines = s.sells.map(name => { const { id, price } = b.stock[name]!, step = PANTRY[name]![0] === 'each' ? 10 : 100; const qty = Math.ceil((wanted(name) - (held.get(id) ?? 0)) / step) * step; return { ingredientId: id, qty, totalMinor: Math.round(qty * price * (.96 + rnd() * .1)) * 100 }; }).filter(l => l.qty > 0);
      if (!lines.length) continue;
      // Nobody may approve their own order.
      const po = await b.manager('POST', '/purchase-orders', { supplierId: s.id, outletId: outlet.id, lines });
      await b.own('POST', `/purchase-orders/${po.id}/approve`);
      await b.manager('POST', `/purchase-orders/${po.id}/receive`, { ...key(), lines: lines.map(({ ingredientId, qty }) => ({ ingredientId, qty })) });
      const invoice = await b.own('POST', '/supplier-invoices', { purchaseOrderId: po.id, invoiceNumber: `${s.name.split(' ')[0]!.toUpperCase()}-${po.number}`, invoiceDate: plus(0), dueDate: plus(14), totalMinor: po.totalMinor });
      if (daysLeft > 14) await b.own('POST', `/supplier-invoices/${invoice.id}/payments`, { ...key(), amountMinor: invoice.totalMinor, method: 'bank' });
    }
  }
}

const NAMES = ['Anura Perera', 'Dilani Fernando', 'Kasun Silva', 'Fathima Rizwan', 'Suresh Kumar', 'Tharushi Jayawardena', 'Mohamed Naleem', 'Priya Nadarajah', 'Emma Clarke', 'Lukas Weber', 'Yuki Tanaka', 'Sofia Rossi', 'Daniel Okafor', 'Chen Wei', 'Aisha Khan', 'Oliver Smith', 'Nadeesha Bandara', 'Ravi Shankar', 'Hanna Larsen', 'Carlos Mendes'];
const guest = () => { const i = int(0, NAMES.length - 1); return { name: NAMES[i]!, phone: `077 000 ${String(1000 + i * 37)}` }; };

async function setTables(b: Business, outlet: Outlet, areas: [string, number[]][]) {
  let n = 0;
  for (const [area, seats] of areas) for (const s of seats) await b.own('POST', '/dining/tables', { outletId: outlet.id, label: String(++n), area, seats: s });
}
const reserve = (b: Business, outlet: Outlet, inDays: number) => unless(['no_table_free', 'time_in_past'], b.own('POST', '/dining/reservations', {
  ...key(), outletId: outlet.id, date: plus(inDays), time: pick(['12:30', '13:00', '18:30', '19:00', '19:30', '20:00', '20:30']), party: pick([2, 2, 2, 3, 4, 4, 5, 6]), guest: guest(), note: rnd() < .2 ? pick(['Birthday', 'High chair', 'Window table if possible', 'Nut allergy']) : undefined }));
async function serve(b: Business, outlet: Outlet) {
  for (const r of await b.own('GET', `/dining/reservations?outletId=${outlet.id}&date=${today()}`)) {
    if (r.status !== 'booked') continue;
    if (rnd() < .08) { await b.own('POST', `/dining/reservations/${r.id}/${pick(['no-show', 'cancel'])}`); continue; }
    await b.own('POST', `/dining/reservations/${r.id}/seat`);
    await sale(b, outlet, { type: 'dine_in', reservationId: r.id }, { method: pick(['cash', 'card']) });
    await b.own('POST', `/dining/reservations/${r.id}/finish`);
  }
}

// ---------- The hotel ----------
const types: { id: string }[] = [];
async function book(h: Business, inDays: number) {
  const nights = pick([1, 1, 2, 2, 3, 3, 4, 5]);
  const b = await unless(['room_not_available'], h.own('POST', '/hotel/bookings', { ...key(), outletId: h.outlets[0]!.id, roomTypeId: pick([types[0]!, types[0]!, types[1]!, types[1]!, types[2]!]).id, arrival: plus(inDays), departure: plus(inDays + nights), guest: guest(), guestsCount: int(1, 2), source: pick(['direct', 'phone', 'online', 'online', 'agent', 'walk-in']), note: rnd() < .12 ? pick(['Late arrival', 'Quiet room please', 'Honeymoon']) : undefined }));
  if (b && inDays > 0 && rnd() < .4) await h.own('POST', `/hotel/bookings/${b.id}/payments`, { ...key(), method: pick(['card', 'bank']), amountMinor: b.nights[0].rateMinor });
}
async function hotelDay(h: Business, last: boolean) {
  const all = await h.own('GET', `/hotel/bookings?outletId=${h.outlets[0]!.id}&from=${plus(-1)}&to=${plus(1)}`) as any[];
  const leaving = all.filter(b => b.status === 'in_house' && b.departure <= today());
  for (const b of last ? leaving.slice(2) : leaving) {
    const { dueMinor } = await h.own('GET', `/hotel/bookings/${b.id}`);
    if (dueMinor > 0) await h.own('POST', `/hotel/bookings/${b.id}/payments`, { ...key(), method: pick(['card', 'card', 'cash', 'bank']), amountMinor: dueMinor });
    if (dueMinor < 0) await h.own('POST', `/hotel/bookings/${b.id}/refunds`, { ...key(), method: 'bank', amountMinor: -dueMinor, reason: 'Paid too much' });
    await h.own('POST', `/hotel/bookings/${b.id}/check-out`);
  }
  const dirty = (await h.own('GET', '/hotel/setup')).rooms.filter((r: any) => r.housekeeping === 'dirty');
  for (const r of last ? dirty.slice(4) : dirty) await h.own('POST', `/hotel/rooms/${r.id}/housekeeping`, { status: 'clean' });
  if (!last) for (let i = int(0, 2); i--;) await book(h, 0); // walked in, or rang this morning
  const arriving = (await h.own('GET', `/hotel/bookings?outletId=${h.outlets[0]!.id}&from=${plus(-6)}&to=${today()}`)).filter((b: any) => b.status === 'booked' && b.arrival <= today());
  for (const b of last ? arriving.slice(3) : arriving) {
    if (rnd() < .04 || b.departure <= today()) { const { balanceMinor } = await h.own('GET', `/hotel/bookings/${b.id}`); await h.own('POST', `/hotel/bookings/${b.id}/no-show`, { reason: 'Did not arrive', keepMinor: -balanceMinor }); continue; }
    await unless(['room_not_clean', 'room_occupied'], h.own('POST', `/hotel/bookings/${b.id}/check-in`));
  }
  const staying = (await h.own('GET', `/hotel/bookings?outletId=${h.outlets[0]!.id}&from=${today()}&to=${today()}`)).filter((b: any) => b.status === 'in_house');
  for (const b of staying) {
    if (rnd() < .55) await sale(h, pick(h.outlets), { type: 'dine_in' }, { method: 'room', bookingId: b.id });
    if (rnd() < .15) { const [description, price] = pick([['Laundry', 2500], ['Minibar', 3200], ['Airport transfer', 9500], ['Spa', 12000]] as [string, number][]); await h.own('POST', `/hotel/bookings/${b.id}/charges`, { ...key(), description, amountMinor: price * 100 }); }
  }
}

// ---------- Everything together ----------
const cart = await open({ name: "Malli's Kottu Cart", plan: 'street', domain: 'cart.example', outlets: [['Galle Face', 34]], dishes: CART, cashShare: 1, dineIn: 0 });
const urban = await open({ name: 'Urban Table', plan: 'enterprise', domain: 'urbantable.example', outlets: [['Colombo', 16], ['Kandy', 10], ['Galle', 7]], dishes: DISHES, cashShare: .55, dineIn: .6 });
const hotel = await open({ name: 'Lagoon Bay Hotel', plan: 'hotel', domain: 'lagoonbay.example', outlets: [['Lagoon Bay', 8], ['Rooftop Grill', 7]], dishes: DISHES, cashShare: .35, dineIn: .85 });
const partner = await open({ name: 'Urban Table Negombo', plan: 'pro', domain: 'negombo.example', outlets: [['Negombo Beach', 11]], dishes: DISHES, cashShare: .6, dineIn: .6 });
// Example rates only. The group's menu prices include tax; the hotel adds it to the bill.
const VAT = [{ name: 'VAT', bp: 1800, onTop: false }];
const CHARGES = new Map<Business, Rates>([[urban, { serviceBp: 1000, taxes: VAT, taxIncluded: true }], [hotel, { serviceBp: 1000, taxes: VAT, taxIncluded: false }]]);
for (const [b, rates] of CHARGES) for (const o of b.outlets) await b.own('POST', `/outlets/${o.id}/charges`, { ...rates, taxNumber: 'DEMO-000-7000' });
await hotel.own('POST', `/outlets/${hotel.outlets[0]!.id}/stay-charges`, { ...CHARGES.get(hotel)!, taxNumber: 'DEMO-000-7000' });

await hire(urban, 'urbantable.example', [['nimal', 'Manager', MANAGER], ['ishara', 'Cashier', CASHIER], ['ruwan', 'Kitchen', KITCHEN]]);
await hire(partner, 'negombo.example', [['nimal', 'Manager', MANAGER]]);
await hire(hotel, 'lagoonbay.example', [
  ['nimal', 'Manager', MANAGER],
  ['sanduni', 'Front desk', oneOf('hotel.booking.view', 'hotel.booking.manage', 'hotel.folio.charge', 'hotel.folio.payment', 'hotel.housekeeping.update', 'dining.reservation.view', 'dining.reservation.manage', 'pos.order.view', 'pos.shift.view', 'pos.shift.manage')],
  ['kamala', 'Housekeeping', oneOf('hotel.housekeeping.update')], ['dinesh', 'Waiter', oneOf('menu.item.view', 'pos.order.view', 'pos.order.create', 'pos.order.status', 'dining.reservation.view', 'dining.reservation.manage')], ['ruwan', 'Kitchen', KITCHEN]]);
for (const o of urban.outlets) await setTables(urban, o, [['Main', [2, 2, 2, 4, 4, 4, 6]], ['Terrace', [2, 4, 4, 8]]]);
await setTables(hotel, hotel.outlets[1]!, [['Rooftop', [2, 2, 2, 4, 4, 6]], ['Bar', [2, 2]]]);

const soap = await hotel.own('POST', '/ingredients', { name: 'Guest soap', unit: 'each', reorderLevel: 40 }), water = await hotel.own('POST', '/ingredients', { name: 'Water bottle', unit: 'each', reorderLevel: 60 });
for (const [i, cost] of [[soap, 90], [water, 60]] as const) await hotel.own('POST', '/stock/receipts', { ...key(), outletId: hotel.outlets[0]!.id, ingredientId: i.id, qty: 1000, totalCostMinor: 1000 * cost * 100 });
for (const [name, sleeps, rate, weekend, numbers] of [['Standard', 2, 18500, null, ['101', '102', '103', '104', '105', '106', '107', '108']], ['Deluxe', 3, 27500, 32000, ['201', '202', '203', '204', '205', '206']], ['Lagoon Suite', 4, 52000, 60000, ['301', '302']]] as const) {
  const t = await hotel.own('POST', '/hotel/room-types', { outletId: hotel.outlets[0]!.id, name, sleeps, rateMinor: rate * 100, weekendRateMinor: weekend && weekend * 100, supplies: [{ ingredientId: soap.id, qty: 2 }, { ingredientId: water.id, qty: 2 }] });
  await hotel.own('POST', '/hotel/rooms', { roomTypeId: t.id, numbers: [...numbers] });
  types.push(t);
}
for (let i = 0; i < 12; i++) await book(hotel, int(0, 4));

const all = [cart, urban, hotel, partner];
const accountId = async (b: Business, code: string) => (await b.own('GET', '/accounts')).find((a: { code: string }) => a.code === code).id;
const journal = async (b: Business, memo: string, dr: string, cr: string, amount: number) => b.own('POST', '/journal', { memo, date: today(), lines: [{ accountId: await accountId(b, dr), debitMinor: amount * 100 }, { accountId: await accountId(b, cr), creditMinor: amount * 100 }] });
await journal(urban, 'Owner investment', '1020', '3000', 4_000_000); await journal(hotel, 'Owner investment', '1020', '3000', 6_000_000); await journal(partner, 'Owner investment', '1020', '3000', 1_500_000);

for (let d = DAYS; d >= 0; d--) {
  const last = d === 0;
  if ((DAYS - d) % 7 === 0) for (const b of all) if (b.suppliers.length) await restock(b, d);
  await Promise.all(all.map(async b => {
    const shifts = await Promise.all(b.outlets.map(o => b.own('POST', '/shifts', { outletId: o.id, openingFloatMinor: o.float })));
    if (b === hotel) await hotelDay(hotel, last);
    await eight(b.outlets.flatMap(o => Array.from({ length: Math.round(o.perDay * BUSY[weekday(d)]! * (.85 + rnd() * .3) * (last ? .7 : 1)) }, () => () => sale(b, o))));
    for (const o of b === urban ? urban.outlets.slice(0, 2) : b === hotel ? [hotel.outlets[1]!] : []) { if (!last) await serve(b, o); for (let i = int(1, 3); i--;) await reserve(b, o, int(1, 5)); }
    if (b === hotel) for (let i = int(3, 6); i--;) await book(hotel, pick([1, 1, 1, 2, 3, 5, 8, 13]));
    if (last) return;
    if (b.suppliers.length && weekday(d) === 2) await b.own('POST', '/stock/adjustments', { ...key(), outletId: b.outlets[0]!.id, ingredientId: b.stock.Fish!.id, qtyDelta: -int(3, 8) * 100, reason: 'waste' });
    for (const [i, s] of shifts.entries()) {
      if (rnd() < .15) await unless(['insufficient_cash'], b.own('POST', `/shifts/${s.id}/cash`, { ...key(), kind: 'expense', amountMinor: int(8, 40) * 10_000, reason: pick(['Gas cylinder', 'Cleaning supplies', 'Three-wheeler hire', 'Ice']) }));
      const due = (await b.own('GET', '/shifts')).find((x: { id: string }) => x.id === s.id).expectedMinor;
      const counted = Math.max(0, due + (rnd() < .2 ? pick([-20000, -5000, 10000]) : 0));
      b.outlets[i]!.float = Math.min(counted, 1_000_000);
      await b.own('POST', `/shifts/${s.id}/close`, { countedMinor: counted, bankedMinor: counted - b.outlets[i]!.float });
    }
  }));
  if (last) break;
  if (d % 7 === 3) for (const [b, scale] of [[urban, 1], [hotel, 1.6], [partner, .35]] as const) {
    await journal(b, 'Wages', '6000', '1020', Math.round(170_000 * scale));
    if (d % 28 === 3) { await journal(b, 'Rent', '6100', '1020', Math.round(260_000 * scale)); await journal(b, 'Electricity and water', '6200', '1020', Math.round(95_000 * scale)); }
  }
  await endOfDay();
  if (d % 7 === 0) console.log(`${d} days to go`);
}

// Things to look at right now: orders cooking, guests at tables, a purchase waiting for approval.
for (const b of all) for (let i = 0; i < 5; i++) {
  const o = await order(b, b.outlets[i % b.outlets.length]!);
  if (i % 2) await b.own('POST', `/orders/${o.id}/status`, { status: 'preparing' });
  if (i === 3) await pay(b, o, { method: 'cash' });
}
for (const [b, o] of [[urban, urban.outlets[0]!], [hotel, hotel.outlets[1]!]] as const) {
  for (let i = 0; i < 6; i++) await reserve(b, o, 0);
  const due = (await b.own('GET', `/dining/reservations?outletId=${o.id}&date=${today()}`)).filter((r: { status: string }) => r.status === 'booked');
  for (const r of due.slice(0, 2)) if (await unless(['table_occupied'], b.own('POST', `/dining/reservations/${r.id}/seat`))) await order(b, o, { type: 'dine_in', reservationId: r.id });
}
// Codes that guests scan, with an order from a phone waiting at each.
for (const [b, o, name, table, dishes] of [[cart, cart.outlets[0]!, 'Kasun', null, [['Egg Roti', 3], ['Ginger Beer', 1]]], [urban, urban.outlets[0]!, undefined, '3', [['Lamprais', 2], ['King Coconut', 2]]], [hotel, hotel.outlets[1]!, undefined, '5', [['Seafood Fried Rice', 1], ['Lime Soda', 2]]]] as [Business, Outlet, string | undefined, string | null, [string, number][]][]) {
  const { codes } = await b.own('POST', `/qr/outlets/${o.id}`, { mode: 'order' });
  const items = dishes.map(([dish, qty]) => ({ itemId: b.ids[b.dishes.findIndex(d => d[0] === dish)], qty }));
  const { totalMinor } = chargesOn(dishes.reduce((s, [dish, qty]) => s + qty * b.dishes.find(d => d[0] === dish)![2] * 100, 0), CHARGES.get(b) ?? NO_CHARGES);
  await b.own('POST', `/guest/${codes.find((c: { table: string | null }) => c.table === table).code}/orders`, { ...key(), items, totalMinor, guestName: name });
}
// A code in every hotel room: two guests have asked for something, and one has ordered to the room.
{
  const [rooms, grill] = hotel.outlets as [Outlet, Outlet];
  const { codes } = await hotel.own('POST', `/qr/rooms/${rooms.id}`, { on: true, serviceOutletId: grill.id });
  const inHouse = new Set((await hotel.own('GET', `/hotel/bookings?outletId=${rooms.id}&from=${today()}&to=${today()}`)).filter((b: { status: string }) => b.status === 'in_house').map((b: { roomId: string }) => b.roomId));
  const [one, two, three] = codes.filter((c: { roomId: string }) => inHouse.has(c.roomId)) as { code: string }[];
  if (one) await hotel.own('POST', `/guest/${one.code}/requests`, { ...key(), kind: 'towels' });
  if (two) await hotel.own('POST', `/guest/${two.code}/requests`, { ...key(), kind: 'other', note: 'An extra pillow, please' });
  if (three) {
    const dishes: [string, number][] = [['Lamprais', 1], ['King Coconut', 2]];
    const { totalMinor } = chargesOn(dishes.reduce((t, [dish, qty]) => t + qty * hotel.dishes.find(d => d[0] === dish)![2] * 100, 0), CHARGES.get(hotel)!);
    await hotel.own('POST', `/guest/${three.code}/orders`, { ...key(), items: dishes.map(([dish, qty]) => ({ itemId: hotel.ids[hotel.dishes.findIndex(d => d[0] === dish)], qty })), totalMinor });
  }
}
await urban.manager('POST', '/purchase-orders', { supplierId: urban.suppliers[2]!.id, outletId: urban.outlets[1]!.id, lines: [{ ingredientId: urban.stock['Fresh milk']!.id, qty: 20000, totalMinor: 920000 }] });

const agreement = await admin('POST', '/franchise/agreements', { franchisorTenantId: urban.tenantId, franchiseeTenantId: partner.tenantId, royaltyModel: 'flat', flatRateBp: 600, minimumGuaranteedMinor: 2_500_000, startsOn: plus(-DAYS) });
const lastMonth = plus(-Number(today().slice(8)));
if (lastMonth >= plus(-DAYS)) await urban.own('POST', `/franchise/agreements/${agreement.id}/royalty-statements`, { month: lastMonth.slice(0, 7) });

const problems = await runMonitor(pool);
console.log(problems?.length ? `The monitor found problems: ${JSON.stringify(problems, null, 1)}` : 'The monitor checked everything: no problems.');
console.log(`Sign in with the group name, the email and DEMO_PASSWORD:
  Malli's Kottu Cart    owner@cart.example
  Urban Table           owner@urbantable.example, nimal@ (manager), ishara@ (cashier), ruwan@ (kitchen)
  Lagoon Bay Hotel      owner@lagoonbay.example, nimal@ (manager), sanduni@ (front desk), dinesh@ (waiter), kamala@ (housekeeping), ruwan@ (kitchen)
  Urban Table Negombo   owner@negombo.example, nimal@ (manager)`);
server.close(); await pool.end();
process.exit(problems?.length ? 1 : 0);
