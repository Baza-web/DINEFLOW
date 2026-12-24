// Tables and reservations. Times are typed and shown as the restaurant's own clock; the database
// keeps exact moments and refuses two live reservations that overlap on one table.
import type pg from 'pg';
import { MINE, overlapAs, withTenant, type Db } from './db.ts';
import * as F from './foundation.ts';
import { resolveGuest, type GuestInput } from './guests-pg.ts';

type Ctx = { user: F.PgUser; tenantId: string };
type Err = { error: string };
export const USUAL_MINUTES = 120;

const LOCAL_START = `(($1::date + $2::time) AT TIME ZONE (SELECT timezone FROM tenants WHERE id = $3))`;
const SELECT = `
  SELECT r.code, r.id, r.outlet_id AS "outletId", r.table_id AS "tableId", t.label AS "table", t.seats, r.party, r.status, r.note,
         json_build_object('id', g.id, 'name', g.name, 'phone', g.phone, 'email', g.email) AS guest,
         to_char(r.starts_at AT TIME ZONE z.timezone, 'YYYY-MM-DD') AS date, to_char(r.starts_at AT TIME ZONE z.timezone, 'HH24:MI') AS time,
         (extract(epoch FROM r.ends_at - r.starts_at) / 60)::int AS minutes,
         COALESCE((SELECT json_agg(json_build_object('id', o.id, 'number', o.number, 'status', o.status, 'totalMinor', o.total_minor) ORDER BY o.number)
                   FROM orders o WHERE o.reservation_id = r.id), '[]') AS orders
  FROM reservations r JOIN dining_tables t ON t.id = r.table_id JOIN guests g ON g.id = r.guest_id JOIN tenants z ON z.id = r.tenant_id`;

export interface Reservation {
  code: string; id: string; outletId: string; tableId: string; table: string; seats: number; party: number; status: 'booked' | 'seated' | 'done' | 'cancelled' | 'no_show'; note: string | null;
  guest: { id: string; name: string; phone: string | null; email: string | null }; date: string; time: string; minutes: number;
  orders: { id: string; number: number; status: string; totalMinor: number }[];
}
const get = async (client: pg.PoolClient, id: string): Promise<Reservation> => (await client.query(`${SELECT} WHERE r.id = $1`, [id])).rows[0];
export const getReservation = (db: Db, tenantId: string, id: string) => withTenant(db, tenantId, client => get(client, id));

export async function outletsWithTables(db: Db, tenantId: string): Promise<string[]> {
  return withTenant(db, tenantId, async client => (await client.query('SELECT DISTINCT outlet_id FROM dining_tables WHERE active')).rows.map(r => r.outlet_id));
}

const OPEN_ORDERS = `(SELECT COUNT(*)::int FROM orders o WHERE o.${MINE} AND o.outlet_id = t.outlet_id AND o.type = 'dine_in' AND lower(o.table_label) = lower(t.label) AND o.status NOT IN ('completed','cancelled'))`;

// The floor as it is now. A table counts as in use when a party is seated at it, or when the till has
// an unfinished dine-in order for it (guests who walked in).
export async function floor(db: Db, tenantId: string, outletId: string) {
  return withTenant(db, tenantId, async client => (await client.query(
    `SELECT t.id, t.label, t.area, t.seats, t.active,
            (SELECT r.id FROM reservations r WHERE r.table_id = t.id AND r.status = 'seated' ORDER BY r.starts_at DESC LIMIT 1) AS "seatedId",
            ${OPEN_ORDERS} AS "openOrders"
     FROM dining_tables t WHERE t.outlet_id = $1 ORDER BY t.area, length(t.label), t.label`, [outletId])).rows);
}

export async function saveTable(db: Db, ctx: Ctx, id: string | null, outletId: string, t: { label: string; area: string; seats: number; active: boolean }): Promise<{ id: string } | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    if (id && !t.active && (await client.query(`SELECT 1 FROM reservations WHERE table_id = $1 AND status IN ('booked','seated') AND ends_at > now()`, [id])).rows[0]) return { error: 'table_has_reservations' };
    const values = [t.label, t.area, t.seats, t.active];
    const r = id
      ? await client.query('UPDATE dining_tables SET label = $1, area = $2, seats = $3, active = $4 WHERE id = $5 RETURNING id', [...values, id])
      : await client.query('INSERT INTO dining_tables (label, area, seats, active, tenant_id, outlet_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [...values, ctx.tenantId, outletId]);
    if (!r.rows[0]) return { error: 'not_found' };
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: id ? 'table.update' : 'table.create', entity: 'table', entityId: r.rows[0].id });
    return { id: r.rows[0].id };
  });
}

