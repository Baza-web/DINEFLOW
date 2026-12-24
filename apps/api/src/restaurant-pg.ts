// Postgres-backed menu/orders/KDS-tickets/payments. Mirrors the in-memory Store's
// equivalent behaviour exactly (integer minor-unit pricing, price snapshots on order
// lines, idempotency keys, order status history, one ticket per station, payment capture
// rules) - see restaurant.ts for the route handlers and business-transition logic that
// call into this module, and docs/ARCHITECTURE.md for what's wired up.
import type pg from 'pg';
import { chargesForTotal, chargesOn, NO_CHARGES, ratesFor, type Charges, type Rates } from './charges.ts';
import { MINE, withTenant, type Db } from './db.ts';
import * as F from './foundation.ts';
import { checkParts, keptMenu, partsOf, priceLines, ratesAt, totalOf, writeParts, type LineInput, type Part, type PartInput, type TakenChoice, type Use } from './menu-pg.ts';

export interface MenuItemRow { id: string; tenantId: string; name: string; category: string; station: string; available: boolean; priceMinor: number; prices: { priceMinor: number; at: number }[]; parts: Part[] }
// A combo is one line with its price, then a line for each part with only what that part adds.
export interface OrderLineRow { id: string; itemId: string; name: string; unitPriceMinor: number; qty: number; station: string; choices: Omit<TakenChoice, 'uses'>[]; note: string | null; partOf: string | null; comboName?: string }
export interface OrderRow {
  code: string; id: string; tenantId: string; number: number; outletId: string; type: string; idempotencyKey: string;
  tableLabel: string | null; note: string | null; createdAt: number; tillRef: string | null; guestName: string | null;
  lines: OrderLineRow[]; subtotalMinor: number; discountMinor: number; discountReason: string | null; cancelReason: string | null; totalMinor: number;
  // netMinor is the sale without tax and service charge. The two `taken` are what is in paidMinor.
  serviceBp: number; serviceMinor: number; taxes: Charges['taxes']; taxMinor: number; taxIncluded: boolean; netMinor: number; taxTakenMinor: number; serviceTakenMinor: number;
  status: string; consumed: boolean; costMinor: number | null;
  history: { status: string; by: string; at: number }[];
  payments: OrderPayment[];
  // Money held for this order: captured payments less refunds. pendingMinor is not yet confirmed.
  paidMinor: number; pendingMinor: number;
}
export interface OrderPayment { id: string; method: string; amountMinor: number; refundedMinor: number; status: 'pending' | 'captured' | 'voided'; bookingId: string | null; createdAt: number }
export interface TicketRow { id: string; tenantId: string; orderId: string; outletId: string; station: string; status: string; lines: OrderLineRow[]; orderNumber: number; orderType: string; tableLabel: string | null; guestName: string | null; note: string | null; createdAt: number }
export interface PaymentRow { id: string; tenantId: string; orderId: string; method: string; amountMinor: number; status: 'pending' | 'captured' | 'voided'; idempotencyKey: string }

const LINE = 'l.id, l.order_id, l.ticket_id, l.item_id, l.name, l.unit_price_minor, l.qty, l.station, l.choices, l.note, l.part_of';
const toLine = (r: { id: string; item_id: string; name: string; unit_price_minor: string; qty: number; station: string; choices: TakenChoice[]; note: string | null; part_of: string | null }): OrderLineRow =>
  ({ id: r.id, itemId: r.item_id, name: r.name, unitPriceMinor: Number(r.unit_price_minor), qty: r.qty, station: r.station, choices: r.choices.map(({ uses: _, ...c }) => c), note: r.note, partOf: r.part_of });

// ---------- Menu ----------
export async function listMenuItems(pool: Db, tenantId: string): Promise<MenuItemRow[]> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      `SELECT m.id, m.tenant_id AS "tenantId", m.name, m.category, m.station, m.available,
              COALESCE(
                json_agg(json_build_object('priceMinor', p.price_minor, 'at', floor(extract(epoch FROM p.at) * 1000)) ORDER BY p.at, p.id)
                FILTER (WHERE p.id IS NOT NULL), '[]'
              ) AS prices
       FROM menu_items m LEFT JOIN menu_item_prices p ON p.menu_item_id = m.id
       GROUP BY m.id ORDER BY m.category, m.name`,
    );
    const parts = await partsOf(client, null);
    return r.rows.map(row => ({ ...row, priceMinor: row.prices.at(-1)!.priceMinor, parts: parts.get(row.id) ?? [] }));
  });
}

type Refused = { error: 'invalid_input' | 'combo_in_combo' | 'menu_price_needs_permission' };
export async function createMenuItem(pool: Db, ctx: { user: F.PgUser; tenantId: string }, input: { name: string; category?: string; station: string; priceMinor: number; parts?: PartInput[] }): Promise<MenuItemRow | Refused> {
  return withTenant(pool, ctx.tenantId, async client => {
    const refused = input.parts && await checkParts(client, null, input.parts, true);
    if (refused) return { error: refused };
    const m = await client.query(
      'INSERT INTO menu_items (tenant_id, name, station, category) VALUES ($1,$2,$3,$4) RETURNING id, tenant_id AS "tenantId", name, category, station, available',
      [ctx.tenantId, input.name, input.station, input.category ?? 'General'],
    );
    const p = await client.query('INSERT INTO menu_item_prices (menu_item_id, price_minor) VALUES ($1,$2) RETURNING price_minor, floor(extract(epoch FROM at) * 1000) AS at', [m.rows[0].id, input.priceMinor]);
    if (input.parts) await writeParts(client, ctx.tenantId, m.rows[0].id, input.parts);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'menu.item.create', entity: 'menu_item', entityId: m.rows[0].id });
    const prices = [{ priceMinor: Number(p.rows[0].price_minor), at: Number(p.rows[0].at) }];
    return { ...m.rows[0], prices, priceMinor: prices[0].priceMinor, parts: (await partsOf(client, [m.rows[0].id])).get(m.rows[0].id) ?? [] };
  });
}

