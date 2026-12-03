// Postgres-backed menu/orders/KDS-tickets/payments. Mirrors the in-memory Store's
// equivalent behaviour exactly (integer minor-unit pricing, price snapshots on order
// lines, idempotency keys, order status history, one ticket per station, payment capture
// rules) - see restaurant.ts for the route handlers and business-transition logic that
// call into this module, and docs/ARCHITECTURE.md for what's wired up.
import type pg from 'pg';
import { withTenant } from './db.ts';
import * as F from './foundation.ts';

export interface MenuItemRow { id: string; tenantId: string; name: string; station: string; available: boolean; priceMinor: number; prices: { priceMinor: number; at: number }[] }
export interface OrderLineRow { itemId: string; name: string; unitPriceMinor: number; qty: number; station: string }
export interface OrderRow {
  id: string; tenantId: string; number: number; outletId: string; type: string; idempotencyKey: string;
  lines: OrderLineRow[]; totalMinor: number; status: string; consumed: boolean; costMinor: number | null;
  history: { status: string; by: string; at: number }[];
}
export interface TicketRow { id: string; tenantId: string; orderId: string; station: string; status: string; lines: OrderLineRow[] }
export interface PaymentRow { id: string; tenantId: string; orderId: string; method: string; amountMinor: number; status: 'pending' | 'captured'; idempotencyKey: string }

const toLine = (r: { item_id: string; name: string; unit_price_minor: string; qty: number; station: string }): OrderLineRow =>
  ({ itemId: r.item_id, name: r.name, unitPriceMinor: Number(r.unit_price_minor), qty: r.qty, station: r.station });

// ---------- Menu ----------
export async function listMenuItems(pool: pg.Pool, tenantId: string): Promise<MenuItemRow[]> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      `SELECT m.id, m.tenant_id AS "tenantId", m.name, m.station, m.available,
              COALESCE(
                json_agg(json_build_object('priceMinor', p.price_minor, 'at', floor(extract(epoch FROM p.at) * 1000)) ORDER BY p.at, p.id)
                FILTER (WHERE p.id IS NOT NULL), '[]'
              ) AS prices
       FROM menu_items m LEFT JOIN menu_item_prices p ON p.menu_item_id = m.id
       GROUP BY m.id ORDER BY m.name`,
    );
    return r.rows.map((row: { prices: { priceMinor: number; at: number }[] }) => ({ ...row, priceMinor: row.prices.at(-1)!.priceMinor }));
  });
}

export async function createMenuItem(pool: pg.Pool, ctx: { user: F.PgUser; tenantId: string }, input: { name: string; station: string; priceMinor: number }): Promise<MenuItemRow> {
  return withTenant(pool, ctx.tenantId, async client => {
    const m = await client.query(
      'INSERT INTO menu_items (tenant_id, name, station) VALUES ($1,$2,$3) RETURNING id, tenant_id AS "tenantId", name, station, available',
      [ctx.tenantId, input.name, input.station],
    );
    const p = await client.query('INSERT INTO menu_item_prices (menu_item_id, price_minor) VALUES ($1,$2) RETURNING price_minor, floor(extract(epoch FROM at) * 1000) AS at', [m.rows[0].id, input.priceMinor]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'menu.item.create', entity: 'menu_item', entityId: m.rows[0].id });
    const prices = [{ priceMinor: Number(p.rows[0].price_minor), at: Number(p.rows[0].at) }];
    return { ...m.rows[0], prices, priceMinor: prices[0].priceMinor };
  });
}

export async function setMenuItemPrice(pool: pg.Pool, ctx: { user: F.PgUser; tenantId: string }, itemId: string, priceMinor: number): Promise<MenuItemRow | undefined> {
  return withTenant(pool, ctx.tenantId, async client => {
    const m = await client.query('SELECT id, tenant_id AS "tenantId", name, station, available FROM menu_items WHERE id = $1', [itemId]);
    if (!m.rows[0]) return undefined;
    await client.query('INSERT INTO menu_item_prices (menu_item_id, price_minor) VALUES ($1,$2)', [itemId, priceMinor]); // history kept; existing orders keep their snapshot
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'menu.item.price', entity: 'menu_item', entityId: itemId });
    const p = await client.query('SELECT price_minor, floor(extract(epoch FROM at) * 1000) AS at FROM menu_item_prices WHERE menu_item_id = $1 ORDER BY at, id', [itemId]);
    const prices = p.rows.map((row: { price_minor: string; at: string }) => ({ priceMinor: Number(row.price_minor), at: Number(row.at) }));
    return { ...m.rows[0], prices, priceMinor: prices.at(-1)!.priceMinor };
  });
}