export async function listDay(db: Db, tenantId: string, outletId: string | null, date: string): Promise<Reservation[]> {
  return withTenant(db, tenantId, async client => (await client.query(
    `${SELECT} WHERE ($1::uuid IS NULL OR r.outlet_id = $1) AND ((r.starts_at AT TIME ZONE z.timezone)::date = $2 OR (r.status = 'seated' AND $2 = (now() AT TIME ZONE z.timezone)::date))
     ORDER BY r.starts_at, t.label`, [outletId, date])).rows);
}

interface When { date: string; time: string; minutes: number }
async function span(client: pg.PoolClient, tenantId: string, w: When): Promise<{ from: Date; to: Date; past: boolean }> {
  return (await client.query(`SELECT s AS "from", s + $4 * interval '1 minute' AS "to", s < now() - interval '30 minutes' AS past FROM (SELECT ${LOCAL_START} AS s) x`, [w.date, w.time, tenantId, w.minutes])).rows[0];
}
// Smallest first, so big tables stay free for big parties. For a party coming now, a table where
// guests are still sitting is not free, whatever the reservations say.
const freeTables = async (client: pg.PoolClient, q: { outletId: string; from: Date; to: Date; party: number; except?: string }) => (await client.query(
  `SELECT t.id, t.label, t.area, t.seats FROM dining_tables t
   WHERE t.outlet_id = $1 AND t.active AND t.seats >= $4
     AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.table_id = t.id AND r.status IN ('booked','seated') AND r.id IS DISTINCT FROM $5::uuid AND tstzrange(r.starts_at, r.ends_at) && tstzrange($2, $3))
     AND ($2 > now() + interval '15 minutes' OR (${OPEN_ORDERS} = 0 AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.table_id = t.id AND r.status = 'seated' AND r.id IS DISTINCT FROM $5::uuid)))
   ORDER BY t.seats, length(t.label), t.label`, [q.outletId, q.from, q.to, q.party, q.except ?? null])).rows as { id: string; label: string; area: string; seats: number }[];

export async function free(db: Db, tenantId: string, q: When & { outletId: string; party: number }) {
  return withTenant(db, tenantId, async client => freeTables(client, { ...q, ...(await span(client, tenantId, q)) }));
}