export async function setMenuItemPrice(pool: Db, ctx: { user: F.PgUser; tenantId: string }, itemId: string, priceMinor: number): Promise<MenuItemRow | undefined> {
  return withTenant(pool, ctx.tenantId, async client => {
    const m = await client.query('SELECT id, tenant_id AS "tenantId", name, category, station, available FROM menu_items WHERE id = $1', [itemId]);
    if (!m.rows[0]) return undefined;
    await client.query('INSERT INTO menu_item_prices (menu_item_id, price_minor) VALUES ($1,$2)', [itemId, priceMinor]); // history kept; existing orders keep their snapshot
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'menu.item.price', entity: 'menu_item', entityId: itemId });
    const p = await client.query('SELECT price_minor, floor(extract(epoch FROM at) * 1000) AS at FROM menu_item_prices WHERE menu_item_id = $1 ORDER BY at, id', [itemId]);
    const prices = p.rows.map((row: { price_minor: string; at: string }) => ({ priceMinor: Number(row.price_minor), at: Number(row.at) }));
    return { ...m.rows[0], prices, priceMinor: prices.at(-1)!.priceMinor, parts: (await partsOf(client, [itemId])).get(itemId) ?? [] };
  });
}

export async function updateMenuItem(pool: Db, ctx: { user: F.PgUser; tenantId: string }, itemId: string, patch: { name?: string; category?: string; station?: string; available?: boolean; parts?: PartInput[] }, mayPrice: boolean): Promise<{ ok: boolean } | Refused> {
  return withTenant(pool, ctx.tenantId, async client => {
    const refused = patch.parts && await checkParts(client, itemId, patch.parts, mayPrice);
    if (refused) return { error: refused };
    const r = await client.query(
      `UPDATE menu_items SET name = COALESCE($2, name), category = COALESCE($3, category), station = COALESCE($4, station), available = COALESCE($5, available)
       WHERE id = $1`,
      [itemId, patch.name ?? null, patch.category ?? null, patch.station ?? null, patch.available ?? null],
    );
    if (!r.rowCount) return { ok: false };
    if (patch.parts) await writeParts(client, ctx.tenantId, itemId, patch.parts);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'menu.item.update', entity: 'menu_item', entityId: itemId });
    return { ok: true };
  });
}

// Existence check only (ignores availability/price) - used by inventory.ts's recipe routes.
export async function menuItemExists(pool: Db, tenantId: string, id: string): Promise<boolean> {
  return withTenant(pool, tenantId, async client => (await client.query('SELECT 1 FROM menu_items WHERE id = $1', [id])).rows.length > 0);
}

// ---------- Orders ----------
const ms = (d: Date) => d.getTime();

// Builds full order views with a fixed number of queries however many orders are passed.
async function viewsOf(client: pg.PoolClient, orders: any[]): Promise<OrderRow[]> {
  const ids = [orders.map(o => o.id)];
  const lines = Map.groupBy((await client.query(`SELECT ${LINE} FROM order_lines l WHERE l.order_id = ANY($1) ORDER BY l.id`, ids)).rows, r => r.order_id as string);
  const history = Map.groupBy((await client.query('SELECT order_id, status, by, at FROM order_status_history WHERE order_id = ANY($1) ORDER BY id', ids)).rows, r => r.order_id as string);
  const payments = Map.groupBy((await client.query(
    `SELECT p.order_id, p.id, p.method, p.amount_minor, p.status, p.booking_id, p.created_at, COALESCE(r.amount, 0) AS refunded_minor,
            p.tax_minor - COALESCE(r.tax, 0) AS tax, p.service_minor - COALESCE(r.service, 0) AS service
     FROM payments p LEFT JOIN LATERAL (SELECT SUM(amount_minor) AS amount, SUM(tax_minor) AS tax, SUM(service_minor) AS service FROM refunds WHERE payment_id = p.id) r ON true
     WHERE p.order_id = ANY($1) ORDER BY p.created_at, p.id`, ids)).rows, r => r.order_id as string);
  return orders.map(o => {
    const paid = payments.get(o.id) ?? [];
    const own: OrderPayment[] = paid.map(p => ({
      id: p.id, method: p.method, amountMinor: Number(p.amount_minor), refundedMinor: Number(p.refunded_minor), status: p.status, bookingId: p.booking_id, createdAt: ms(p.created_at),
    }));
    const total = (status: string) => own.reduce((s, p) => (p.status === status ? s + p.amountMinor - p.refundedMinor : s), 0);
    return {
      code: o.code, id: o.id, tenantId: o.tenant_id, number: Number(o.number), outletId: o.outlet_id, type: o.type, idempotencyKey: o.idempotency_key,
      tableLabel: o.table_label, note: o.note, createdAt: ms(o.created_at), tillRef: o.till_ref, guestName: o.guest_name,
      subtotalMinor: Number(o.subtotal_minor), discountMinor: Number(o.discount_minor), discountReason: o.discount_reason, cancelReason: o.cancel_reason, totalMinor: Number(o.total_minor),
      serviceBp: o.service_bp, serviceMinor: Number(o.service_minor), taxes: o.taxes, taxMinor: Number(o.tax_minor), taxIncluded: o.tax_included, netMinor: Number(o.net_minor),
      taxTakenMinor: paid.reduce((s, p) => s + Number(p.tax), 0), serviceTakenMinor: paid.reduce((s, p) => s + Number(p.service), 0),
      status: o.status, consumed: o.consumed, costMinor: o.cost_minor === null ? null : Number(o.cost_minor),
      lines: (lines.get(o.id) ?? []).map(toLine),
      history: (history.get(o.id) ?? []).map(h => ({ status: h.status, by: h.by, at: ms(h.at) })),
      payments: own, paidMinor: total('captured'), pendingMinor: total('pending'),
    };
  });
}

