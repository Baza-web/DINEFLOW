import type { IncomingMessage, ServerResponse } from 'node:http';
import type pg from 'pg';
import { autoPost } from './finance.ts';
import { consumeOrder } from './inventory.ts';
import { addToRoomBill } from './hotel-pg.ts';
import * as F from './foundation.ts';
import type { PgUser } from './foundation.ts';
import { readLine, readParts } from './menu.ts';
import { SALE_DAYS, type LineInput } from './menu-pg.ts';
import * as RPG from './restaurant-pg.ts';
import { withTenant, type Db } from './db.ts';
import { isMinor, isPosInt } from './validate.ts';

export interface Deps {
  pool: pg.Pool;
  // Only `.id` is ever read off `user` by the business modules - the real identity/
  // permission resolution lives in foundation.ts (real Postgres) now, not in-memory.
  authorize: (req: IncomingMessage, module: string, permission: string) => Promise<{ user: PgUser; tenantId: string } | { status: number; error: string }>;
  // Anyone signed in to a business, whatever their role.
  signedIn: (req: IncomingMessage) => Promise<{ user: PgUser; tenantId: string; permissions: Set<string> } | undefined>;
  // Platform-admin auth, distinct from `authorize` - no tenant, just a platform permission.
  // Only franchise.ts uses this today (franchise-agreement creation, same precedent as
  // /platform/tenants in app.ts), but it is shared on Deps rather than threaded through a
  // one-off parameter, consistent with how `authorize` itself is shared across every module.
  authorizePlatform: (req: IncomingMessage, permission: string) => Promise<PgUser | { status: number; error: string }>;
  send: (res: ServerResponse, status: number, body: unknown) => void;
  readJson: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  str: (v: unknown) => string | undefined;
  // Counts a request, and says whether there were more than `max` with this key in a minute.
  tooMany: (key: string, max: number) => boolean;
}

interface Failure { failStatus: number; error: string }
const fail = (failStatus: number, error: string): Failure => ({ failStatus, error });

const MODULE = 'pos';
const ORDER_TRANSITIONS: Record<string, string[]> = {
  // Straight to completed: a stall that hands the food over as it takes the money.
  new: ['preparing', 'completed', 'cancelled'],
  preparing: ['ready', 'completed', 'cancelled'],
  ready: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};
const ORDER_TYPES = new Set(['dine_in', 'takeaway', 'delivery', 'pickup']);

// Reasons to move cash in or out of a drawer, and the account the other side belongs to. The safe is
// part of cash on hand, so moving money to or from it changes nothing in the books.
const CASH_ACCOUNTS: Record<string, string | null> = { bank: '1020', expense: '6900', to_safe: null, from_safe: null };

// Where the money for a payment sits: the drawer, the card company, or the guest's room bill.
const heldIn = (method: string, bookingId?: string | null) => (bookingId ? '1150' : method === 'cash' ? '1000' : '1010');
const tooOld = (at: Date) => Date.now() - at.getTime() > SALE_DAYS * 864e5;

const parts = (side: 'dr' | 'cr', sales: string, amountMinor: number, s: RPG.Share): [string, 'dr' | 'cr', number][] =>
  [[sales, side, amountMinor - s.taxMinor - s.serviceMinor], ['4050', side, s.serviceMinor], ['2400', side, s.taxMinor]];
const postSale = (pool: Db, p: RPG.PaymentRow, share: RPG.Share, by: string, bookingId?: string, day?: string) =>
  autoPost(pool, p.tenantId, `Sale payment (${p.method})`, 'payment', `payment:${p.id}`, by, [[heldIn(p.method, bookingId), 'dr', p.amountMinor], ...parts('cr', '4000', p.amountMinor, share)], day);