export async function reserve(pool: pg.Pool, ctx: Ctx, input: When & { idempotencyKey: string; outletId: string; tableId?: string; party: number; guest: GuestInput; note?: string }): Promise<{ reservation: Reservation; created: boolean } | Err> {
  return overlapAs('table_not_free', withTenant(pool, ctx.tenantId, async client => {
    // Reservations for one outlet queue up here, so each sees the tables the last one took.
    if (!(await client.query('SELECT id FROM outlets WHERE id = $1 FOR UPDATE', [input.outletId])).rows[0]) return { error: 'invalid_outlet' };
    const dup = (await client.query(`SELECT id FROM reservations WHERE ${MINE} AND idempotency_key = $1`, [input.idempotencyKey])).rows[0];
    if (dup) return { reservation: await get(client, dup.id), created: false };
    const at = await span(client, ctx.tenantId, input);
    if (at.past) return { error: 'time_in_past' };
    // A table chosen by hand may be smaller than the party: staff push tables together.
    const table = input.tableId
      ? (await client.query('SELECT id FROM dining_tables WHERE id = $1 AND outlet_id = $2 AND active', [input.tableId, input.outletId])).rows[0]
      : (await freeTables(client, { ...input, ...at }))[0];
    if (!table) return { error: input.tableId ? 'invalid_table' : 'no_table_free' };
    const guestId = await resolveGuest(client, ctx.tenantId, input.guest);
    if (!guestId) return { error: 'invalid_guest' };
    const id = (await client.query(
      `INSERT INTO reservations (tenant_id, outlet_id, table_id, guest_id, party, starts_at, ends_at, note, created_by, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [ctx.tenantId, input.outletId, table.id, guestId, input.party, at.from, at.to, input.note ?? null, ctx.user.id, input.idempotencyKey])).rows[0].id;
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'reservation.create', entity: 'reservation', entityId: id });
    return { reservation: await get(client, id), created: true };
  }));
}

export async function change(pool: pg.Pool, ctx: Ctx, id: string, to: Partial<When> & { tableId?: string; party?: number; note?: string }): Promise<Reservation | Err> {
  return overlapAs('table_not_free', withTenant(pool, ctx.tenantId, async client => {
    const lock = (await client.query('SELECT status FROM reservations WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!lock) return { error: 'not_found' };
    if (lock.status !== 'booked' && lock.status !== 'seated') return { error: 'reservation_closed' };
    const r = await get(client, id);
    const at = await span(client, ctx.tenantId, { date: to.date ?? r.date, time: to.time ?? r.time, minutes: to.minutes ?? r.minutes });
    if (at.past && (to.date !== undefined || to.time !== undefined) && lock.status === 'booked') return { error: 'time_in_past' };
    const tableId = to.tableId ?? r.tableId;
    // The table's row is held so that two parties cannot be moved to it, or seated at it, at once.
    if (!(await client.query('SELECT 1 FROM dining_tables WHERE id = $1 AND outlet_id = $2 AND (active OR id = $3) FOR UPDATE', [tableId, r.outletId, r.tableId])).rows[0]) return { error: 'invalid_table' };
    if (lock.status === 'seated' && tableId !== r.tableId && await inUse(client, tableId, id)) return { error: 'table_occupied' };
    await client.query('UPDATE reservations SET table_id = $2, party = $3, starts_at = $4, ends_at = $5, note = $6 WHERE id = $1', [id, tableId, to.party ?? r.party, at.from, at.to, to.note === undefined ? r.note : to.note || null]);
    // The kitchen and the till go by the table name, so food already ordered follows the party.
    if (tableId !== r.tableId) await client.query(`UPDATE orders SET table_label = (SELECT label FROM dining_tables WHERE id = $2) WHERE reservation_id = $1 AND status NOT IN ('completed','cancelled')`, [id, tableId]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'reservation.change', entity: 'reservation', entityId: id });
    return get(client, id);
  }));
}

const inUse = async (client: pg.PoolClient, tableId: string, except: string) =>
  !!(await client.query(`SELECT 1 FROM reservations WHERE table_id = $1 AND status = 'seated' AND id <> $2`, [tableId, except])).rows[0];

const FROM: Record<string, string> = { seated: 'booked', done: 'seated', cancelled: 'booked', no_show: 'booked' };

export async function move(db: Db, ctx: Ctx, id: string, status: 'seated' | 'done' | 'cancelled' | 'no_show'): Promise<Reservation | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const r = (await client.query('SELECT status, table_id FROM reservations WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!r) return { error: 'not_found' };
    if (r.status === status) return get(client, id);
    if (r.status !== FROM[status]) return { error: 'reservation_closed' };
    if (status === 'seated') {
      await client.query('SELECT 1 FROM dining_tables WHERE id = $1 FOR UPDATE', [r.table_id]);
      if (await inUse(client, r.table_id, id)) return { error: 'table_occupied' };
    }
    if (status === 'done') {
      const owing = (await client.query(
        `SELECT 1 FROM orders o WHERE o.reservation_id = $1 AND o.status NOT IN ('cancelled','completed')
           AND o.total_minor > (SELECT COALESCE(SUM(p.amount_minor), 0) FROM payments p WHERE p.order_id = o.id AND p.status = 'captured')
                             - (SELECT COALESCE(SUM(f.amount_minor), 0) FROM refunds f WHERE f.order_id = o.id) LIMIT 1`, [id])).rows[0];
      if (owing) return { error: 'orders_not_paid' };
    }
    // Leaving early hands the rest of the time back; the row still needs an end after its start.
    await client.query(`UPDATE reservations SET status = $2, ends_at = CASE WHEN $2 = 'done' AND now() > starts_at AND now() < ends_at THEN now() ELSE ends_at END WHERE id = $1`, [id, status]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: `reservation.${status}`, entity: 'reservation', entityId: id });
    return get(client, id);
  });
}