// `sold` comes with a sale the till believes it made without internet. If the first try did arrive and
// only the reply was lost, the order gets the till's name for it. An older order does not.
export async function findOrderByIdempotencyKey(pool: Db, tenantId: string, key: string, sold?: { at: Date; ref: string }): Promise<OrderRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    if (sold) await client.query(`UPDATE orders SET till_ref = $2 WHERE ${MINE} AND idempotency_key = $1 AND till_ref IS NULL AND created_at BETWEEN $3::timestamptz - interval '15 minutes' AND $3::timestamptz + interval '15 minutes'`, [key, sold.ref, sold.at]);
    return (await viewsOf(client, (await client.query(`SELECT * FROM orders WHERE ${MINE} AND idempotency_key = $1`, [key])).rows))[0];
  });
}

export async function getOrder(pool: Db, tenantId: string, id: string): Promise<OrderRow | undefined> {
  return withTenant(pool, tenantId, async client => (await viewsOf(client, (await client.query('SELECT * FROM orders WHERE id = $1', [id])).rows))[0]);
}

// Holds the order until the caller's transaction ends. Everything that changes an order's
// status or money goes through this, so those changes happen strictly one at a time.
export async function lockOrder(pool: Db, tenantId: string, id: string): Promise<OrderRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const locked = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
    return (await viewsOf(client, locked.rows))[0];
  });
}

// The most recent `limit` orders, oldest first. `open` leaves out completed and cancelled ones.
export async function listOrders(pool: Db, tenantId: string, opts: { open: boolean; limit: number; number?: number }): Promise<OrderRow[]> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      `SELECT * FROM orders WHERE ${MINE} ${opts.open ? "AND status NOT IN ('completed','cancelled')" : ''} AND ($2::bigint IS NULL OR number = $2) ORDER BY number DESC LIMIT $1`,
      [opts.limit, opts.number ?? null],
    );
    return viewsOf(client, r.rows.reverse());
  });
}

export async function createOrder(
  pool: Db,
  ctx: { user: F.PgUser; tenantId: string },
  input: { idempotencyKey: string; outletId: string; type: string; items: LineInput[]; tableLabel?: string; note?: string; reservationId?: string; discount?: { amountMinor: number; reason: string }; offline?: { menuId: string; at: Date; ref: string }; totalMinor?: number; guestName?: string },
): Promise<OrderRow | { error: 'sale_too_old' | 'total_changed' | 'invalid_outlet' | 'invalid_reservation' | 'invalid_item' | 'invalid_choice' | 'discount_exceeds_total' }> {
  return withTenant(pool, ctx.tenantId, async client => {
    const outlet = await client.query('SELECT id FROM outlets WHERE id = $1', [input.outletId]);
    if (!outlet.rows[0]) return { error: 'invalid_outlet' as const };
    let tableLabel = input.tableLabel ?? null, partyId = input.reservationId ?? null;
    if (input.reservationId) {
      // Held, so the party cannot be marked as gone, or moved, while their order is being added.
      const seated = await client.query(`SELECT table_id FROM reservations WHERE id = $1 AND outlet_id = $2 AND status = 'seated' FOR SHARE`, [input.reservationId, input.outletId]);
      // A party can leave before an order taken without internet arrives.
      if (!seated.rows[0] && !input.offline) return { error: 'invalid_reservation' as const };
      if (seated.rows[0]) tableLabel = (await client.query('SELECT label FROM dining_tables WHERE id = $1', [seated.rows[0].table_id])).rows[0].label;
      else partyId = null;
    }

    const kept = input.offline && await keptMenu(client, input.offline.menuId);
    if (input.offline && !kept) return { error: 'sale_too_old' as const };
    const lines = await priceLines(client, input.items, kept);
    if ('error' in lines) return lines;
    const subtotalMinor = totalOf(lines);
    const discountMinor = input.discount?.amountMinor ?? 0;
    if (discountMinor > subtotalMinor) return { error: 'discount_exceeds_total' as const };
    const rates = ratesFor((kept ? kept.rates : await ratesAt(client, input.outletId))?.[input.outletId] ?? NO_CHARGES, input.type);
    const c = chargesOn(subtotalMinor - discountMinor, rates);
    // The customer's price stands, but a till could name an old menu on purpose, so it is on record.
    const now = kept && await priceLines(client, input.items);
    const oldPrice = now && ('error' in now || totalOf(now) !== subtotalMinor);
    // The till had an older price. The customer has to hear the new total before anything is made.
    if (!input.offline && input.totalMinor !== undefined && input.totalMinor !== c.totalMinor) return { error: 'total_changed' as const };

    const seq = await client.query(
      `INSERT INTO order_number_seq (tenant_id, next_number) VALUES ($1, 2)
       ON CONFLICT (tenant_id) DO UPDATE SET next_number = order_number_seq.next_number + 1
       RETURNING next_number - 1 AS number`,
      [ctx.tenantId],
    );
    const number = Number(seq.rows[0].number);

    const o = await client.query(
      `INSERT INTO orders (tenant_id, number, outlet_id, type, idempotency_key, subtotal_minor, discount_minor, discount_reason, total_minor, table_label, note, reservation_id, status, till_ref, created_at, guest_name, service_bp, service_minor, taxes, tax_minor, tax_included, net_minor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'new',$13, COALESCE($14::timestamptz, now()), $15, $16, $17, $18, $19, $20, $21) RETURNING *`,
      [ctx.tenantId, number, input.outletId, input.type, input.idempotencyKey, subtotalMinor, discountMinor, input.discount?.reason ?? null, c.totalMinor, tableLabel, input.note ?? null, partyId, input.offline?.ref ?? null, input.offline?.at ?? null, input.guestName ?? null, rates.serviceBp, c.serviceMinor, JSON.stringify(c.taxes), c.taxMinor, rates.taxIncluded, c.netMinor],
    );
    const orderId = o.rows[0].id;

    // One ticket for each place something is made. A combo itself is not made anywhere, its parts are.
    const tickets = new Map<string, string>();
    for (const { station } of lines.flatMap(l => (l.parts.length ? l.parts : [l]))) {
      if (!tickets.has(station)) tickets.set(station, (await client.query(`INSERT INTO kds_tickets (tenant_id, order_id, station, status) VALUES ($1,$2,$3,'new') RETURNING id`, [ctx.tenantId, orderId, station])).rows[0].id);
    }
    const add = async (l: (typeof lines)[number], partOf: string | null, note: string | null): Promise<string> => (await client.query(
      'INSERT INTO order_lines (order_id, ticket_id, item_id, name, unit_price_minor, qty, station, choices, note, part_of) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
      [orderId, l.parts.length ? null : tickets.get(l.station), l.itemId, l.name, l.unitPriceMinor, l.qty, l.station, JSON.stringify(l.choices), note, partOf],
    )).rows[0].id;
    for (const l of lines) {
      const id = await add(l, null, l.note);
      // Every cook who makes a part needs to see the note.
      for (const p of l.parts) await add(p, id, l.note);
    }
    await client.query('INSERT INTO order_status_history (order_id, status, by, at) VALUES ($1,$2,$3,$4)', [orderId, 'new', ctx.user.id, o.rows[0].created_at]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: oldPrice ? 'order.old_price' : input.offline ? 'order.offline' : 'order.create', entity: 'order', entityId: orderId });

    return (await viewsOf(client, o.rows))[0]!;
  });
}