// Internal: current price/station/availability for one item, read inside an open transaction.
async function currentMenuItem(client: pg.PoolClient, id: string): Promise<{ id: string; name: string; station: string; available: boolean; priceMinor: number } | undefined> {
  const r = await client.query(
    `SELECT m.id, m.name, m.station, m.available, p.price_minor
     FROM menu_items m JOIN menu_item_prices p ON p.menu_item_id = m.id
     WHERE m.id = $1 ORDER BY p.at DESC, p.id DESC LIMIT 1`,
    [id],
  );
  return r.rows[0] && { ...r.rows[0], priceMinor: Number(r.rows[0].price_minor) };
}

// Existence check only (ignores availability/price) - used by inventory.ts's recipe routes.
export async function menuItemExists(pool: pg.Pool, tenantId: string, id: string): Promise<boolean> {
  return withTenant(pool, tenantId, async client => (await client.query('SELECT 1 FROM menu_items WHERE id = $1', [id])).rows.length > 0);
}

// ---------- Orders ----------
function buildOrderView(row: { id: string; tenant_id: string; number: string; outlet_id: string; type: string; idempotency_key: string; total_minor: string; status: string; consumed: boolean; cost_minor: string | null }, lines: OrderLineRow[], history: { status: string; by: string; at: number }[], paidMinor: number): OrderRow & { paidMinor: number } {
  return {
    id: row.id, tenantId: row.tenant_id, number: Number(row.number), outletId: row.outlet_id, type: row.type,
    idempotencyKey: row.idempotency_key, totalMinor: Number(row.total_minor), status: row.status, consumed: row.consumed,
    costMinor: row.cost_minor === null ? null : Number(row.cost_minor), lines, history, paidMinor,
  };
}

async function linesFor(client: pg.PoolClient, orderId: string): Promise<OrderLineRow[]> {
  const r = await client.query('SELECT item_id, name, unit_price_minor, qty, station FROM order_lines WHERE order_id = $1 ORDER BY id', [orderId]);
  return r.rows.map(toLine);
}
async function historyFor(client: pg.PoolClient, orderId: string): Promise<{ status: string; by: string; at: number }[]> {
  const r = await client.query('SELECT status, by, floor(extract(epoch FROM at) * 1000) AS at FROM order_status_history WHERE order_id = $1 ORDER BY id', [orderId]);
  return r.rows.map((row: { status: string; by: string; at: string }) => ({ status: row.status, by: row.by, at: Number(row.at) }));
}
async function paidMinorFor(client: pg.PoolClient, orderId: string): Promise<number> {
  const r = await client.query(`SELECT COALESCE(sum(amount_minor), 0) AS paid FROM payments WHERE order_id = $1 AND status = 'captured'`, [orderId]);
  return Number(r.rows[0].paid);
}

export async function findOrderByIdempotencyKey(pool: pg.Pool, tenantId: string, key: string) {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT * FROM orders WHERE idempotency_key = $1', [key]);
    if (!r.rows[0]) return undefined;
    return buildOrderView(r.rows[0], await linesFor(client, r.rows[0].id), await historyFor(client, r.rows[0].id), await paidMinorFor(client, r.rows[0].id));
  });
}

export async function getOrder(pool: pg.Pool, tenantId: string, id: string) {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT * FROM orders WHERE id = $1', [id]);
    if (!r.rows[0]) return undefined;
    return buildOrderView(r.rows[0], await linesFor(client, id), await historyFor(client, id), await paidMinorFor(client, id));
  });
}

export async function listOrders(pool: pg.Pool, tenantId: string) {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT * FROM orders ORDER BY number');
    const out = [];
    for (const row of r.rows) out.push(buildOrderView(row, await linesFor(client, row.id), await historyFor(client, row.id), await paidMinorFor(client, row.id)));
    return out;
  });
}

