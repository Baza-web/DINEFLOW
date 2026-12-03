import type { IncomingMessage, ServerResponse } from 'node:http';
import type pg from 'pg';
import { autoPost } from './finance.ts';
import { consumeOrder } from './inventory.ts';
import type { Store } from './store.ts';
import * as F from './foundation.ts';
import type { PgUser } from './foundation.ts';
import * as RPG from './restaurant-pg.ts';

export interface Deps {
  // Every business module (menu/orders/KDS/payments, inventory, procurement, finance) is now
  // Postgres-backed via `pool` - `store` is dead weight nothing reads or writes anymore, kept
  // only because removing it touches app.ts/server.ts/this interface itself, a separate
  // cleanup (see docs/ARCHITECTURE.md's finance-migration section and the DEV_REGISTER.md
  // follow-up row) rather than part of any one module's own migration.
  store: Store;
  pool: pg.Pool;
  // Only `.id` is ever read off `user` by the business modules - the real identity/
  // permission resolution lives in foundation.ts (real Postgres) now, not in-memory.
  authorize: (req: IncomingMessage, module: string, permission: string) => Promise<{ user: PgUser; tenantId: string } | { status: number; error: string }>;
  // Platform-admin auth, distinct from `authorize` - no tenant, just a platform permission.
  // Only franchise.ts uses this today (franchise-agreement creation, same precedent as
  // /platform/tenants in app.ts), but it is shared on Deps rather than threaded through a
  // one-off parameter, consistent with how `authorize` itself is shared across every module.
  authorizePlatform: (req: IncomingMessage, permission: string) => Promise<PgUser | { status: number; error: string }>;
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

const postSale = (pool: pg.Pool, p: RPG.PaymentRow, by: string) =>
  autoPost(pool, p.tenantId, `Sale payment (${p.method})`, 'payment', `payment:${p.id}`, by, [[p.method === 'cash' ? '1000' : '1010', 'dr', p.amountMinor], ['4000', 'cr', p.amountMinor]]);

export async function restaurantRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
  const { pool, authorize, send, readJson, str } = d;
  const route = `${req.method} ${pathname}`;
  const deny = (c: { status: number; error: string }) => { send(res, c.status, { error: c.error }); return true; };

  // ---------- Menu ----------
  if (route === 'GET /menu/items') {
    const c = await authorize(req, MODULE, 'menu.item.view');
    if ('error' in c) return deny(c);
    send(res, 200, await RPG.listMenuItems(pool, c.tenantId));
    return true;
  }

  if (route === 'POST /menu/items') {
    const c = await authorize(req, MODULE, 'menu.item.create');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const name = str(b.name);
    if (!name || !isMinor(b.priceMinor)) { send(res, 400, { error: 'invalid_input' }); return true; }
    const item = await RPG.createMenuItem(pool, c, { name, station: str(b.station) ?? 'kitchen', priceMinor: b.priceMinor });
    send(res, 201, item);
    return true;
  }