// Atomically claims the right to consume this order's recipe ingredients: flips
// `consumed` from false to true in one UPDATE and reports whether THIS call won that
// race, so two concurrent requests (the direct order-status route and the KDS ticket
// route can both trigger a new->preparing transition) can never both deduct stock for
// the same order. Mirrors the in-memory version's `order.consumed = true` being set
// synchronously before any `await`, which made it effectively atomic for free.
export async function tryClaimConsumption(pool: Db, tenantId: string, orderId: string): Promise<{ outletId: string; number: number; lines: { id: string; partOf: string | null; itemId: string; qty: number; uses: Use[] }[] } | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(`UPDATE orders SET consumed = true WHERE id = $1 AND NOT consumed RETURNING outlet_id, number`, [orderId]);
    if (!r.rows[0]) return undefined;
    const lines = await client.query('SELECT id, part_of, item_id, qty, choices FROM order_lines WHERE order_id = $1', [orderId]);
    return {
      outletId: r.rows[0].outlet_id, number: Number(r.rows[0].number),
      lines: lines.rows.map(l => ({ id: l.id, partOf: l.part_of, itemId: l.item_id, qty: l.qty, uses: (l.choices as TakenChoice[]).flatMap(c => c.uses) })),
    };
  });
}

export async function appendOrderStatus(pool: Db, tenantId: string, orderId: string, status: string, by: string, cancelReason?: string) {
  await withTenant(pool, tenantId, async client => {
    await client.query('UPDATE orders SET status = $1, cancel_reason = $3 WHERE id = $2', [status, orderId, cancelReason ?? null]);
    await client.query('INSERT INTO order_status_history (order_id, status, by) VALUES ($1,$2,$3)', [orderId, status, by]);
  });
}

const ratesOf = (o: OrderRow): Rates => ({ serviceBp: o.serviceBp, taxIncluded: o.taxIncluded, taxes: o.taxes.map(({ minor: _, ...t }) => t) });

// What an order comes to with another discount, without its service charge, or at a given total.
export const discounted = (o: OrderRow, discountMinor: number) => ({ discountMinor, serviceBp: o.serviceBp, ...chargesOn(o.subtotalMinor - discountMinor, ratesOf(o)) });
export const withoutService = (o: OrderRow) => ({ discountMinor: o.discountMinor, serviceBp: 0, ...chargesOn(o.subtotalMinor - o.discountMinor, { ...ratesOf(o), serviceBp: 0 }) });
export function broughtTo(o: OrderRow, totalMinor: number) {
  const { priceMinor, ...c } = chargesForTotal(totalMinor, ratesOf(o));
  return { discountMinor: o.subtotalMinor - priceMinor, serviceBp: o.serviceBp, ...c };
}
export async function reprice(pool: Db, ctx: { user: F.PgUser; tenantId: string }, orderId: string, c: ReturnType<typeof discounted>, reason: string | null, action: 'order.discount' | 'order.no_service') {
  await withTenant(pool, ctx.tenantId, async client => {
    await client.query(
      'UPDATE orders SET discount_minor = $2, discount_reason = $3, service_bp = $4, service_minor = $5, taxes = $6, tax_minor = $7, net_minor = $8, total_minor = $9 WHERE id = $1',
      [orderId, c.discountMinor, reason, c.serviceBp, c.serviceMinor, JSON.stringify(c.taxes), c.taxMinor, c.netMinor, c.totalMinor]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action, entity: 'order', entityId: orderId });
  });
}

// How much of `amountMinor`, just received (or, when negative, given back), is tax and service charge.
// Worked out from the whole order each time, so part payments add up to exactly what the bill says.
export interface Share { taxMinor: number; serviceMinor: number }
export function shareOf(o: OrderRow, amountMinor: number): Share {
  const amount = Math.abs(amountMinor), sign = Math.sign(amountMinor), after = o.paidMinor + amountMinor;
  const part = (whole: number, taken: number, room: number) => Math.min(room, Math.max(0, sign * ((o.totalMinor ? Math.round((whole * after) / o.totalMinor) : 0) - taken)));
  const taxMinor = part(o.taxMinor, o.taxTakenMinor, amount);
  return { taxMinor, serviceMinor: part(o.totalMinor - o.taxMinor - o.netMinor, o.serviceTakenMinor, amount - taxMinor) };
}

export async function setOrderCost(pool: Db, tenantId: string, orderId: string, costMinor: number) {
  await withTenant(pool, tenantId, client => client.query('UPDATE orders SET cost_minor = $1 WHERE id = $2', [costMinor, orderId]));
}

