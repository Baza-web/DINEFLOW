import { randomInt } from 'node:crypto';
import type pg from 'pg';
import { MINE, withPlatform, withTenant, type Db } from './db.ts';
import * as F from './foundation.ts';
import { chargesOn, ratesFor } from './charges.ts';
import { publicMenu, priceLines, ratesAt, totalOf, type LineInput, type NewLine } from './menu-pg.ts';
import { createOrder, getOrder, type OrderRow } from './restaurant-pg.ts';

export type QrMode = 'off' | 'menu' | 'order';
type Ctx = { user: F.PgUser; tenantId: string };
type Err = { error: string };
// Nobody waits longer than this for a reply, and food made later than this has no one to eat it.
const WAIT = `interval '30 minutes'`;
const PARTY = `(SELECT r.id FROM reservations r WHERE r.table_id = c.table_id AND r.outlet_id = c.outlet_id AND r.status = 'seated')`;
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
         WHERE NOT EXISTS (SELECT 1 FROM qr_codes c WHERE c.outlet_id = $1 AND c.table_id IS NOT DISTINCT FROM p.table_id)`, [outletId])).rows;
      for (const m of missing) await client.query('INSERT INTO qr_codes (tenant_id, outlet_id, table_id, code) VALUES ($1,$2,$3,$4) ON CONFLICT (outlet_id, table_id) DO NOTHING', [tenantId, outletId, m.table_id, newCode()]);
    }
    const codes = (await client.query(
      `SELECT c.id, c.code, c.table_id AS "tableId", d.label AS "table", d.area FROM qr_codes c LEFT JOIN dining_tables d ON d.id = c.table_id
       WHERE c.outlet_id = $1 AND (d.id IS NULL OR d.active) ORDER BY d.area NULLS FIRST, length(d.label), d.label`, [outletId])).rows;
    return { mode: outlet.qr_mode, codes };
  });
}

export async function setMode(db: Db, ctx: Ctx, outletId: string, mode: QrMode) {
  return withTenant(db, ctx.tenantId, async client => {
    const r = await client.query('UPDATE outlets SET qr_mode = $2 WHERE id = $1 RETURNING id', [outletId, mode]);
    if (!r.rows[0]) return { error: 'not_found' };
    if (mode !== 'order') await turnAway(client, 'q.outlet_id = $1', outletId, 'Orders from phones have been switched off. Please ask our staff.');
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: `qr.${mode}`, entity: 'outlet', entityId: outletId });
    return codesOf(client, ctx.tenantId, outletId);
  });
}

// Otherwise the guest would wait for an answer that is no longer coming.
const turnAway = (client: pg.PoolClient, which: string, id: string, reason: string) =>
  client.query(`UPDATE qr_orders q SET status = 'declined', reason = $2, decided_at = now() WHERE q.${MINE} AND ${which} AND q.status = 'waiting'`, [id, reason]);

// The old code stops working at once, for when a photo of it is being misused.
export async function renewCode(db: Db, ctx: Ctx, id: string): Promise<{ code: string } | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const r = await client.query('UPDATE qr_codes SET code = $2 WHERE id = $1 RETURNING code', [id, newCode()]);
    if (!r.rows[0]) return { error: 'not_found' };
    await turnAway(client, 'q.code_id = $1', id, 'This code has been replaced. Please scan the new one or ask our staff.');
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'qr.renew', entity: 'qr_code', entityId: id });
    return r.rows[0];
  });
}

export async function waiting(db: Db, tenantId: string) {
  return withTenant(db, tenantId, async client => (await client.query(
    `SELECT q.id, q.outlet_id AS "outletId", d.label AS "tableLabel", q.guest_name AS "guestName", q.note, q.lines, q.total_minor::float8 AS "totalMinor", q.subtotal_minor::float8 AS "subtotalMinor", floor(extract(epoch FROM q.created_at) * 1000)::float8 AS "createdAt"
     FROM qr_orders q JOIN qr_codes c ON c.id = q.code_id LEFT JOIN dining_tables d ON d.id = c.table_id WHERE q.${MINE} AND ${WAITING} ORDER BY q.created_at LIMIT 1000`)).rows);
}

// Accepting makes the order, at today's menu: if that no longer gives what the guest was shown, it is
// refused, and the guest has to be asked.
export async function accept(db: Db, ctx: Ctx, id: string): Promise<OrderRow | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const q = (await client.query(
      `SELECT q.*, ${WAITING} AS open, c.table_id, d.label, ${PARTY} AS party FROM qr_orders q JOIN qr_codes c ON c.id = q.code_id LEFT JOIN dining_tables d ON d.id = c.table_id WHERE q.id = $1 FOR UPDATE OF q`, [id])).rows[0];
    if (!q) return { error: 'not_found' };
    if (q.order_id) return (await getOrder(client, ctx.tenantId, q.order_id))!;
    if (!q.open) return { error: 'guest_order_gone' };
    // It must not end up on the bill of whoever sits there next.
    if (q.reservation_id && q.reservation_id !== q.party) return { error: 'guest_party_left' };
    const order = await createOrder(client, ctx, {
      idempotencyKey: `qr:${id}`, outletId: q.outlet_id, type: typeAt(!!q.table_id), items: q.items, tableLabel: q.label ?? undefined, reservationId: q.party ?? undefined,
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
export interface Place { codeId: string; tenantId: string; outletId: string; business: string; outlet: string; table: string | null; currency: string; mode: QrMode }
// The one lookup across tenants. Everything after it runs inside the tenant the code belongs to.
export async function placeOf(pool: pg.Pool, code: string): Promise<Place | undefined> {
  return withPlatform(pool, async client => (await client.query(
    `SELECT c.id AS "codeId", c.tenant_id AS "tenantId", c.outlet_id AS "outletId", t.name AS business, o.name AS outlet, d.label AS "table", t.currency, o.qr_mode AS mode
     FROM qr_codes c JOIN outlets o ON o.id = c.outlet_id JOIN tenants t ON t.id = c.tenant_id JOIN subscriptions s ON s.tenant_id = t.id
     JOIN plan_modules m ON m.plan_id = s.plan_id AND m.module = 'pos' LEFT JOIN dining_tables d ON d.id = c.table_id
     WHERE c.code = $1 AND o.qr_mode <> 'off' AND (d.id IS NULL OR d.active) AND t.status = ANY($2) AND s.status = ANY($2)`, [code, [...F.ACTIVE_STATUSES]])).rows[0]);
}

export const menuFor = (pool: Db, p: Place) => withTenant(pool, p.tenantId, async client => ({ ...await publicMenu(client), rates: await ratesHere(client, p) }));
const typeAt = (atTable: boolean) => (atTable ? 'dine_in' : 'takeaway');
const ratesHere = async (client: pg.PoolClient, p: Place) => ratesFor((await ratesAt(client, p.outletId))[p.outletId]!, typeAt(!!p.table));

const VIEW = `SELECT q.id, CASE WHEN q.status = 'waiting' AND q.created_at <= now() - ${WAIT} THEN 'expired' ELSE q.status END AS status, q.reason, q.total_minor::float8 AS "totalMinor", q.subtotal_minor::float8 AS "subtotalMinor", q.lines, q.order_id, EXISTS (SELECT 1 FROM qr_codes c WHERE c.id = q.code_id AND c.table_id IS NOT NULL) AS "atTable", floor(extract(epoch FROM q.created_at) * 1000)::float8 AS "createdAt" FROM qr_orders q`;
async function guestView(client: pg.PoolClient, tenantId: string, row: any) {
  if (!row) return undefined;
  const { order_id, ...q } = row, o = order_id && await getOrder(client, tenantId, order_id);
  return { ...q, order: o ? { number: o.number, status: o.status, totalMinor: o.totalMinor, serviceMinor: o.serviceMinor, serviceBp: o.serviceBp, taxes: o.taxes, taxIncluded: o.taxIncluded, subtotalMinor: o.subtotalMinor, discountMinor: o.discountMinor, discountReason: null, paid: o.paidMinor >= o.totalMinor } : null };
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
    if (p.mode !== 'order') return { error: 'ordering_closed' };
    const n = (await client.query(`SELECT count(*)::int AS n FROM qr_orders q WHERE q.code_id = $1 AND ${WAITING}`, [p.codeId])).rows[0].n;
    if (n >= (p.table ? 5 : 40)) return { error: 'too_many_waiting' };
    const lines = await priceLines(client, input.items);
    if ('error' in lines) return { error: 'menu_changed' };
    const subtotalMinor = totalOf(lines);
    if (chargesOn(subtotalMinor, await ratesHere(client, p)).totalMinor !== input.totalMinor) return { error: 'menu_changed' };
    if (tooMany()) return { error: 'too_many_attempts' };
    const r = await client.query(
      `INSERT INTO qr_orders (tenant_id, code_id, outlet_id, idempotency_key, guest_name, note, items, lines, total_minor, subtotal_minor, reservation_id) SELECT $1,c.id,$3,$4,$5,$6,$7,$8,$9,$10,${PARTY} FROM qr_codes c WHERE c.id = $2 RETURNING id`,
      [p.tenantId, p.codeId, p.outletId, input.idempotencyKey, input.guestName ?? null, input.note ?? null, JSON.stringify(input.items), JSON.stringify(lines.map(shown)), input.totalMinor, subtotalMinor]);
    return { order: await guestView(client, p.tenantId, (await client.query(`${VIEW} WHERE q.id = $1`, [r.rows[0].id])).rows[0]), created: true };
  });
}