export async function createOrder(
  pool: pg.Pool,
  ctx: { user: F.PgUser; tenantId: string },
  input: { idempotencyKey: string; outletId: string; type: string; items: { itemId: string; qty: number }[] },
): Promise<(OrderRow & { paidMinor: number }) | { error: 'invalid_outlet' | 'invalid_item' }> {
  return withTenant(pool, ctx.tenantId, async client => {
    const outlet = await client.query('SELECT id FROM outlets WHERE id = $1', [input.outletId]);
    if (!outlet.rows[0]) return { error: 'invalid_outlet' as const };

    const lines: OrderLineRow[] = [];
    for (const raw of input.items) {
      const item = await currentMenuItem(client, raw.itemId);
      if (!item || !item.available) return { error: 'invalid_item' as const };
      lines.push({ itemId: item.id, name: item.name, unitPriceMinor: item.priceMinor, qty: raw.qty, station: item.station });
    }
    const totalMinor = lines.reduce((s, l) => s + l.unitPriceMinor * l.qty, 0);

    const seq = await client.query(
      `INSERT INTO order_number_seq (tenant_id, next_number) VALUES ($1, 2)
       ON CONFLICT (tenant_id) DO UPDATE SET next_number = order_number_seq.next_number + 1
       RETURNING next_number - 1 AS number`,
      [ctx.tenantId],
    );
    const number = Number(seq.rows[0].number);

    const o = await client.query(
      `INSERT INTO orders (tenant_id, number, outlet_id, type, idempotency_key, total_minor, status)
       VALUES ($1,$2,$3,$4,$5,$6,'new') RETURNING *`,
      [ctx.tenantId, number, input.outletId, input.type, input.idempotencyKey, totalMinor],
    );
    const orderId = o.rows[0].id;

    // Group lines by station, preserving first-seen order (matches the in-memory
    // `new Set(lines.map(l => l.station))` iteration order) - one ticket per station.
    const byStation = new Map<string, OrderLineRow[]>();
    for (const l of lines) { const g = byStation.get(l.station) ?? []; g.push(l); byStation.set(l.station, g); }
    for (const [station, group] of byStation) {
      const t = await client.query(`INSERT INTO kds_tickets (tenant_id, order_id, station, status) VALUES ($1,$2,$3,'new') RETURNING id`, [ctx.tenantId, orderId, station]);
      for (const l of group) {
        await client.query(
          'INSERT INTO order_lines (order_id, ticket_id, item_id, name, unit_price_minor, qty, station) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [orderId, t.rows[0].id, l.itemId, l.name, l.unitPriceMinor, l.qty, l.station],
        );
      }
    }
    await client.query('INSERT INTO order_status_history (order_id, status, by) VALUES ($1,$2,$3)', [orderId, 'new', ctx.user.id]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'order.create', entity: 'order', entityId: orderId });

    return buildOrderView(o.rows[0], await linesFor(client, orderId), await historyFor(client, orderId), 0);
  });
}

// Atomically claims the right to consume this order's recipe ingredients: flips
// `consumed` from false to true in one UPDATE and reports whether THIS call won that
// race, so two concurrent requests (the direct order-status route and the KDS ticket
// route can both trigger a new->preparing transition) can never both deduct stock for
// the same order. Mirrors the in-memory version's `order.consumed = true` being set
// synchronously before any `await`, which made it effectively atomic for free.
export async function tryClaimConsumption(pool: pg.Pool, tenantId: string, orderId: string): Promise<{ outletId: string; lines: OrderLineRow[] } | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(`UPDATE orders SET consumed = true WHERE id = $1 AND NOT consumed RETURNING outlet_id`, [orderId]);
    if (!r.rows[0]) return undefined;
    return { outletId: r.rows[0].outlet_id, lines: await linesFor(client, orderId) };
  });
}

export async function appendOrderStatus(pool: pg.Pool, tenantId: string, orderId: string, status: string, by: string) {
  await withTenant(pool, tenantId, async client => {
    await client.query('UPDATE orders SET status = $1 WHERE id = $2', [status, orderId]);
    await client.query('INSERT INTO order_status_history (order_id, status, by) VALUES ($1,$2,$3)', [orderId, status, by]);
  });
}

export async function setOrderCost(pool: pg.Pool, tenantId: string, orderId: string, costMinor: number) {
  await withTenant(pool, tenantId, client => client.query('UPDATE orders SET cost_minor = $1 WHERE id = $2', [costMinor, orderId]));
}

// For inventory.ts's food-cost report: consumed, non-cancelled orders only.
export async function consumedOrdersForFoodCost(pool: pg.Pool, tenantId: string): Promise<{ totalMinor: number; costMinor: number; lines: { itemId: string; name: string }[] }[]> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(`SELECT id, total_minor, cost_minor FROM orders WHERE consumed AND status <> 'cancelled'`);
    const out = [];
    for (const row of r.rows) {
      const lines = await client.query('SELECT item_id, name FROM order_lines WHERE order_id = $1', [row.id]);
      out.push({ totalMinor: Number(row.total_minor), costMinor: Number(row.cost_minor ?? 0), lines: lines.rows.map((l: { item_id: string; name: string }) => ({ itemId: l.item_id, name: l.name })) });
    }
    return out;
  });
}

// ---------- Payments ----------
export async function findPaymentByIdempotencyKey(pool: pg.Pool, tenantId: string, key: string): Promise<PaymentRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT id, tenant_id AS "tenantId", order_id AS "orderId", method, amount_minor AS "amountMinor", status, idempotency_key AS "idempotencyKey" FROM payments WHERE idempotency_key = $1', [key]);
    return r.rows[0] && { ...r.rows[0], amountMinor: Number(r.rows[0].amountMinor) };
  });
}