// For inventory.ts's food-cost report: consumed, non-cancelled orders only.
export async function consumedOrdersForFoodCost(pool: Db, tenantId: string): Promise<{ netMinor: number; costMinor: number; lines: { itemId: string; name: string }[] }[]> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(`SELECT o.id, o.net_minor - COALESCE((SELECT SUM(r.amount_minor - r.tax_minor - r.service_minor) FROM refunds r WHERE r.order_id = o.id), 0) AS net_minor, o.cost_minor
       FROM orders o WHERE o.${MINE} AND o.consumed AND o.status <> 'cancelled'`);
    const lines = Map.groupBy((await client.query('SELECT order_id, item_id, name FROM order_lines l WHERE order_id = ANY($1) AND NOT EXISTS (SELECT 1 FROM order_lines p WHERE p.part_of = l.id)', [r.rows.map(o => o.id)])).rows, l => l.order_id as string);
    return r.rows.map(o => ({
      netMinor: Number(o.net_minor), costMinor: Number(o.cost_minor ?? 0),
      lines: (lines.get(o.id) ?? []).map(l => ({ itemId: l.item_id, name: l.name })),
    }));
  });
}

// ---------- Payments ----------
export async function findPaymentByIdempotencyKey(pool: Db, tenantId: string, key: string): Promise<PaymentRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(`SELECT id, tenant_id AS "tenantId", order_id AS "orderId", method, amount_minor AS "amountMinor", status, idempotency_key AS "idempotencyKey" FROM payments WHERE ${MINE} AND idempotency_key = $1`, [key]);
    return r.rows[0] && { ...r.rows[0], amountMinor: Number(r.rows[0].amountMinor) };
  });
}

export async function createPayment(pool: Db, ctx: { user: F.PgUser; tenantId: string }, input: { orderId: string; outletId: string; method: string; amountMinor: number; idempotencyKey: string; status: 'pending' | 'captured'; bookingId?: string; takenAt?: Date; share: Share }): Promise<PaymentRow & { late?: Pick<Late, 'day' | 'countedAs'> }> {
  return withTenant(pool, ctx.tenantId, async client => {
    const late = input.takenAt && await lateSale(client, ctx, { ...input, takenAt: input.takenAt });
    const shift = late ? late.shift : await lockOpenShift(client, input.outletId);
    const r = await client.query(
      `INSERT INTO payments (tenant_id, order_id, method, amount_minor, status, idempotency_key, shift_id, booking_id, created_at, captured_at, arrived_at, tax_minor, service_minor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, COALESCE($9::timestamptz, now()), CASE WHEN $5 = 'captured' THEN COALESCE($9::timestamptz, now()) END, CASE WHEN $10 THEN now() END, $11, $12)
       RETURNING id, tenant_id AS "tenantId", order_id AS "orderId", method, amount_minor AS "amountMinor", status, idempotency_key AS "idempotencyKey"`,
      [ctx.tenantId, input.orderId, input.method, input.amountMinor, input.status, input.idempotencyKey, shift, input.bookingId ?? null, late?.at ?? null, !!late, input.share.taxMinor, input.share.serviceMinor],
    );
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'payment.create', entity: 'payment', entityId: r.rows[0].id });
    return { ...r.rows[0], amountMinor: Number(r.rows[0].amountMinor), late: late && { day: late.day, countedAs: late.countedAs } };
  });
}

// Whether that money belongs in a drawer that other people opened and counted: they would answer for it.
export const closedByOthers = async (client: pg.PoolClient, userId: string, outletId: string, at: Date): Promise<boolean> =>
  !!(await client.query('SELECT 1 FROM cash_shifts WHERE outlet_id = $1 AND opened_at <= $2 AND closed_at > $2 AND $3 NOT IN (opened_by, closed_by)', [outletId, at, userId])).rows[0];

interface Late { shift: string | null; at: Date | null; day?: string; countedAs?: '5200' | '3000' }
// Money taken without internet counts on the day, and in the drawer, it was taken. If that day is
// already settled (a royalty statement covers it, or the books began later) it counts from now.
async function lateSale(client: pg.PoolClient, ctx: { user: F.PgUser; tenantId: string }, p: { outletId: string; method: string; amountMinor: number; takenAt: Date }): Promise<Late> {
  const shift = (await client.query(
    `SELECT id, closed_at, closed_at < (SELECT books_since FROM subscriptions WHERE tenant_id = $3) AS before_books FROM cash_shifts
     WHERE outlet_id = $1 AND opened_at <= $2 AND (closed_at IS NULL OR closed_at > $2) ORDER BY opened_at DESC LIMIT 1 FOR UPDATE`, [p.outletId, p.takenAt, ctx.tenantId])).rows[0];
  const counted = p.method === 'cash' && !!shift?.closed_at;
  if (counted) {
    // The cash was in the drawer when it was counted, so it showed as too much.
    await client.query('UPDATE cash_shifts SET expected_minor = expected_minor + $2 WHERE id = $1', [shift.id, p.amountMinor]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'shift.late_sale', entity: 'cash_shift', entityId: shift.id });
  }
  // A royalty statement being worked out holds its agreement, so wait to see whether it covers the day.
  await client.query('SELECT 1 FROM franchise_agreements WHERE franchisee_tenant_id = $1 ORDER BY id FOR SHARE', [ctx.tenantId]);
  const { day, settled } = (await client.query(
    `SELECT d.day::text, EXISTS (SELECT 1 FROM royalty_statements s JOIN franchise_agreements a ON a.id = s.agreement_id WHERE a.franchisee_tenant_id = $1 AND s.period_end >= d.day)
            OR EXISTS (SELECT 1 FROM subscriptions WHERE tenant_id = $1 AND books_since > $2) AS settled
     FROM (SELECT ($2::timestamptz AT TIME ZONE timezone)::date AS day FROM tenants WHERE id = $1) d`, [ctx.tenantId, p.takenAt])).rows[0];
  return { shift: shift?.id ?? null, countedAs: !counted ? undefined : shift.before_books ? '3000' : '5200', ...(settled ? { at: null } : { at: p.takenAt, day }) };
}

