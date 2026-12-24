import { randomInt } from 'node:crypto';
import type pg from 'pg';
import { MINE, withPlatform, withTenant, type Db } from './db.ts';
import * as F from './foundation.ts';
import { chargesOn, NO_CHARGES, ratesFor } from './charges.ts';
import { publicMenu, priceLines, ratesAt, totalOf, type LineInput, type NewLine } from './menu-pg.ts';
import { getReservation } from './dining-pg.ts';
import { getBooking } from './hotel-pg.ts';
import { createOrder, getOrder, type OrderRow } from './restaurant-pg.ts';

export type QrMode = 'off' | 'menu' | 'order';
type Ctx = { user: F.PgUser; tenantId: string };
type Err = { error: string };
// Nobody waits longer than this for a reply, and food made later than this has no one to eat it.
const WAIT = `interval '30 minutes'`;
const PARTY = `(SELECT r.id FROM reservations r WHERE r.table_id = c.table_id AND r.outlet_id = c.outlet_id AND r.status = 'seated')`;
const STAY = `(SELECT b.id FROM bookings b WHERE b.room_id = c.room_id AND b.status = 'in_house')`;
const WAITING = `q.status = 'waiting' AND q.created_at > now() - ${WAIT}`;

// Printed and typed by hand at times, so without letters and digits that look alike. 60 bits.
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from({ length: 12 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
export const isCode = (v: string) => /^[A-HJ-NP-Z2-9]{12}$/.test(v);

// ---------- For staff ----------
export interface QrCode { id: string; code: string; tableId: string | null; table: string | null; area: string | null }
// Tables added since the last look get their code here.
export async function codesOf(db: Db, tenantId: string, outletId: string): Promise<{ mode: QrMode; codes: QrCode[] } | Err> {
  return withTenant(db, tenantId, async client => {
    const outlet = (await client.query('SELECT qr_mode FROM outlets WHERE id = $1', [outletId])).rows[0];
    if (!outlet) return { error: 'not_found' };
    if (outlet.qr_mode !== 'off') {
      const missing = (await client.query(
        `SELECT p.table_id FROM (SELECT NULL::uuid AS table_id UNION ALL SELECT id FROM dining_tables WHERE outlet_id = $1 AND active) p
         WHERE NOT EXISTS (SELECT 1 FROM qr_codes c WHERE c.outlet_id = $1 AND c.room_id IS NULL AND c.table_id IS NOT DISTINCT FROM p.table_id)`, [outletId])).rows;
      for (const m of missing) await client.query('INSERT INTO qr_codes (tenant_id, outlet_id, table_id, code) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [tenantId, outletId, m.table_id, newCode()]);
    }
    const codes = (await client.query(
      `SELECT c.id, c.code, c.table_id AS "tableId", d.label AS "table", d.area FROM qr_codes c LEFT JOIN dining_tables d ON d.id = c.table_id
       WHERE c.outlet_id = $1 AND c.room_id IS NULL AND (d.id IS NULL OR d.active) ORDER BY d.area NULLS FIRST, length(d.label), d.label`, [outletId])).rows;
    return { mode: outlet.qr_mode, codes };
  });
}

export async function setMode(db: Db, ctx: Ctx, outletId: string, mode: QrMode) {
  return withTenant(db, ctx.tenantId, async client => {
    const r = await client.query('UPDATE outlets SET qr_mode = $2 WHERE id = $1 RETURNING id', [outletId, mode]);
    if (!r.rows[0]) return { error: 'not_found' };
    if (mode !== 'order') await turnAway(client, 'q.outlet_id = $1 AND q.booking_id IS NULL', outletId, 'Orders from phones have been switched off. Please ask our staff.');
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: `qr.${mode}`, entity: 'outlet', entityId: outletId });
    return codesOf(client, ctx.tenantId, outletId);
  });
}

// Otherwise the guest would wait for an answer that is no longer coming.
const turnAway = (client: pg.PoolClient, which: string, id: string, reason: string) =>
  client.query(`UPDATE qr_orders q SET status = 'declined', reason = $2, decided_at = now() WHERE q.${MINE} AND ${which} AND q.status = 'waiting'`, [id, reason]);

// The old code stops working at once, for when a photo of it is being misused.
export async function renewCode(db: Db, ctx: Ctx, id: string, roomsOnly: boolean): Promise<{ code: string } | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const r = await client.query('UPDATE qr_codes SET code = $2 WHERE id = $1 AND (room_id IS NOT NULL OR NOT $3) RETURNING code', [id, newCode(), roomsOnly]);
    if (!r.rows[0]) return { error: 'not_found' };
    await turnAway(client, 'q.code_id = $1', id, 'This code has been replaced. Please scan the new one or ask our staff.');
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'qr.renew', entity: 'qr_code', entityId: id });
    return r.rows[0];
  });
}