export async function committedMinorFor(pool: pg.Pool, tenantId: string, orderId: string): Promise<number> {
  return withTenant(pool, tenantId, async client => Number((await client.query('SELECT COALESCE(sum(amount_minor), 0) AS sum FROM payments WHERE order_id = $1', [orderId])).rows[0].sum));
}

export async function createPayment(pool: pg.Pool, ctx: { user: F.PgUser; tenantId: string }, input: { orderId: string; method: string; amountMinor: number; idempotencyKey: string; status: 'pending' | 'captured' }): Promise<PaymentRow> {
  return withTenant(pool, ctx.tenantId, async client => {
    const r = await client.query(
      `INSERT INTO payments (tenant_id, order_id, method, amount_minor, status, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING id, tenant_id AS "tenantId", order_id AS "orderId", method, amount_minor AS "amountMinor", status, idempotency_key AS "idempotencyKey"`,
      [ctx.tenantId, input.orderId, input.method, input.amountMinor, input.status, input.idempotencyKey],
    );
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'payment.create', entity: 'payment', entityId: r.rows[0].id });
    return { ...r.rows[0], amountMinor: Number(r.rows[0].amountMinor) };
  });
}

export async function getPayment(pool: pg.Pool, tenantId: string, id: string): Promise<PaymentRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT id, tenant_id AS "tenantId", order_id AS "orderId", method, amount_minor AS "amountMinor", status, idempotency_key AS "idempotencyKey" FROM payments WHERE id = $1', [id]);
    return r.rows[0] && { ...r.rows[0], amountMinor: Number(r.rows[0].amountMinor) };
  });
}

export async function verifyPayment(pool: pg.Pool, ctx: { user: F.PgUser; tenantId: string }, id: string): Promise<PaymentRow | undefined> {
  return withTenant(pool, ctx.tenantId, async client => {
    const existing = await client.query('SELECT status FROM payments WHERE id = $1', [id]);
    if (!existing.rows[0]) return undefined;
    await client.query(`UPDATE payments SET status = 'captured' WHERE id = $1`, [id]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'payment.verify', entity: 'payment', entityId: id });
    const r = await client.query('SELECT id, tenant_id AS "tenantId", order_id AS "orderId", method, amount_minor AS "amountMinor", status, idempotency_key AS "idempotencyKey" FROM payments WHERE id = $1', [id]);
    return { ...r.rows[0], amountMinor: Number(r.rows[0].amountMinor) };
  });
}

// ---------- KDS tickets ----------
export async function listTickets(pool: pg.Pool, tenantId: string, station: string | null): Promise<TicketRow[]> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      `SELECT id, tenant_id AS "tenantId", order_id AS "orderId", station, status FROM kds_tickets
       WHERE status <> 'ready' AND ($1::text IS NULL OR station = $1) ORDER BY id`,
      [station],
    );
    const out: TicketRow[] = [];
    for (const row of r.rows) {
      const lines = await client.query('SELECT item_id, name, unit_price_minor, qty, station FROM order_lines WHERE ticket_id = $1 ORDER BY id', [row.id]);
      out.push({ ...row, lines: lines.rows.map(toLine) });
    }
    return out;
  });
}

export async function getTicket(pool: pg.Pool, tenantId: string, id: string): Promise<(TicketRow & { orderStatus: string }) | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      `SELECT t.id, t.tenant_id AS "tenantId", t.order_id AS "orderId", t.station, t.status, o.status AS "orderStatus"
       FROM kds_tickets t JOIN orders o ON o.id = t.order_id WHERE t.id = $1`,
      [id],
    );
    if (!r.rows[0]) return undefined;
    const lines = await client.query('SELECT item_id, name, unit_price_minor, qty, station FROM order_lines WHERE ticket_id = $1 ORDER BY id', [id]);
    return { ...r.rows[0], lines: lines.rows.map(toLine) };
  });
}

export async function updateTicketStatus(pool: pg.Pool, tenantId: string, id: string, status: string) {
  await withTenant(pool, tenantId, client => client.query('UPDATE kds_tickets SET status = $1 WHERE id = $2', [status, id]));
}

// All tickets for the same order, to check "every sibling ticket is ready".
export async function ticketsForOrder(pool: pg.Pool, tenantId: string, orderId: string): Promise<{ id: string; station: string; status: string }[]> {
  return withTenant(pool, tenantId, async client =>
    (await client.query('SELECT id, station, status FROM kds_tickets WHERE order_id = $1', [orderId])).rows);
}