export async function getPayment(pool: Db, tenantId: string, id: string): Promise<PaymentRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT id, tenant_id AS "tenantId", order_id AS "orderId", method, amount_minor AS "amountMinor", status, idempotency_key AS "idempotencyKey" FROM payments WHERE id = $1', [id]);
    return r.rows[0] && { ...r.rows[0], amountMinor: Number(r.rows[0].amountMinor) };
  });
}

// Returns true only for the call that actually moved the payment from pending to captured.
export async function capturePayment(pool: Db, ctx: { user: F.PgUser; tenantId: string }, id: string, share: Share): Promise<boolean> {
  return withTenant(pool, ctx.tenantId, async client => {
    const r = await client.query(`UPDATE payments SET status = 'captured', captured_at = now(), tax_minor = $2, service_minor = $3 WHERE id = $1 AND status = 'pending'`, [id, share.taxMinor, share.serviceMinor]);
    if (!r.rowCount) return false;
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'payment.verify', entity: 'payment', entityId: id });
    return true;
  });
}

export async function voidPayment(pool: Db, ctx: { user: F.PgUser; tenantId: string }, id: string): Promise<boolean> {
  return withTenant(pool, ctx.tenantId, async client => {
    const r = await client.query(`UPDATE payments SET status = 'voided' WHERE id = $1 AND status = 'pending'`, [id]);
    if (!r.rowCount) return false;
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'payment.void', entity: 'payment', entityId: id });
    return true;
  });
}

export async function voidPendingPayments(pool: Db, tenantId: string, orderId: string) {
  await withTenant(pool, tenantId, client => client.query(`UPDATE payments SET status = 'voided' WHERE order_id = $1 AND status = 'pending'`, [orderId]));
}

// ---------- Refunds ----------
export async function refundPaymentId(pool: Db, tenantId: string, key: string): Promise<string | undefined> {
  return withTenant(pool, tenantId, async client => (await client.query(`SELECT payment_id FROM refunds WHERE ${MINE} AND idempotency_key = $1`, [key])).rows[0]?.payment_id);
}

export async function createRefund(pool: Db, ctx: { user: F.PgUser; tenantId: string }, input: { orderId: string; outletId: string; paymentId: string; amountMinor: number; reason: string; idempotencyKey: string; share: Share }): Promise<string> {
  return withTenant(pool, ctx.tenantId, async client => {
    const shift = await lockOpenShift(client, input.outletId);
    const r = await client.query(
      'INSERT INTO refunds (tenant_id, order_id, payment_id, amount_minor, reason, shift_id, by, idempotency_key, tax_minor, service_minor) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
      [ctx.tenantId, input.orderId, input.paymentId, input.amountMinor, input.reason, shift, ctx.user.id, input.idempotencyKey, input.share.taxMinor, input.share.serviceMinor],
    );
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'payment.refund', entity: 'order', entityId: input.orderId });
    return r.rows[0].id;
  });
}

// ---------- Cashier shifts ----------
export interface ShiftRow {
  id: string; outletId: string; openedBy: string; openedAt: number; openingFloatMinor: number;
  closedBy: string | null; closedAt: number | null; expectedMinor: number; countedMinor: number | null; varianceMinor: number | null; note: string | null;
  lateMinor: number; // cash sales that arrived after the drawer was counted
  openingNote: string | null; bankedMinor: number | null; movements: { id: string; kind: CashKind; amountMinor: number; reason: string; at: number; undone: boolean; undoes: boolean }[];
  recounts: { countedMinor: number; bankedMinor: number; reason: string; by: string; at: number }[]; // what the count was before each correction
}
export type CashKind = 'bank' | 'expense' | 'to_safe' | 'from_safe' | 'supplier' | 'stock' | 'guest_payment' | 'guest_refund';

// Cash that should be in the drawer: the opening float, plus cash taken less cash refunded, plus or
// minus anything else put in or taken out.
const SHIFT_SELECT = `
  SELECT s.*, ou.email AS opened_email, cu.email AS closed_email,
         COALESCE(s.expected_minor, s.opening_float_minor
           + COALESCE((SELECT SUM(p.amount_minor) FROM payments p WHERE p.shift_id = s.id AND p.method = 'cash' AND p.status = 'captured'), 0)
           - COALESCE((SELECT SUM(r.amount_minor) FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE r.shift_id = s.id AND p.method = 'cash'), 0)
           + COALESCE((SELECT SUM(m.amount_minor) FROM cash_movements m WHERE m.shift_id = s.id), 0)
         ) AS expected_now,
         COALESCE((SELECT SUM(p.amount_minor) FROM payments p WHERE p.shift_id = s.id AND p.method = 'cash' AND p.arrived_at > s.closed_at), 0) AS late,
         COALESCE((SELECT json_agg(json_build_object('id', m.id, 'undone', EXISTS (SELECT 1 FROM cash_movements r WHERE r.reverses = m.id), 'undoes', m.reverses IS NOT NULL, 'kind', m.kind, 'amountMinor', m.amount_minor, 'reason', m.reason, 'at', floor(extract(epoch FROM m.at) * 1000)) ORDER BY m.at)
                   FROM cash_movements m WHERE m.shift_id = s.id), '[]') AS movements,
         COALESCE((SELECT json_agg(json_build_object('countedMinor', c.old_counted_minor, 'bankedMinor', c.old_banked_minor, 'reason', c.reason, 'by', u.email, 'at', floor(extract(epoch FROM c.at) * 1000)) ORDER BY c.at)
                   FROM cash_recounts c JOIN users u ON u.id = c.by WHERE c.shift_id = s.id), '[]') AS recounts
  FROM cash_shifts s JOIN users ou ON ou.id = s.opened_by LEFT JOIN users cu ON cu.id = s.closed_by`;