export async function waiting(db: Db, tenantId: string) {
  return withTenant(db, tenantId, async client => (await client.query(
    `SELECT q.id, q.outlet_id AS "outletId", d.label AS "tableLabel", q.booking_id IS NOT NULL AS room, q.guest_name AS "guestName", q.note, q.lines, q.total_minor::float8 AS "totalMinor", q.subtotal_minor::float8 AS "subtotalMinor", floor(extract(epoch FROM q.created_at) * 1000)::float8 AS "createdAt"
     FROM qr_orders q JOIN qr_codes c ON c.id = q.code_id LEFT JOIN dining_tables d ON d.id = c.table_id WHERE q.${MINE} AND ${WAITING} ORDER BY q.created_at LIMIT 1000`)).rows);
}

// Accepting makes the order, at today's menu: if that no longer gives what the guest was shown, it is
// refused, and the guest has to be asked.
export async function accept(db: Db, ctx: Ctx, id: string): Promise<OrderRow | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const q = (await client.query(
      `SELECT q.*, ${WAITING} AS open, c.table_id, d.label, ${PARTY} AS party, ${STAY} AS stay FROM qr_orders q JOIN qr_codes c ON c.id = q.code_id LEFT JOIN dining_tables d ON d.id = c.table_id WHERE q.id = $1 FOR UPDATE OF q`, [id])).rows[0];
    if (!q) return { error: 'not_found' };
    if (q.order_id) return (await getOrder(client, ctx.tenantId, q.order_id))!;
    if (!q.open) return { error: 'guest_order_gone' };
    // It must not end up on the bill of whoever sits there next.
    if ((q.reservation_id && q.reservation_id !== q.party) || (q.booking_id && q.booking_id !== q.stay)) return { error: 'guest_party_left' };
    const order = await createOrder(client, ctx, {
      idempotencyKey: `qr:${id}`, outletId: q.outlet_id, type: typeAt(!!(q.table_id || q.booking_id)), items: q.items, tableLabel: q.label ?? undefined, reservationId: q.party ?? undefined,
      note: q.note ?? undefined, guestName: q.guest_name ?? undefined, totalMinor: Number(q.total_minor),
    });
    if ('error' in order) return { error: 'guest_order_changed' };
    await client.query(`UPDATE qr_orders SET status = 'accepted', order_id = $2, decided_at = now() WHERE id = $1`, [id, order.id]);
    return order;
  });
}

export async function decline(db: Db, ctx: Ctx, id: string, reason: string | undefined): Promise<{ ok: true } | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const r = await client.query(`UPDATE qr_orders q SET status = 'declined', reason = $2, decided_at = now() WHERE id = $1 AND status = 'waiting' RETURNING id`, [id, reason ?? null]);
    if (!r.rows[0]) return { error: 'guest_order_gone' };
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'qr.decline', entity: 'qr_order', entityId: id });
    return { ok: true };
  });
}

