import type { IncomingMessage, ServerResponse } from 'node:http';
import type pg from 'pg';
import { autoPost } from './finance.ts';
import { consumeOrder } from './inventory.ts';
import type { Order, OrderLine, Payment, Store, Ticket } from './store.ts';
import * as F from './foundation.ts';
import type { PgUser } from './foundation.ts';

export interface Deps {
  store: Store;
  // Outlets/companies/brands/users/roles live in Postgres now (foundation.ts) - business
  // modules need the pool for the few places they still validate against an outlet.
  pool: pg.Pool;
  // Only `.id` is ever read off `user` by the business modules - the real identity/
  // permission resolution lives in foundation.ts (real Postgres) now, not in-memory.
  authorize: (req: IncomingMessage, module: string, permission: string) => Promise<{ user: PgUser; tenantId: string } | { status: number; error: string }>;
  send: (res: ServerResponse, status: number, body: unknown) => void;
  readJson: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  str: (v: unknown) => string | undefined;
}

const MODULE = 'pos';
const ORDER_TRANSITIONS: Record<string, string[]> = {
  new: ['preparing', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: ['completed'],
  completed: [],
  cancelled: [],
};
const ORDER_TYPES = new Set(['dine_in', 'takeaway', 'delivery', 'pickup']);
const isMinor = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export function paidMinor(store: Store, orderId: string): number {
  return [...store.payments.values()].filter(p => p.orderId === orderId && p.status === 'captured').reduce((s, p) => s + p.amountMinor, 0);
}

const postSale = (pool: pg.Pool, store: Store, p: Payment, by: string) =>
  autoPost(pool, store, p.tenantId, `Sale payment (${p.method})`, 'payment', `payment:${p.id}`, by, [[p.method === 'cash' ? '1000' : '1010', 'dr', p.amountMinor], ['4000', 'cr', p.amountMinor]]);

export async function restaurantRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
  const { store, pool, authorize, send, readJson, str } = d;
  const route = `${req.method} ${pathname}`;
  const deny = (c: { status: number; error: string }) => { send(res, c.status, { error: c.error }); return true; };
  const orderView = (o: Order) => ({ ...o, paidMinor: paidMinor(store, o.id) });

  // ---------- Menu ----------
  if (route === 'GET /menu/items') {
    const c = await authorize(req, MODULE, 'menu.item.view');
    if ('error' in c) return deny(c);
    send(res, 200, store.scoped(store.menuItems, c.tenantId).map(i => ({ ...i, priceMinor: i.prices.at(-1)!.priceMinor })));
    return true;
  }

  if (route === 'POST /menu/items') {
    const c = await authorize(req, MODULE, 'menu.item.create');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const name = str(b.name);
    if (!name || !isMinor(b.priceMinor)) { send(res, 400, { error: 'invalid_input' }); return true; }
    const item = { id: store.id('item'), tenantId: c.tenantId, name, station: str(b.station) ?? 'kitchen', available: true, prices: [{ priceMinor: b.priceMinor, at: Date.now() }] };
    store.menuItems.set(item.id, item);
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'menu.item.create', entity: 'menu_item', entityId: item.id });
    send(res, 201, item);
    return true;
  }

  const price = pathname.match(/^\/menu\/items\/([\w-]+)\/price$/);
  if (price && req.method === 'POST') {
    const c = await authorize(req, MODULE, 'menu.item.price');
    if ('error' in c) return deny(c);
    const item = store.scopedGet(store.menuItems, c.tenantId, price[1]);
    const b = await readJson(req);
    if (!item) { send(res, 404, { error: 'not_found' }); return true; }
    if (!isMinor(b.priceMinor)) { send(res, 400, { error: 'invalid_price' }); return true; }
    item.prices.push({ priceMinor: b.priceMinor, at: Date.now() }); // history kept; existing orders keep their snapshot
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'menu.item.price', entity: 'menu_item', entityId: item.id });
    send(res, 200, item);
    return true;
  }

  // ---------- Orders ----------
  if (route === 'POST /orders') {
    const c = await authorize(req, MODULE, 'pos.order.create');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const key = str(b.idempotencyKey);
    const type = str(b.type);
    if (!key || !type || !ORDER_TYPES.has(type) || !Array.isArray(b.items) || b.items.length === 0 || b.items.length > 100) {
      send(res, 400, { error: 'invalid_input' }); return true;
    }
    const existing = store.scoped(store.orders, c.tenantId).find(o => o.idempotencyKey === key);
    if (existing) { send(res, 200, orderView(existing)); return true; }

    if (!(await F.getOutlet(pool, c.tenantId, String(b.outletId)))) { send(res, 400, { error: 'invalid_outlet' }); return true; }
    const lines: OrderLine[] = [];
    for (const raw of b.items as { itemId?: unknown; qty?: unknown }[]) {
      const item = store.scopedGet(store.menuItems, c.tenantId, String(raw?.itemId));
      const qty = raw?.qty;
      if (!item || !item.available) { send(res, 400, { error: 'invalid_item' }); return true; }
      if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1 || qty > 99) { send(res, 400, { error: 'invalid_quantity' }); return true; }
      lines.push({ itemId: item.id, name: item.name, unitPriceMinor: item.prices.at(-1)!.priceMinor, qty, station: item.station });
    }
    const number = (store.orderSeq.get(c.tenantId) ?? 0) + 1;
    store.orderSeq.set(c.tenantId, number);
    const order: Order = {
      id: store.id('order'), tenantId: c.tenantId, number, outletId: String(b.outletId), type, idempotencyKey: key, lines,
      totalMinor: lines.reduce((s, l) => s + l.unitPriceMinor * l.qty, 0), status: 'new',
      history: [{ status: 'new', by: c.user.id, at: Date.now() }],
    };
    store.orders.set(order.id, order);
    for (const station of new Set(lines.map(l => l.station))) {
      const t: Ticket = { id: store.id('ticket'), tenantId: c.tenantId, orderId: order.id, station, lines: lines.filter(l => l.station === station), status: 'new' };
      store.tickets.set(t.id, t);
    }
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'order.create', entity: 'order', entityId: order.id });
    send(res, 201, orderView(order));
    return true;
  }

  if (route === 'GET /orders') {
    const c = await authorize(req, MODULE, 'pos.order.view');
    if ('error' in c) return deny(c);
    send(res, 200, store.scoped(store.orders, c.tenantId).map(orderView));
    return true;
  }

  const ord = pathname.match(/^\/orders\/([\w-]+)(?:\/(status|payments))?$/);
  if (ord) {
    const [, id, sub] = ord;
    if (!sub && req.method === 'GET') {
      const c = await authorize(req, MODULE, 'pos.order.view');
      if ('error' in c) return deny(c);
      const o = store.scopedGet(store.orders, c.tenantId, id);
      send(res, o ? 200 : 404, o ? orderView(o) : { error: 'not_found' });
      return true;
    }

    if (sub === 'status' && req.method === 'POST') {
      const c = await authorize(req, MODULE, 'pos.order.status');
      if ('error' in c) return deny(c);
      const o = store.scopedGet(store.orders, c.tenantId, id);
      const next = str((await readJson(req)).status);
      if (!o) { send(res, 404, { error: 'not_found' }); return true; }
      if (!next || !ORDER_TRANSITIONS[o.status]?.includes(next)) { send(res, 409, { error: 'invalid_transition' }); return true; }
      if (next === 'completed' && paidMinor(store, o.id) < o.totalMinor) { send(res, 409, { error: 'order_not_fully_paid' }); return true; }
      o.status = next;
      if (next === 'preparing') await consumeOrder(pool, store, o, c.user.id);
      o.history.push({ status: next, by: c.user.id, at: Date.now() });
      store.log({ tenantId: c.tenantId, userId: c.user.id, action: `order.${next}`, entity: 'order', entityId: o.id });
      send(res, 200, orderView(o));
      return true;
    }

    if (sub === 'payments' && req.method === 'POST') {
      const c = await authorize(req, MODULE, 'pos.payment.create');
      if ('error' in c) return deny(c);
      const o = store.scopedGet(store.orders, c.tenantId, id);
      if (!o) { send(res, 404, { error: 'not_found' }); return true; }
      const b = await readJson(req);
      const key = str(b.idempotencyKey);
      const method = str(b.method);
      if (!key || !method || !isMinor(b.amountMinor) || b.amountMinor === 0) { send(res, 400, { error: 'invalid_input' }); return true; }
      const dup = store.scoped(store.payments, c.tenantId).find(p => p.idempotencyKey === key);
      if (dup) { send(res, 200, dup); return true; }
      if (o.status === 'cancelled') { send(res, 409, { error: 'order_cancelled' }); return true; }
      const committed = [...store.payments.values()].filter(p => p.orderId === o.id).reduce((s, p) => s + p.amountMinor, 0);
      if (committed + b.amountMinor > o.totalMinor) { send(res, 409, { error: 'exceeds_outstanding' }); return true; }
      // Only cash is captured at once; anything else stays pending until a verified confirmation.
      const payment: Payment = { id: store.id('pay'), tenantId: c.tenantId, orderId: o.id, method, amountMinor: b.amountMinor, status: method === 'cash' ? 'captured' : 'pending', idempotencyKey: key };
      store.payments.set(payment.id, payment);
      if (payment.status === 'captured') await postSale(pool, store, payment, c.user.id);
      store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'payment.create', entity: 'payment', entityId: payment.id });
      send(res, 201, payment);
      return true;
    }
  }

  const verify = pathname.match(/^\/payments\/([\w-]+)\/verify$/);
  if (verify && req.method === 'POST') {
    const c = await authorize(req, MODULE, 'pos.payment.verify');
    if ('error' in c) return deny(c);
    const p = store.scopedGet(store.payments, c.tenantId, verify[1]);
    if (!p) { send(res, 404, { error: 'not_found' }); return true; }
    const wasPending = p.status === 'pending';
    p.status = 'captured'; // stand-in for a verified gateway callback (Gap G3)
    if (wasPending) await postSale(pool, store, p, c.user.id);
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'payment.verify', entity: 'payment', entityId: p.id });
    send(res, 200, p);
    return true;
  }

  // ---------- Kitchen display ----------
  if (route === 'GET /kds/tickets') {
    const c = await authorize(req, MODULE, 'kds.ticket.view');
    if ('error' in c) return deny(c);
    const station = new URL(req.url ?? '/', 'http://x').searchParams.get('station');
    send(res, 200, store.scoped(store.tickets, c.tenantId).filter(t => t.status !== 'ready' && (!station || t.station === station)));
    return true;
  }

  const tk = pathname.match(/^\/kds\/tickets\/([\w-]+)\/status$/);
  if (tk && req.method === 'POST') {
    const c = await authorize(req, MODULE, 'kds.ticket.update');
    if ('error' in c) return deny(c);
    const t = store.scopedGet(store.tickets, c.tenantId, tk[1]);
    const next = str((await readJson(req)).status);
    if (!t) { send(res, 404, { error: 'not_found' }); return true; }
    const ok = (t.status === 'new' && next === 'preparing') || (t.status === 'preparing' && next === 'ready');
    if (!ok) { send(res, 409, { error: 'invalid_transition' }); return true; }
    const order = store.orders.get(t.orderId)!;
    if (order.status === 'cancelled') { send(res, 409, { error: 'order_cancelled' }); return true; }
    t.status = next!;
    const siblings = store.scoped(store.tickets, c.tenantId).filter(x => x.orderId === order.id);
    const advance = (to: string) => { order.status = to; order.history.push({ status: to, by: c.user.id, at: Date.now() }); };
    if (order.status === 'new' && next === 'preparing') { advance('preparing'); await consumeOrder(pool, store, order, c.user.id); }
    if (order.status === 'preparing' && siblings.every(x => x.status === 'ready')) advance('ready');
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: `ticket.${next}`, entity: 'ticket', entityId: t.id });
    send(res, 200, { ticket: t, orderStatus: order.status });
    return true;
  }

  return false;
}