  const price = pathname.match(/^\/menu\/items\/([\w-]+)\/price$/);
  if (price && req.method === 'POST') {
    const c = await authorize(req, MODULE, 'menu.item.price');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    if (!isMinor(b.priceMinor)) { send(res, 400, { error: 'invalid_price' }); return true; }
    const item = await RPG.setMenuItemPrice(pool, c, price[1], b.priceMinor);
    if (!item) { send(res, 404, { error: 'not_found' }); return true; }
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
    const existing = await RPG.findOrderByIdempotencyKey(pool, c.tenantId, key);
    if (existing) { send(res, 200, existing); return true; }

    const items: { itemId: string; qty: number }[] = [];
    for (const raw of b.items as { itemId?: unknown; qty?: unknown }[]) {
      const qty = raw?.qty;
      if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1 || qty > 99) { send(res, 400, { error: 'invalid_quantity' }); return true; }
      items.push({ itemId: String(raw?.itemId), qty });
    }
    const order = await RPG.createOrder(pool, c, { idempotencyKey: key, outletId: String(b.outletId), type, items });
    if ('error' in order) { send(res, 400, { error: order.error === 'invalid_outlet' ? 'invalid_outlet' : 'invalid_item' }); return true; }
    send(res, 201, order);
    return true;
  }

  if (route === 'GET /orders') {
    const c = await authorize(req, MODULE, 'pos.order.view');
    if ('error' in c) return deny(c);
    send(res, 200, await RPG.listOrders(pool, c.tenantId));
    return true;
  }

  const ord = pathname.match(/^\/orders\/([\w-]+)(?:\/(status|payments))?$/);
  if (ord) {
    const [, id, sub] = ord;
    if (!sub && req.method === 'GET') {
      const c = await authorize(req, MODULE, 'pos.order.view');
      if ('error' in c) return deny(c);
      const o = await RPG.getOrder(pool, c.tenantId, id);
      send(res, o ? 200 : 404, o ?? { error: 'not_found' });
      return true;
    }

    if (sub === 'status' && req.method === 'POST') {
      const c = await authorize(req, MODULE, 'pos.order.status');
      if ('error' in c) return deny(c);
      const o = await RPG.getOrder(pool, c.tenantId, id);
      const next = str((await readJson(req)).status);
      if (!o) { send(res, 404, { error: 'not_found' }); return true; }
      if (!next || !ORDER_TRANSITIONS[o.status]?.includes(next)) { send(res, 409, { error: 'invalid_transition' }); return true; }
      if (next === 'completed' && o.paidMinor < o.totalMinor) { send(res, 409, { error: 'order_not_fully_paid' }); return true; }
      await RPG.appendOrderStatus(pool, c.tenantId, o.id, next, c.user.id);
      if (next === 'preparing') await consumeOrder(pool, c.tenantId, o.id, c.user.id);
      await F.logEvent(pool, c.tenantId, { userId: c.user.id, action: `order.${next}`, entity: 'order', entityId: o.id });
      send(res, 200, await RPG.getOrder(pool, c.tenantId, o.id));
      return true;
    }

    if (sub === 'payments' && req.method === 'POST') {
      const c = await authorize(req, MODULE, 'pos.payment.create');
      if ('error' in c) return deny(c);
      const o = await RPG.getOrder(pool, c.tenantId, id);
      if (!o) { send(res, 404, { error: 'not_found' }); return true; }
      const b = await readJson(req);
      const key = str(b.idempotencyKey);
      const method = str(b.method);
      if (!key || !method || !isMinor(b.amountMinor) || b.amountMinor === 0) { send(res, 400, { error: 'invalid_input' }); return true; }
      const dup = await RPG.findPaymentByIdempotencyKey(pool, c.tenantId, key);
      if (dup) { send(res, 200, dup); return true; }
      if (o.status === 'cancelled') { send(res, 409, { error: 'order_cancelled' }); return true; }
      const committed = await RPG.committedMinorFor(pool, c.tenantId, o.id);
      if (committed + b.amountMinor > o.totalMinor) { send(res, 409, { error: 'exceeds_outstanding' }); return true; }
      // Only cash is captured at once; anything else stays pending until a verified confirmation.
      const payment = await RPG.createPayment(pool, c, { orderId: o.id, method, amountMinor: b.amountMinor, idempotencyKey: key, status: method === 'cash' ? 'captured' : 'pending' });
      if (payment.status === 'captured') await postSale(pool, payment, c.user.id);
      send(res, 201, payment);
      return true;
    }
  }

  const verify = pathname.match(/^\/payments\/([\w-]+)\/verify$/);
  if (verify && req.method === 'POST') {
    const c = await authorize(req, MODULE, 'pos.payment.verify');
    if ('error' in c) return deny(c);
    const existing = await RPG.getPayment(pool, c.tenantId, verify[1]);
    if (!existing) { send(res, 404, { error: 'not_found' }); return true; }
    const wasPending = existing.status === 'pending';
    const p = (await RPG.verifyPayment(pool, c, verify[1]))!; // stand-in for a verified gateway callback (Gap G3)
    if (wasPending) await postSale(pool, p, c.user.id);
    send(res, 200, p);
    return true;
  }

  // ---------- Kitchen display ----------
  if (route === 'GET /kds/tickets') {
    const c = await authorize(req, MODULE, 'kds.ticket.view');
    if ('error' in c) return deny(c);
    const station = new URL(req.url ?? '/', 'http://x').searchParams.get('station');
    send(res, 200, await RPG.listTickets(pool, c.tenantId, station));
    return true;
  }

  const tk = pathname.match(/^\/kds\/tickets\/([\w-]+)\/status$/);
  if (tk && req.method === 'POST') {
    const c = await authorize(req, MODULE, 'kds.ticket.update');
    if ('error' in c) return deny(c);
    const t = await RPG.getTicket(pool, c.tenantId, tk[1]);
    const next = str((await readJson(req)).status);
    if (!t) { send(res, 404, { error: 'not_found' }); return true; }
    const ok = (t.status === 'new' && next === 'preparing') || (t.status === 'preparing' && next === 'ready');
    if (!ok) { send(res, 409, { error: 'invalid_transition' }); return true; }
    if (t.orderStatus === 'cancelled') { send(res, 409, { error: 'order_cancelled' }); return true; }

    await RPG.updateTicketStatus(pool, c.tenantId, t.id, next!);
    const siblings = await RPG.ticketsForOrder(pool, c.tenantId, t.orderId);
    let orderStatus = t.orderStatus;
    const advance = async (to: string) => { orderStatus = to; await RPG.appendOrderStatus(pool, c.tenantId, t.orderId, to, c.user.id); };
    if (orderStatus === 'new' && next === 'preparing') { await advance('preparing'); await consumeOrder(pool, c.tenantId, t.orderId, c.user.id); }
    if (orderStatus === 'preparing' && siblings.every(x => x.status === 'ready')) await advance('ready');
    await F.logEvent(pool, c.tenantId, { userId: c.user.id, action: `ticket.${next}`, entity: 'ticket', entityId: t.id });

    const { orderStatus: _drop, ...ticketView } = { ...t, status: next! };
    send(res, 200, { ticket: ticketView, orderStatus });
    return true;
  }

  return false;
}