// ---------- For guests: no sign-in, only the code ----------
// In a hotel room, `outletId` is the outlet that cooks for it, and `mode` is 'off' when none does.
export interface Place { codeId: string; tenantId: string; outletId: string; business: string; outlet: string; table: string | null; room: string | null; roomId: string | null; bookingId: string | null; currency: string; mode: QrMode }
// The one lookup across tenants. Everything after it runs inside the tenant the code belongs to.
export async function placeOf(pool: pg.Pool, code: string): Promise<Place | undefined> {
  return withPlatform(pool, async client => (await client.query(
    `SELECT c.id AS "codeId", c.tenant_id AS "tenantId", COALESCE(k.id, c.outlet_id) AS "outletId", t.name AS business, o.name AS outlet, d.label AS "table", r.number AS room, c.room_id AS "roomId", ${STAY} AS "bookingId", t.currency,
            CASE WHEN c.room_id IS NULL THEN o.qr_mode WHEN k.id IS NULL THEN 'off' WHEN ${STAY} IS NULL THEN 'menu' ELSE 'order' END AS mode
     FROM qr_codes c JOIN outlets o ON o.id = c.outlet_id JOIN tenants t ON t.id = c.tenant_id JOIN subscriptions s ON s.tenant_id = t.id
     JOIN plan_modules m ON m.plan_id = s.plan_id AND m.module = CASE WHEN c.room_id IS NULL THEN 'pos' ELSE 'hotel' END LEFT JOIN dining_tables d ON d.id = c.table_id LEFT JOIN rooms r ON r.id = c.room_id
     LEFT JOIN outlets k ON c.room_id IS NOT NULL AND k.id = o.room_service_outlet_id AND EXISTS (SELECT 1 FROM plan_modules x WHERE x.plan_id = s.plan_id AND x.module = 'pos')
     WHERE c.code = $1 AND CASE WHEN c.room_id IS NULL THEN o.qr_mode <> 'off' AND (d.id IS NULL OR d.active) ELSE o.room_codes AND r.in_service END AND t.status = ANY($2) AND s.status = ANY($2)`, [code, [...F.ACTIVE_STATUSES]])).rows[0]);
}

export const menuFor = async (pool: Db, p: Place) => p.mode === 'off' ? { items: [], groups: [], rates: NO_CHARGES } : withTenant(pool, p.tenantId, async client => ({ ...await publicMenu(client), rates: await ratesHere(client, p) }));
const typeAt = (served: boolean) => (served ? 'dine_in' : 'takeaway');
const ratesHere = async (client: pg.PoolClient, p: Place) => ratesFor((await ratesAt(client, p.outletId))[p.outletId]!, typeAt(!!(p.table || p.room)));

const VIEW = `SELECT q.id, CASE WHEN q.status = 'waiting' AND q.created_at <= now() - ${WAIT} THEN 'expired' ELSE q.status END AS status, q.reason, q.total_minor::float8 AS "totalMinor", q.subtotal_minor::float8 AS "subtotalMinor", q.lines, q.order_id, EXISTS (SELECT 1 FROM qr_codes c WHERE c.id = q.code_id AND (c.table_id IS NOT NULL OR c.room_id IS NOT NULL)) AS "atTable", floor(extract(epoch FROM q.created_at) * 1000)::float8 AS "createdAt" FROM qr_orders q`;
async function guestView(client: pg.PoolClient, tenantId: string, row: any) {
  if (!row) return undefined;
  const { order_id, ...q } = row, o = order_id && await getOrder(client, tenantId, order_id);
  return { ...q, order: o ? { number: o.number, code: o.code, status: o.status, totalMinor: o.totalMinor, serviceMinor: o.serviceMinor, serviceBp: o.serviceBp, taxes: o.taxes, taxIncluded: o.taxIncluded, subtotalMinor: o.subtotalMinor, discountMinor: o.discountMinor, discountReason: null, paid: o.paidMinor >= o.totalMinor } : null };
}
// By the request's own random id, which only the phone that sent it knows, so a guest can still follow
// an order after the code has been replaced. With `cancel` it is taken back, unless staff were first.
export async function guestOrder(pool: pg.Pool, id: string, cancel: boolean) {
  const tenantId = await withPlatform(pool, async client => (await client.query('SELECT tenant_id FROM qr_orders WHERE id = $1', [id])).rows[0]?.tenant_id as string | undefined);
  return tenantId && withTenant(pool, tenantId, async client => {
    if (cancel) await client.query(`UPDATE qr_orders SET status = 'cancelled', decided_at = now() WHERE id = $1 AND status = 'waiting'`, [id]);
    return guestView(client, tenantId, (await client.query(`${VIEW} WHERE q.id = $1`, [id])).rows[0]);
  });
}