const toShift = (r: any): ShiftRow => ({
  id: r.id, outletId: r.outlet_id, openedBy: r.opened_email, openedAt: ms(r.opened_at), openingFloatMinor: Number(r.opening_float_minor),
  closedBy: r.closed_email, closedAt: r.closed_at && ms(r.closed_at), expectedMinor: Number(r.expected_now),
  countedMinor: r.counted_minor === null ? null : Number(r.counted_minor),
  varianceMinor: r.counted_minor === null ? null : Number(r.counted_minor) - Number(r.expected_now), note: r.note,
  openingNote: r.opening_note, bankedMinor: r.banked_minor === null ? null : Number(r.banked_minor), movements: r.movements, recounts: r.recounts, lateMinor: Number(r.late),
});

// A shared lock: payments don't block one another, but closing the shift waits for any payment
// in progress, so the expected-cash figure can never miss one.
async function lockOpenShift(client: pg.PoolClient, outletId: string): Promise<string | null> {
  const r = await client.query('SELECT id FROM cash_shifts WHERE outlet_id = $1 AND closed_at IS NULL FOR SHARE', [outletId]);
  return r.rows[0]?.id ?? null;
}

// A reversal gives its amount as it changes the drawer; anything else gives it without a sign.
export async function insertCashMovement(client: pg.PoolClient, ctx: { user: F.PgUser; tenantId: string }, m: { shiftId: string; kind: CashKind; amountMinor: number; reason: string; idempotencyKey?: string; reverses?: string }): Promise<string> {
  const signed = m.reverses || m.kind === 'from_safe' || m.kind === 'guest_payment' ? m.amountMinor : -m.amountMinor;
  return (await client.query(
    'INSERT INTO cash_movements (tenant_id, shift_id, kind, amount_minor, reason, by, idempotency_key, reverses) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
    [ctx.tenantId, m.shiftId, m.kind, signed, m.reason, ctx.user.id, m.idempotencyKey ?? null, m.reverses ?? null],
  )).rows[0].id;
}

export const getShift = async (client: pg.PoolClient, id: string): Promise<ShiftRow> => toShift((await client.query(`${SHIFT_SELECT} WHERE s.id = $1`, [id])).rows[0]);

// Nobody can take out more than is there, so an amount above that was typed wrong or came from elsewhere.
const tooMuch = async (client: pg.PoolClient, shiftId: string, amountMinor: number) => amountMinor > 0 && amountMinor > (await getShift(client, shiftId)).expectedMinor;

// Cash paid to a supplier comes out of the outlet's open drawer unless the person says it came from
// somewhere else (a safe, their pocket). Without this the drawer would be reported short.
export async function payFromDrawer(
  pool: Db,
  ctx: { user: F.PgUser; tenantId: string },
  input: { outletId: string; kind: 'supplier' | 'stock'; amountMinor: number; reason: string; fromDrawer?: boolean },
): Promise<{ error: 'no_open_shift' | 'not_enough_in_drawer' } | undefined> {
  if (input.fromDrawer === false || input.amountMinor === 0) return undefined;
  return withTenant(pool, ctx.tenantId, async client => {
    const shiftId = await lockOpenShift(client, input.outletId);
    if (!shiftId) return input.fromDrawer ? { error: 'no_open_shift' as const } : undefined;
    if (await tooMuch(client, shiftId, input.amountMinor)) return { error: 'not_enough_in_drawer' as const };
    await insertCashMovement(client, ctx, { ...input, shiftId });
    return undefined;
  });
}

// Cash from (or back to) a hotel guest. With no drawer open it is recorded without one, as for an order.
export async function guestCash(client: pg.PoolClient, ctx: { user: F.PgUser; tenantId: string }, m: { outletId: string; kind: 'guest_payment' | 'guest_refund'; amountMinor: number; reason: string }) {
  const shiftId = await lockOpenShift(client, m.outletId);
  if (shiftId) await insertCashMovement(client, ctx, { ...m, shiftId });
}

export async function moveCash(
  pool: Db,
  ctx: { user: F.PgUser; tenantId: string },
  input: { shiftId: string; kind: CashKind; amountMinor: number; reason: string; idempotencyKey: string },
): Promise<{ shift: ShiftRow; movementId?: string } | { error: 'not_found' | 'shift_already_closed' | 'conflict' | 'not_enough_in_drawer' }> {
  return withTenant(pool, ctx.tenantId, async client => {
    const shift = (await client.query('SELECT closed_at FROM cash_shifts WHERE id = $1 FOR UPDATE', [input.shiftId])).rows[0];
    if (!shift) return { error: 'not_found' as const };
    const dup = (await client.query(`SELECT shift_id FROM cash_movements WHERE ${MINE} AND idempotency_key = $1`, [input.idempotencyKey])).rows[0];
    if (dup && dup.shift_id !== input.shiftId) return { error: 'conflict' as const };
    if (!dup && shift.closed_at) return { error: 'shift_already_closed' as const };
    if (!dup && input.kind !== 'from_safe' && await tooMuch(client, input.shiftId, input.amountMinor)) return { error: 'not_enough_in_drawer' as const };
    const movementId = dup ? undefined : await insertCashMovement(client, ctx, input);
    if (movementId) await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'shift.cash', entity: 'cash_shift', entityId: input.shiftId });
    return { shift: await getShift(client, input.shiftId), movementId };
  });
}

// The latest 100, plus every open drawer and each outlet's last count however old, which the next
// opening is checked against.
export async function listShifts(pool: Db, tenantId: string): Promise<ShiftRow[]> {
  return withTenant(pool, tenantId, async client => (await client.query(`${SHIFT_SELECT}
    WHERE s.${MINE} AND (s.closed_at IS NULL OR s.id IN (SELECT id FROM cash_shifts WHERE ${MINE} ORDER BY opened_at DESC LIMIT 100)
       OR s.id IN (SELECT DISTINCT ON (outlet_id) id FROM cash_shifts WHERE ${MINE} AND closed_at IS NOT NULL ORDER BY outlet_id, closed_at DESC))
    ORDER BY s.opened_at DESC`)).rows.map(toShift));
}