export async function restaurantRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
  const { pool, authorize, send, readJson, str } = d;
  const route = `${req.method} ${pathname}`;
  const deny = (c: { status: number; error: string }) => { send(res, c.status, { error: c.error }); return true; };
  const reply = (r: ServerResponse, status: number, body: object | Failure) => {
    if ('error' in body && 'failStatus' in body) send(r, body.failStatus, { error: body.error });
    else send(r, status, body);
    return true;
  };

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
    const category = str(b.category);
    const parts = b.parts === undefined ? undefined : readParts(b.parts, str);
    if ((category && category.length > 40) || (b.parts !== undefined && !parts)) { send(res, 400, { error: 'invalid_input' }); return true; }
    const item = await RPG.createMenuItem(pool, c, { name, category, station: str(b.station) ?? 'kitchen', priceMinor: b.priceMinor, parts });
    send(res, 'error' in item ? 400 : 201, item);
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

  const edit = pathname.match(/^\/menu\/items\/([\w-]+)$/);
  if (edit && req.method === 'POST') {
    const c = await authorize(req, MODULE, 'menu.item.update');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const [name, category, station] = [str(b.name), str(b.category), str(b.station)];
    const parts = b.parts === undefined ? undefined : readParts(b.parts, str);
    if ((category && category.length > 40) || (b.available !== undefined && typeof b.available !== 'boolean') || (b.parts !== undefined && !parts) || (!name && !category && !station && !parts && b.available === undefined)) {
      send(res, 400, { error: 'invalid_input' }); return true;
    }
    const mayPrice = !('error' in await authorize(req, MODULE, 'menu.item.price'));
    const r = await RPG.updateMenuItem(pool, c, edit[1], { name, category, station, available: b.available as boolean | undefined, parts }, mayPrice);
    if ('error' in r) send(res, r.error === 'menu_price_needs_permission' ? 403 : 400, r);
    else send(res, r.ok ? 200 : 404, r.ok ? r : { error: 'not_found' });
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
    // Sold while the till had no internet, at a time the till gives by the server's clock.
    let offline: { menuId: string; at: Date; ref: string } | undefined;
    if (b.offline !== undefined) {
      const { menuId, at, ref } = (b.offline ?? {}) as Record<string, unknown>;
      if (typeof menuId !== 'string' || !isMinor(at) || typeof ref !== 'string' || !/^[A-Z0-9-]{1,12}$/.test(ref)) { send(res, 400, { error: 'invalid_input' }); return true; }
      offline = { menuId, at: new Date(Math.min(at, Date.now())), ref };
    }
    // The order can have arrived while the reply was lost, so the till believes it was made offline.
    const existing = await RPG.findOrderByIdempotencyKey(pool, c.tenantId, key, offline);
    if (existing) { send(res, 200, existing); return true; }
    if (offline && tooOld(offline.at)) { send(res, 400, { error: 'sale_too_old' }); return true; }

    const items: LineInput[] = [];
    for (const raw of b.items as Record<string, unknown>[]) {
      const qty = raw?.qty;
      if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1 || qty > 99) { send(res, 400, { error: 'invalid_quantity' }); return true; }
      const line = readLine(raw, str);
      if (!line) { send(res, 400, { error: 'invalid_input' }); return true; }
      items.push({ ...line, qty });
    }
    const tableLabel = str(b.tableLabel), note = str(b.note);
    if ((tableLabel && tableLabel.length > 20) || (note && note.length > 200)) { send(res, 400, { error: 'invalid_input' }); return true; }
    let discount: { amountMinor: number; reason: string } | undefined;
    if (b.discountMinor !== undefined && b.discountMinor !== 0) {
      const allowed = await authorize(req, MODULE, 'pos.order.discount');
      if ('error' in allowed) return deny(allowed);
      const reason = str(b.discountReason);
      if (!isPosInt(b.discountMinor) || !reason) { send(res, 400, { error: 'discount_needs_amount_and_reason' }); return true; }
      discount = { amountMinor: b.discountMinor, reason };
    }
    try {
      const order = await RPG.createOrder(pool, c, { idempotencyKey: key, outletId: String(b.outletId), type, items, tableLabel, note, reservationId: str(b.reservationId), discount, offline, totalMinor: isMinor(b.totalMinor) ? b.totalMinor : undefined });
      if ('error' in order) { send(res, order.error === 'total_changed' ? 409 : 400, { error: order.error }); return true; }
      send(res, 201, order);
    } catch (e) {
      // The same request arriving twice at once: the loser returns the order the winner created.
      const winner = (e as { code?: string }).code === '23505' ? await RPG.findOrderByIdempotencyKey(pool, c.tenantId, key) : undefined;
      if (!winner) throw e;
      send(res, 200, winner);
    }
    return true;
  }

  if (route === 'GET /orders') {
    const c = await authorize(req, MODULE, 'pos.order.view');
    if ('error' in c) return deny(c);
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    const limit = Number(q.get('limit') ?? 200);
    const number = q.get('number');
    if (!Number.isInteger(limit) || limit < 1 || limit > 500 || (number !== null && !/^\d{1,15}$/.test(number))) { send(res, 400, { error: 'invalid_input' }); return true; }
    send(res, 200, await RPG.listOrders(pool, c.tenantId, { open: q.get('open') === 'true', limit, number: number === null ? undefined : Number(number) }));
    return true;
  }

  const ord = pathname.match(/^\/orders\/([\w-]+)(?:\/(status|payments|discount|service|refunds))?$/);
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
      const b = await readJson(req), next = str(b.status), reason = str(b.reason)?.slice(0, 200);
      const mayVoid = next === 'cancelled' && !('error' in await authorize(req, MODULE, 'pos.order.void'));
      const r = await withTenant(pool, c.tenantId, async (tx): Promise<RPG.OrderRow | Failure> => {
        const o = await RPG.lockOrder(tx, c.tenantId, id);
        if (!o) return fail(404, 'not_found');
        if (!next || !ORDER_TRANSITIONS[o.status]?.includes(next)) return fail(409, 'invalid_transition');
        if (next === 'completed' && o.paidMinor < o.totalMinor) return fail(409, 'order_not_fully_paid');
        if (next === 'cancelled') {
          if (o.paidMinor > 0) return fail(409, 'refund_before_cancelling');
          // Food that was made and never paid for is how cash goes missing.
          if (o.status !== 'new' && !mayVoid) return fail(403, 'cancel_needs_permission');
          if (o.status !== 'new' && !reason) return fail(400, 'cancel_needs_reason');
          await RPG.voidPendingPayments(tx, c.tenantId, o.id);
          // The food was made and cannot go back on the shelf: it is waste, not cost of a sale.
          const cost = o.costMinor ?? 0;
          await autoPost(tx, c.tenantId, `Food wasted on cancelled order #${o.number}`, 'order_waste', `order_waste:${o.id}`, c.user.id, [['5100', 'dr', cost], ['5000', 'cr', cost]]);
        }
        await RPG.appendOrderStatus(tx, c.tenantId, o.id, next, c.user.id, next === 'cancelled' ? reason : undefined);
        if (next !== 'cancelled') await RPG.advanceTickets(tx, c.tenantId, o.id, next === 'preparing' ? next : 'ready');
        if (next === 'preparing' || next === 'completed') await consumeOrder(tx, c.tenantId, o.id, c.user.id);
        await F.logEvent(tx, c.tenantId, { userId: c.user.id, action: `order.${next}`, entity: 'order', entityId: o.id });
        return (await RPG.getOrder(tx, c.tenantId, o.id))!;
      });
      return reply(res, 200, r);
    }

    if (sub === 'discount' && req.method === 'POST') {
      const c = await authorize(req, MODULE, 'pos.order.discount');
      if ('error' in c) return deny(c);
      const b = await readJson(req);
      const { amountMinor } = b;
      const reason = str(b.reason);
      if (!isMinor(amountMinor) || (amountMinor > 0 && !reason)) { send(res, 400, { error: 'discount_needs_amount_and_reason' }); return true; }
      const r = await withTenant(pool, c.tenantId, async (tx): Promise<RPG.OrderRow | Failure> => {
        const o = await RPG.lockOrder(tx, c.tenantId, id);
        if (!o) return fail(404, 'not_found');
        if (o.status === 'completed' || o.status === 'cancelled') return fail(409, 'order_closed');
        if (amountMinor > o.subtotalMinor) return fail(409, 'discount_exceeds_total');
        const now = RPG.discounted(o, amountMinor);
        if (now.totalMinor < o.paidMinor + o.pendingMinor) return fail(409, 'already_paid_more_than_that');
        await RPG.reprice(tx, c, o.id, now, amountMinor > 0 ? reason! : null, 'order.discount');
        return (await RPG.getOrder(tx, c.tenantId, o.id))!;
      });
      return reply(res, 200, r);
    }

    // A guest may refuse the service charge.
    if (sub === 'service' && req.method === 'POST') {
      const c = await authorize(req, MODULE, 'pos.order.discount');
      if ('error' in c) return deny(c);
      const r = await withTenant(pool, c.tenantId, async (tx): Promise<RPG.OrderRow | Failure> => {
        const o = await RPG.lockOrder(tx, c.tenantId, id);
        if (!o) return fail(404, 'not_found');
        if (o.serviceBp === 0) return o;
        if (o.status === 'completed' || o.status === 'cancelled') return fail(409, 'order_closed');
        const now = RPG.withoutService(o);
        if (now.totalMinor < o.paidMinor + o.pendingMinor) return fail(409, 'already_paid_more_than_that');
        await RPG.reprice(tx, c, o.id, now, o.discountReason, 'order.no_service');
        return (await RPG.getOrder(tx, c.tenantId, o.id))!;
      });
      return reply(res, 200, r);
    }

    if (sub === 'payments' && req.method === 'POST') {
      const c = await authorize(req, MODULE, 'pos.payment.create');
      if ('error' in c) return deny(c);
      const b = await readJson(req);
      const key = str(b.idempotencyKey);
      const method = str(b.method);
      const { amountMinor } = b;
      const bookingId = str(b.bookingId);
      if (!key || !method || !isPosInt(amountMinor) || (method === 'room') !== (bookingId !== undefined) || (b.takenAt !== undefined && (!isMinor(b.takenAt) || bookingId))) { send(res, 400, { error: 'invalid_input' }); return true; }
      const mayCorrect = b.takenAt === undefined || !('error' in await authorize(req, MODULE, 'pos.payment.refund'));
      const r = await withTenant(pool, c.tenantId, async (tx): Promise<{ payment: RPG.PaymentRow; created: boolean } | Failure> => {
        const o = await RPG.lockOrder(tx, c.tenantId, id);
        if (!o) return fail(404, 'not_found');
        const dup = await RPG.findPaymentByIdempotencyKey(tx, c.tenantId, key);
        if (dup) return dup.orderId === o.id ? { payment: dup, created: false } : fail(409, 'conflict');
        if (o.status === 'cancelled') return fail(409, 'order_cancelled');
        if (o.paidMinor + o.pendingMinor + amountMinor > o.totalMinor) return fail(409, 'exceeds_outstanding');
        if (bookingId) {
          const signed = await addToRoomBill(tx, c, bookingId, { id: o.id, number: o.number }, amountMinor);
          if (signed) return fail(409, signed.error);
        }
        // Cash is captured at once and so is a bill signed to a room; anything else stays pending
        // until a verified confirmation.
        // Only an order from a till without internet can bring money from an earlier time.
        const at = o.tillRef && isMinor(b.takenAt) ? new Date(Math.max(o.createdAt, Math.min(b.takenAt, Date.now()))) : undefined;
        const takenAt = at && !tooOld(at) ? at : undefined;
        const held = method === 'cash' || bookingId, share = held ? RPG.shareOf(o, amountMinor) : { taxMinor: 0, serviceMinor: 0 };
        if (method === 'cash' && takenAt && !mayCorrect && await RPG.closedByOthers(tx, c.user.id, o.outletId, takenAt)) return fail(409, 'drawer_counted_by_someone_else');
        const { late, ...payment } = await RPG.createPayment(tx, c, { orderId: o.id, outletId: o.outletId, method, amountMinor, idempotencyKey: key, bookingId, status: held ? 'captured' : 'pending', takenAt, share });
        if (payment.status === 'captured') await postSale(tx, payment, share, c.user.id, bookingId, late?.day);
        // This same cash is in the books already: closing the drawer posted it as more than expected, or
        // it was part of what the books began with.
        if (late?.countedAs) await autoPost(tx, c.tenantId, 'Late cash sale, already counted in the drawer', 'cash_shift', `late:${payment.id}`, c.user.id, [[late.countedAs, 'dr', amountMinor], ['1000', 'cr', amountMinor]], late.day);
        return { payment, created: true };
      });
      if ('error' in r) return reply(res, 200, r);
      return reply(res, r.created ? 201 : 200, r.payment);
    }

    if (sub === 'refunds' && req.method === 'POST') {
      const c = await authorize(req, MODULE, 'pos.payment.refund');
      if ('error' in c) return deny(c);
      const b = await readJson(req);
      const key = str(b.idempotencyKey), reason = str(b.reason), paymentId = str(b.paymentId);
      const { amountMinor } = b;
      if (!key || !reason || !paymentId || !isPosInt(amountMinor)) { send(res, 400, { error: 'invalid_input' }); return true; }
      // Takes the refund off the bill as well, so that the customer does not owe it again.
      if (b.offBill === true) { const may = await authorize(req, MODULE, 'pos.order.discount'); if ('error' in may) return deny(may); }
      const r = await withTenant(pool, c.tenantId, async (tx): Promise<RPG.OrderRow | Failure> => {
        let o = await RPG.lockOrder(tx, c.tenantId, id);
        const payment = o?.payments.find(p => p.id === paymentId);
        if (!o || !payment) return fail(404, 'not_found');
        const usedFor = await RPG.refundPaymentId(tx, c.tenantId, key);
        if (usedFor) return usedFor === paymentId ? o : fail(409, 'conflict');
        if (payment.status !== 'captured') return fail(409, 'payment_not_captured');
        if (amountMinor > payment.amountMinor - payment.refundedMinor) return fail(409, 'exceeds_refundable');
        if (payment.bookingId) {
          const taken = await addToRoomBill(tx, c, payment.bookingId, { id: o.id, number: o.number }, -amountMinor);
          if (taken) return fail(409, taken.error);
        }
        if (b.offBill === true) {
          if (o.status === 'completed' || o.status === 'cancelled') return fail(409, 'order_closed');
          await RPG.reprice(tx, c, o.id, RPG.broughtTo(o, o.totalMinor - amountMinor), reason, 'order.discount');
          o = (await RPG.getOrder(tx, c.tenantId, o.id))!;
        }
        const share = RPG.shareOf(o, -amountMinor);
        const refundId = await RPG.createRefund(tx, c, { orderId: o.id, outletId: o.outletId, paymentId, amountMinor, reason, idempotencyKey: key, share });
        await autoPost(tx, c.tenantId, `Refund on order #${o.number}: ${reason}`, 'refund', `refund:${refundId}`, c.user.id, [...parts('dr', '4100', amountMinor, share), [heldIn(payment.method, payment.bookingId), 'cr', amountMinor]]);
        return (await RPG.getOrder(tx, c.tenantId, o.id))!;
      });
      return reply(res, 201, r);
    }
  }

  // `verify` confirms a card or online payment; `void` drops one that was declined or abandoned, so
  // the customer can pay another way.
  const verify = pathname.match(/^\/payments\/([\w-]+)\/(verify|void)$/);
  if (verify && req.method === 'POST') {
    const c = await authorize(req, MODULE, 'pos.payment.verify');
    if ('error' in c) return deny(c);
    const r = await withTenant(pool, c.tenantId, async (tx): Promise<RPG.PaymentRow | Failure> => {
      const before = await RPG.getPayment(tx, c.tenantId, verify[1]);
      if (!before) return fail(404, 'not_found');
      const o = (await RPG.lockOrder(tx, c.tenantId, before.orderId))!;
      if (verify[2] === 'void') {
        await RPG.voidPayment(tx, c, before.id);
        const p = (await RPG.getPayment(tx, c.tenantId, before.id))!;
        return p.status === 'captured' ? fail(409, 'payment_already_captured') : p;
      }
      if (o.status === 'cancelled') return fail(409, 'payment_voided');
      const share = RPG.shareOf(o, before.amountMinor);
      const captured = await RPG.capturePayment(tx, c, before.id, share); // stand-in for a verified gateway callback (Gap G3)
      const payment = (await RPG.getPayment(tx, c.tenantId, before.id))!;
      if (payment.status === 'voided') return fail(409, 'payment_voided');
      if (captured) await postSale(tx, payment, share, c.user.id);
      return payment;
    });
    return reply(res, 200, r);
  }

  // ---------- Cashier shifts ----------
  if (route === 'GET /shifts') {
    const c = await authorize(req, MODULE, 'pos.shift.view');
    if ('error' in c) return deny(c);
    send(res, 200, await RPG.listShifts(pool, c.tenantId));
    return true;
  }

  if (route === 'POST /shifts') {
    const c = await authorize(req, MODULE, 'pos.shift.manage');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    if (!isMinor(b.openingFloatMinor)) { send(res, 400, { error: 'invalid_input' }); return true; }
    const outlet = await F.getOutlet(pool, c.tenantId, String(b.outletId));
    if (!outlet) { send(res, 400, { error: 'invalid_outlet' }); return true; }
    const r = await RPG.openShift(pool, c, outlet.id, b.openingFloatMinor, str(b.note)?.slice(0, 200) ?? null);
    send(res, 'error' in r ? 409 : 201, r);
    return true;
  }

  const moving = pathname.match(/^\/shifts\/([\w-]+)\/cash$/);
  if (moving && req.method === 'POST') {
    const c = await authorize(req, MODULE, 'pos.shift.manage');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const key = str(b.idempotencyKey), kind = str(b.kind), reason = str(b.reason);
    const { amountMinor } = b;
    if (!key || !kind || !Object.hasOwn(CASH_ACCOUNTS, kind) || !reason || reason.length > 200 || !isPosInt(amountMinor)) { send(res, 400, { error: 'invalid_input' }); return true; }
    const r = await withTenant(pool, c.tenantId, async (tx): Promise<RPG.ShiftRow | Failure> => {
      const moved = await RPG.moveCash(tx, c, { shiftId: moving[1], kind: kind as RPG.CashKind, amountMinor, reason, idempotencyKey: key });
      if ('error' in moved) return fail(moved.error === 'not_found' ? 404 : 409, moved.error);
      const account = CASH_ACCOUNTS[kind];
      if (account && moved.movementId) await autoPost(tx, c.tenantId, `${kind === 'bank' ? 'Cash banked' : 'Petty cash'}: ${reason}`, 'cash_movement', `cash:${moved.movementId}`, c.user.id, [[account, 'dr', amountMinor], ['1000', 'cr', amountMinor]]);
      return moved.shift;
    });
    return reply(res, 201, r);
  }

  const closing = pathname.match(/^\/shifts\/([\w-]+)\/close$/);
  if (closing && req.method === 'POST') {
    const c = await authorize(req, MODULE, 'pos.shift.manage');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const { countedMinor } = b;
    const note = str(b.note) ?? null;
    const bankedMinor = b.bankedMinor ?? 0;
    if (!isMinor(countedMinor) || !isMinor(bankedMinor) || bankedMinor > countedMinor) { send(res, 400, { error: 'invalid_input' }); return true; }
    const r = await withTenant(pool, c.tenantId, async (tx): Promise<RPG.ShiftRow | Failure> => {
      const shift = await RPG.closeShift(tx, c, closing[1], countedMinor, bankedMinor, note);
      if ('error' in shift) return fail(shift.error === 'not_found' ? 404 : 409, shift.error);
      const variance = shift.varianceMinor!;
      const [dr, cr] = variance < 0 ? ['5200', '1000'] : ['1000', '5200'];
      await autoPost(tx, c.tenantId, 'Cash drawer over/short', 'cash_shift', `shift:${shift.id}`, c.user.id, [[dr, 'dr', Math.abs(variance)], [cr, 'cr', Math.abs(variance)]]);
      await autoPost(tx, c.tenantId, 'Cash banked at close', 'cash_banked', `banked:${shift.id}`, c.user.id, [['1020', 'dr', bankedMinor], ['1000', 'cr', bankedMinor]]);
      return shift;
    });
    return reply(res, 200, r);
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
    const next = str((await readJson(req)).status);
    const r = await withTenant(pool, c.tenantId, async (tx): Promise<{ ticket: RPG.TicketRow; orderStatus: string } | Failure> => {
      const found = await RPG.getTicket(tx, c.tenantId, tk[1]);
      if (!found) return fail(404, 'not_found');
      const order = (await RPG.lockOrder(tx, c.tenantId, found.orderId))!;
      const t = (await RPG.getTicket(tx, c.tenantId, tk[1]))!; // re-read now that the order is ours
      if (!((t.status === 'new' && next === 'preparing') || (t.status === 'preparing' && next === 'ready'))) return fail(409, 'invalid_transition');
      if (order.status === 'cancelled') return fail(409, 'order_cancelled');

      await RPG.updateTicketStatus(tx, c.tenantId, t.id, next);
      let orderStatus = order.status;
      const advance = async (to: string) => { orderStatus = to; await RPG.appendOrderStatus(tx, c.tenantId, t.orderId, to, c.user.id); };
      if (orderStatus === 'new' && next === 'preparing') { await advance('preparing'); await consumeOrder(tx, c.tenantId, t.orderId, c.user.id); }
      if (orderStatus === 'preparing' && await RPG.allTicketsReady(tx, c.tenantId, t.orderId)) await advance('ready');
      await F.logEvent(tx, c.tenantId, { userId: c.user.id, action: `ticket.${next}`, entity: 'ticket', entityId: t.id });
      return { ticket: { ...t, status: next }, orderStatus };
    });
    return reply(res, 200, r);
  }

  return false;
}