const shown = (l: NewLine): object => ({ ...l, choices: l.choices.map(({ uses: _, ...c }) => c), station: undefined, parts: l.parts.map(shown) });
export async function ask(pool: Db, p: Place, input: { idempotencyKey: string; items: LineInput[]; guestName?: string; note?: string; totalMinor: number }, tooMany: () => boolean) {
  return withTenant(pool, p.tenantId, async client => {
    // One at a time for each code, so the limit below holds.
    await client.query('SELECT 1 FROM qr_codes WHERE id = $1 FOR NO KEY UPDATE', [p.codeId]);
    const before = (await client.query(`${VIEW} WHERE q.code_id = $1 AND q.idempotency_key = $2`, [p.codeId, input.idempotencyKey])).rows[0];
    if (before) return { order: await guestView(client, p.tenantId, before), created: false };
    const stay = p.roomId && (await client.query(`SELECT ${STAY} AS id FROM qr_codes c WHERE c.id = $1`, [p.codeId])).rows[0].id;
    if (p.mode !== 'order' || (p.roomId && !stay)) return { error: 'ordering_closed' };
    const n = (await client.query(`SELECT count(*)::int AS n FROM qr_orders q WHERE q.code_id = $1 AND ${WAITING}`, [p.codeId])).rows[0].n;
    if (n >= (p.table || p.room ? 5 : 40)) return { error: 'too_many_waiting' };
    const lines = await priceLines(client, input.items);
    if ('error' in lines) return { error: 'menu_changed' };
    const subtotalMinor = totalOf(lines);
    if (chargesOn(subtotalMinor, await ratesHere(client, p)).totalMinor !== input.totalMinor) return { error: 'menu_changed' };
    if (tooMany()) return { error: 'too_many_attempts' };
    const r = await client.query(
      `INSERT INTO qr_orders (tenant_id, code_id, outlet_id, idempotency_key, guest_name, note, items, lines, total_minor, subtotal_minor, reservation_id, booking_id) SELECT $1,c.id,$3,$4,$5,$6,$7,$8,$9,$10,${PARTY},$11 FROM qr_codes c WHERE c.id = $2 RETURNING id`,
      [p.tenantId, p.codeId, p.outletId, input.idempotencyKey, p.room ? `Room ${p.room}` : input.guestName ?? null, input.note ?? null, JSON.stringify(input.items), JSON.stringify(lines.map(shown)), input.totalMinor, subtotalMinor, stay]);
    return { order: await guestView(client, p.tenantId, (await client.query(`${VIEW} WHERE q.id = $1`, [r.rows[0].id])).rows[0]), created: true };
  });
}

// ---------- One order, booking or reservation, for whoever holds its code ----------
const DAYS_KEPT = 90;
export async function passOf(pool: pg.Pool, code: string): Promise<object | undefined> {
  const found = await withPlatform(pool, async client => (await client.query(
    `SELECT p.kind, p.id, p.tenant_id AS "tenantId", t.name AS business, t.currency, o.name AS outlet
     FROM (SELECT 'order' AS kind, id, tenant_id, outlet_id FROM orders WHERE code = $1 AND created_at > now() - $3 * interval '1 day'
           UNION ALL SELECT 'booking', id, tenant_id, outlet_id FROM bookings WHERE code = $1 AND departure > current_date - $3::int
           UNION ALL SELECT 'reservation', id, tenant_id, outlet_id FROM reservations WHERE code = $1 AND starts_at > now() - $3 * interval '1 day') p
     JOIN tenants t ON t.id = p.tenant_id JOIN subscriptions s ON s.tenant_id = t.id JOIN outlets o ON o.id = p.outlet_id WHERE t.status = ANY($2) AND s.status = ANY($2)`, [code, [...F.ACTIVE_STATUSES], DAYS_KEPT])).rows[0]);
  if (!found) return undefined;
  const { kind, id, tenantId, business, currency, outlet } = found, head = { kind, business, currency, outlet, code };
  if (kind === 'order') {
    const o = (await getOrder(pool, tenantId, id))!;
    return {
      ...head, number: o.number, type: o.type, table: o.tableLabel, guestName: o.guestName, status: o.status, createdAt: o.createdAt, lines: o.lines.map(({ station: _, ...l }) => l),
      subtotalMinor: o.subtotalMinor, discountMinor: o.discountMinor, discountReason: null, serviceBp: o.serviceBp, serviceMinor: o.serviceMinor, taxes: o.taxes, taxIncluded: o.taxIncluded, totalMinor: o.totalMinor, paid: o.paidMinor >= o.totalMinor,
    };
  }
  if (kind === 'booking') {
    const b = (await getBooking(pool, tenantId, id))!;
    const paidMinor = -b.entries.reduce((s, e) => (e.kind === 'payment' || e.kind === 'refund' ? s + e.amountMinor : s), 0) || 0;
    return {
      ...head, number: b.number, guestName: b.guest.name, guests: b.guestsCount, arrival: b.arrival, departure: b.departure, roomType: b.roomTypeName, status: b.status,
      // Until the guest is in it, the room can still change.
      room: b.status === 'in_house' || b.status === 'checked_out' ? b.roomNumber : null,
      ...(b.status !== 'cancelled' && b.status !== 'no_show' && { totalMinor: b.dueMinor + paidMinor, paidMinor, dueMinor: b.dueMinor }),
    };
  }
  const r = await getReservation(pool, tenantId, id);
  return { ...head, guestName: r.guest.name, party: r.party, date: r.date, time: r.time, status: r.status };
}