export async function cashInDrawers(pool: Db, tenantId: string): Promise<number> {
  const latest = new Map<string, ShiftRow>();
  for (const s of await listShifts(pool, tenantId)) if (!latest.has(s.outletId)) latest.set(s.outletId, s); // newest first
  return [...latest.values()].reduce((sum, s) => sum + (s.countedMinor === null ? s.expectedMinor : s.countedMinor - (s.bankedMinor ?? 0)), 0);
}

export async function openShift(pool: Db, ctx: { user: F.PgUser; tenantId: string }, outletId: string, floatMinor: number, note: string | null): Promise<ShiftRow | { error: 'shift_already_open' | 'float_differs_from_last_count' }> {
  return withTenant(pool, ctx.tenantId, async client => {
    // Cash that goes missing overnight must not pass silently.
    const last = (await client.query('SELECT counted_minor - COALESCE(banked_minor, 0) AS left_minor FROM cash_shifts WHERE outlet_id = $1 AND closed_at IS NOT NULL ORDER BY closed_at DESC LIMIT 1', [outletId])).rows[0];
    if (last && Number(last.left_minor) !== floatMinor && !note) return { error: 'float_differs_from_last_count' as const };
    const r = await client.query(
      `INSERT INTO cash_shifts (tenant_id, outlet_id, opened_by, opening_float_minor, opening_note) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (outlet_id) WHERE closed_at IS NULL DO NOTHING RETURNING id`,
      [ctx.tenantId, outletId, ctx.user.id, floatMinor, note],
    );
    if (!r.rows[0]) return { error: 'shift_already_open' as const };
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'shift.open', entity: 'cash_shift', entityId: r.rows[0].id });
    return getShift(client, r.rows[0].id);
  });
}

export async function closeShift(pool: Db, ctx: { user: F.PgUser; tenantId: string }, id: string, countedMinor: number, bankedMinor: number, note: string | null): Promise<ShiftRow | { error: 'not_found' | 'shift_already_closed' }> {
  return withTenant(pool, ctx.tenantId, async client => {
    const shift = (await client.query('SELECT closed_at FROM cash_shifts WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!shift) return { error: 'not_found' as const };
    if (shift.closed_at) return { error: 'shift_already_closed' as const };
    const { expectedMinor } = await getShift(client, id);
    await client.query('UPDATE cash_shifts SET closed_by = $2, closed_at = now(), expected_minor = $3, counted_minor = $4, note = $5, banked_minor = $6 WHERE id = $1', [id, ctx.user.id, expectedMinor, countedMinor, note, bankedMinor]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'shift.close', entity: 'cash_shift', entityId: id });
    return getShift(client, id);
  });
}

// ---------- KDS tickets ----------
const TICKET_SELECT = `
  SELECT t.id, t.tenant_id AS "tenantId", t.order_id AS "orderId", t.station, t.status,
         o.outlet_id AS "outletId", o.number AS "orderNumber", o.type AS "orderType", o.table_label AS "tableLabel", o.guest_name AS "guestName", o.note, o.created_at AS "createdAt"
  FROM kds_tickets t JOIN orders o ON o.id = t.order_id`;

async function ticketViews(client: pg.PoolClient, rows: any[]): Promise<TicketRow[]> {
  const lines = Map.groupBy((await client.query(`SELECT ${LINE}, c.name AS combo_name, c.choices AS combo_choices FROM order_lines l LEFT JOIN order_lines c ON c.id = l.part_of WHERE l.ticket_id = ANY($1) ORDER BY l.id`, [rows.map(t => t.id)])).rows, l => l.ticket_id as string);
  // What was asked of the whole combo goes to every cook who makes a part of it.
  return rows.map(t => ({ ...t, orderNumber: Number(t.orderNumber), createdAt: ms(t.createdAt), lines: (lines.get(t.id) ?? []).map(l => ({ ...toLine({ ...l, choices: [...(l.combo_choices ?? []), ...l.choices] }), comboName: l.combo_name ?? undefined })) }));
}

// What the kitchen still has to do, oldest order first. An order nobody finished is off the screen after a
// day, though still open under Orders, so a stall that never presses "done" does not fill it up.
export async function listTickets(pool: Db, tenantId: string, station: string | null): Promise<TicketRow[]> {
  return withTenant(pool, tenantId, async client => ticketViews(client, (await client.query(
    `${TICKET_SELECT} WHERE t.${MINE} AND t.status <> 'ready' AND o.status IN ('new','preparing') AND o.created_at > now() - interval '24 hours' AND ($1::text IS NULL OR t.station = $1) ORDER BY o.number, t.id`,
    [station],
  )).rows));
}

export async function getTicket(pool: Db, tenantId: string, id: string): Promise<TicketRow | undefined> {
  return withTenant(pool, tenantId, async client => (await ticketViews(client, (await client.query(`${TICKET_SELECT} WHERE t.id = $1`, [id])).rows))[0]);
}

export async function updateTicketStatus(pool: Db, tenantId: string, id: string, status: string) {
  await withTenant(pool, tenantId, client => client.query('UPDATE kds_tickets SET status = $1 WHERE id = $2', [status, id]));
}

export async function allTicketsReady(pool: Db, tenantId: string, orderId: string): Promise<boolean> {
  return withTenant(pool, tenantId, async client =>
    (await client.query(`SELECT 1 FROM kds_tickets WHERE order_id = $1 AND status <> 'ready' LIMIT 1`, [orderId])).rows.length === 0);
}

// Keeps tickets in step when an order is moved on from the till instead of the kitchen screen.
export async function advanceTickets(pool: Db, tenantId: string, orderId: string, status: 'preparing' | 'ready') {
  await withTenant(pool, tenantId, client => client.query(
    `UPDATE kds_tickets SET status = $2 WHERE order_id = $1 AND (status = 'new' OR $2 = 'ready')`, [orderId, status]));
}