// What a code scanned by staff belongs to, in their own business only.
export async function whatIs(db: Db, tenantId: string, code: string) {
  return withTenant(db, tenantId, async client => (await client.query(
    `SELECT CASE WHEN c.room_id IS NOT NULL THEN 'room' WHEN c.table_id IS NOT NULL THEN 'table' ELSE 'counter' END AS kind, c.outlet_id AS "outletId", c.table_id AS "tableId", d.label AS "table",
            c.room_id AS "roomId", r.number AS room, ${STAY} AS "bookingId", ${PARTY} AS "reservationId",
            (SELECT g.name FROM reservations v JOIN guests g ON g.id = v.guest_id WHERE v.id = ${PARTY}) AS "seatedName", NULL::uuid AS id, NULL::text AS date
     FROM qr_codes c LEFT JOIN dining_tables d ON d.id = c.table_id LEFT JOIN rooms r ON r.id = c.room_id WHERE c.code = $1
     UNION ALL SELECT 'order', outlet_id, NULL, NULL, NULL, NULL, NULL, NULL, NULL, id, NULL FROM orders WHERE code = $1
     UNION ALL SELECT 'booking', outlet_id, NULL, NULL, NULL, NULL, NULL, NULL, NULL, id, NULL FROM bookings WHERE code = $1
     UNION ALL SELECT 'reservation', v.outlet_id, NULL, NULL, NULL, NULL, NULL, NULL, NULL, v.id, to_char(v.starts_at AT TIME ZONE t.timezone, 'YYYY-MM-DD') FROM reservations v JOIN tenants t ON t.id = v.tenant_id WHERE v.code = $1`, [code])).rows[0]);
}

// ---------- Hotel rooms ----------
export async function roomCodesOf(db: Db, tenantId: string, outletId: string) {
  return withTenant(db, tenantId, async client => {
    const o = (await client.query('SELECT room_codes AS "on", room_service_outlet_id AS "serviceOutletId" FROM outlets WHERE id = $1', [outletId])).rows[0];
    if (!o) return { error: 'not_found' };
    if (o.on) {
      const missing = (await client.query('SELECT id FROM rooms r WHERE outlet_id = $1 AND in_service AND NOT EXISTS (SELECT 1 FROM qr_codes c WHERE c.room_id = r.id)', [outletId])).rows;
      for (const m of missing) await client.query('INSERT INTO qr_codes (tenant_id, outlet_id, room_id, code) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [tenantId, outletId, m.id, newCode()]);
    }
    const codes = (await client.query(
      `SELECT c.id, c.code, c.room_id AS "roomId", r.number AS room, t.name AS type FROM qr_codes c JOIN rooms r ON r.id = c.room_id JOIN room_types t ON t.id = r.room_type_id
       WHERE r.outlet_id = $1 AND r.in_service ORDER BY length(r.number), r.number`, [outletId])).rows;
    return { ...o, codes };
  });
}

export async function setRoomCodes(db: Db, ctx: Ctx, outletId: string, to: { on: boolean; serviceOutletId: string | null }) {
  return withTenant(db, ctx.tenantId, async client => {
    if (to.serviceOutletId && !(await client.query('SELECT 1 FROM outlets WHERE id = $1', [to.serviceOutletId])).rows[0]) return { error: 'invalid_outlet' };
    const r = await client.query('UPDATE outlets SET room_codes = $2, room_service_outlet_id = $3 WHERE id = $1 RETURNING id', [outletId, to.on, to.serviceOutletId]);
    if (!r.rows[0]) return { error: 'not_found' };
    if (!to.on || !to.serviceOutletId) await turnAway(client, 'q.booking_id IS NOT NULL AND q.code_id IN (SELECT id FROM qr_codes WHERE outlet_id = $1)', outletId, 'Orders from rooms have been switched off. Please ask reception.');
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'qr.rooms', entity: 'outlet', entityId: outletId });
    return roomCodesOf(client, ctx.tenantId, outletId);
  });
}

export const ASKS = new Set(['clean', 'towels', 'toiletries', 'water', 'luggage', 'other']);
const ASK = `SELECT q.id, q.kind, q.note, q.status, floor(extract(epoch FROM q.created_at) * 1000)::float8 AS "createdAt" FROM room_requests q`;
export async function roomAsk(pool: Db, p: Place, input: { idempotencyKey: string; kind: string; note?: string }, tooMany: () => boolean) {
  return withTenant(pool, p.tenantId, async client => {
    await client.query('SELECT 1 FROM qr_codes WHERE id = $1 FOR NO KEY UPDATE', [p.codeId]);
    const before = (await client.query(`${ASK} WHERE q.room_id = $1 AND q.idempotency_key = $2`, [p.roomId, input.idempotencyKey])).rows[0];
    if (before) return { ask: before, created: false };
    const stay = (await client.query(`SELECT ${STAY} AS id FROM qr_codes c WHERE c.id = $1`, [p.codeId])).rows[0].id;
    if (!stay) return { error: 'room_not_occupied' };
    const waiting = (await client.query(`SELECT kind FROM room_requests WHERE room_id = $1 AND booking_id = $2 AND status = 'waiting'`, [p.roomId, stay])).rows;
    if (input.kind !== 'other' && waiting.some(w => w.kind === input.kind)) return { error: 'already_asked' };
    if (waiting.length >= 8) return { error: 'too_many_waiting' };
    if (tooMany()) return { error: 'too_many_attempts' };
    const r = await client.query(
      `INSERT INTO room_requests (tenant_id, outlet_id, room_id, booking_id, idempotency_key, kind, note) SELECT tenant_id, outlet_id, id, $2, $3, $4, $5 FROM rooms WHERE id = $1 RETURNING id`, [p.roomId, stay, input.idempotencyKey, input.kind, input.note ?? null]);
    return { ask: (await client.query(`${ASK} WHERE q.id = $1`, [r.rows[0].id])).rows[0], created: true };
  });
}

// By its own random id, like an order: only the phone that asked knows it.
export async function guestAsk(pool: pg.Pool, id: string, cancel: boolean) {
  const tenantId = await withPlatform(pool, async client => (await client.query('SELECT tenant_id FROM room_requests WHERE id = $1', [id])).rows[0]?.tenant_id as string | undefined);
  return tenantId && withTenant(pool, tenantId, async client => {
    if (cancel) await client.query(`UPDATE room_requests SET status = 'cancelled', done_at = now() WHERE id = $1 AND status = 'waiting'`, [id]);
    return (await client.query(`${ASK} WHERE q.id = $1`, [id])).rows[0];
  });
}

// Once the guest has left there is nobody to do it for.
export async function roomAsks(db: Db, tenantId: string) {
  return withTenant(db, tenantId, async client => (await client.query(
    `SELECT q.id, q.outlet_id AS "outletId", q.room_id AS "roomId", r.number AS room, q.booking_id AS "bookingId", g.name AS "guestName", q.kind, q.note, floor(extract(epoch FROM q.created_at) * 1000)::float8 AS "createdAt"
     FROM room_requests q JOIN rooms r ON r.id = q.room_id JOIN bookings b ON b.id = q.booking_id JOIN guests g ON g.id = b.guest_id
     WHERE q.${MINE} AND q.status = 'waiting' AND b.status = 'in_house' ORDER BY q.created_at LIMIT 500`)).rows);
}

export async function askDone(db: Db, ctx: Ctx, id: string): Promise<{ ok: true } | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const r = await client.query(`UPDATE room_requests SET status = 'done', done_at = now(), done_by = $2 WHERE id = $1 AND status = 'waiting' RETURNING id`, [id, ctx.user.id]);
    if (!r.rows[0]) return { error: (await client.query('SELECT 1 FROM room_requests WHERE id = $1', [id])).rows[0] ? 'already_done' : 'not_found' };
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'room.request_done', entity: 'room_request', entityId: id });
    return { ok: true };
  });
}
