// Rooms, bookings and guest bills. A booking's bill ("folio") is the sum of folio_entries: positive
// means the guest owes money, negative means the hotel holds some of theirs. In the ledger that sum
// sits in 2300 Guest deposits until check-in and in 1150 Guest accounts from then on.
//
// Lock order: order -> booking -> room type -> room -> cash drawer -> stock -> journal.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { chargesOn, type Charges, type Rates } from './charges.ts';
import { addCash, undoCash } from './corrections-pg.ts';
import { MINE, overlapAs, withPlatform, withTenant, type Db } from './db.ts';
import { autoPost } from './finance.ts';
import * as F from './foundation.ts';
import { resolveGuest, type GuestInput } from './guests-pg.ts';
import { consumeIngredient } from './inventory-pg.ts';
import { guestCash } from './restaurant-pg.ts';

export type Ctx = { user: F.PgUser; tenantId: string };
type Err = { error: string };
export type Method = 'cash' | 'card' | 'bank';
const HELD_IN: Record<Method, string> = { cash: '1000', card: '1010', bank: '1020' };

export interface Booking {
  code: string; id: string; number: number; outletId: string; roomId: string; roomNumber: string; roomTypeId: string; roomTypeName: string;
  guest: { id: string; name: string; phone: string | null; email: string | null };
  guestsCount: number; arrival: string; departure: string; status: 'booked' | 'in_house' | 'checked_out' | 'cancelled' | 'no_show';
  source: string; note: string | null; closedReason: string | null; createdAt: number;
  stayRates: Rates;
  // rateMinor is the price as set, totalMinor what the guest pays for it with service charge and tax.
  nights: { night: string; rateMinor: number; totalMinor: number; charged: boolean }[];
  // What rooms and extras come to for the whole stay, less what was taken off, and the charges inside it.
  stay: Part & { totalMinor: number };
  entries: { id: string; kind: string; description: string; amountMinor: number; method: Method | null; orderId: string | null; by: string; at: number; undone: boolean; undoes: boolean }[];
  // What is on the bill now, the nights still to be added to it, and the two together: what the
  // guest has left to pay for the whole stay (negative when they have paid too much).
  balanceMinor: number; toComeMinor: number; dueMinor: number;
  // How much can be paid back now: never more than the guest has really paid, and after a cancellation what was kept.
  refundableMinor: number;
}

// Service charge and taxes inside an amount.
type Part = Pick<Charges, 'serviceMinor' | 'taxes'>;
const NONE: Part = { serviceMinor: 0, taxes: [] };
const plusPart = (a: Part, b: Part): Part => ({ serviceMinor: a.serviceMinor + b.serviceMinor, taxes: (a.taxes.length ? a : b).taxes.map((t, i) => ({ ...t, minor: (a.taxes[i]?.minor ?? 0) + (b.taxes[i]?.minor ?? 0) })) });
// The same share of every charge as `amount` is of `whole`, so taking all of it off leaves nothing.
const shareOf = (p: Part, amount: number, whole: number): Part => {
  const share = (minor: number) => (whole > 0 ? Math.round((minor * amount) / whole) : 0) || 0;
  return { serviceMinor: share(p.serviceMinor), taxes: p.taxes.map(t => ({ ...t, minor: share(t.minor) })) };
};
const STAY = new Set(['night', 'extra', 'adjustment']);

const isLive = (status: string) => status === 'booked' || status === 'in_house';

async function viewsOf(client: pg.PoolClient, rows: any[]): Promise<Booking[]> {
  const ids = [rows.map(r => r.id)];
  const nights = Map.groupBy((await client.query('SELECT booking_id, night, rate_minor, total_minor, charged FROM booking_nights WHERE booking_id = ANY($1) ORDER BY night', ids)).rows, r => r.booking_id as string);
  const entries = Map.groupBy((await client.query(
    'SELECT e.*, u.email FROM folio_entries e JOIN users u ON u.id = e.by WHERE e.booking_id = ANY($1) ORDER BY e.at, e.kind, e.description', ids)).rows, r => r.booking_id as string);
  return rows.map(r => {
    const own = (nights.get(r.id) ?? []).map(n => ({ night: n.night as string, rateMinor: Number(n.rate_minor), totalMinor: Number(n.total_minor), charged: n.charged as boolean }));
    const rows = entries.get(r.id) ?? [];
    const bill = rows.map(e => ({
      id: e.id, kind: e.kind, description: e.description, amountMinor: Number(e.amount_minor), method: e.method, orderId: e.order_id, by: e.email, at: e.at.getTime(), undone: rows.some(x => x.reverses === e.id), undoes: e.reverses !== null,
    }));
    const balanceMinor = bill.reduce((s, e) => s + e.amountMinor, 0);
    const toComeMinor = isLive(r.status) ? own.reduce((s, n) => (n.charged ? s : s + n.totalMinor), 0) : 0;
    const dueMinor = balanceMinor + toComeMinor;
    const onStay = rows.filter(e => STAY.has(e.kind)), stayRates = r.stay_rates as Rates;
    const parts = onStay.map(e => ({ serviceMinor: Number(e.service_minor), taxes: e.taxes })).concat(isLive(r.status) ? own.filter(n => !n.charged).map(n => chargesOn(n.rateMinor, stayRates)) : []);
    const stay = { totalMinor: onStay.reduce((s, e) => s + Number(e.amount_minor), toComeMinor), ...parts.reduce(plusPart, NONE) };
    const paidMinor = -bill.reduce((s, e) => (e.kind === 'payment' || e.kind === 'refund' ? s + e.amountMinor : s), 0);
    return {
      code: r.code, id: r.id, number: Number(r.number), outletId: r.outlet_id, roomId: r.room_id, roomNumber: r.room_number, roomTypeId: r.room_type_id, roomTypeName: r.room_type_name,
      guest: { id: r.guest_id, name: r.guest_name, phone: r.guest_phone, email: r.guest_email },
      guestsCount: r.guests_count, arrival: r.arrival, departure: r.departure, status: r.status, source: r.source, note: r.note,
      closedReason: r.closed_reason, createdAt: r.created_at.getTime(), stayRates, nights: own, stay, entries: bill,
      balanceMinor, toComeMinor, dueMinor,
      refundableMinor: Math.max(0, isLive(r.status) ? Math.min(-dueMinor, paidMinor) : paidMinor),
    };
  });
}

const SELECT = `
  SELECT b.*, r.number AS room_number, r.room_type_id, t.name AS room_type_name, g.name AS guest_name, g.phone AS guest_phone, g.email AS guest_email
  FROM bookings b JOIN rooms r ON r.id = b.room_id JOIN room_types t ON t.id = r.room_type_id JOIN guests g ON g.id = b.guest_id`;

export async function getBooking(db: Db, tenantId: string, id: string): Promise<Booking | undefined> {
  return withTenant(db, tenantId, async client => (await viewsOf(client, (await client.query(`${SELECT} WHERE b.id = $1`, [id])).rows))[0]);
}

// Everything that changes a booking or its bill goes through here, so those changes happen one at a time.
async function lockBooking(client: pg.PoolClient, id: string): Promise<Booking | undefined> {
  // Locked on its own first: a joined row that waits is checked again afterwards, and would vanish if
  // the guest had just been moved to another room.
  await client.query('SELECT 1 FROM bookings WHERE id = $1 FOR UPDATE', [id]);
  return (await viewsOf(client, (await client.query(`${SELECT} WHERE b.id = $1`, [id])).rows))[0];
}

// Bookings hold the room type while they look for a free room, so whoever changes a room holds its
// type first and then the room.
async function lockRoom(client: pg.PoolClient, id: string) {
  await client.query('SELECT 1 FROM room_types WHERE id = (SELECT room_type_id FROM rooms WHERE id = $1) FOR UPDATE', [id]);
  return (await client.query('SELECT r.*, t.sleeps FROM rooms r JOIN room_types t ON t.id = r.room_type_id WHERE r.id = $1 FOR UPDATE OF r', [id])).rows[0];
}

// Stays touching the given dates, plus anyone still in the hotel who should have left before them.
export async function listBookings(db: Db, tenantId: string, q: { outletId: string | null; from: string; to: string }): Promise<Booking[]> {
  return withTenant(db, tenantId, async client => viewsOf(client, (await client.query(
    `${SELECT} WHERE ($1::uuid IS NULL OR b.outlet_id = $1) AND ((b.arrival <= $3 AND b.departure >= $2) OR b.status = 'in_house' OR (b.status = 'booked' AND b.arrival < $2))
     ORDER BY b.arrival, b.number LIMIT 1000`, [q.outletId, q.from, q.to])).rows));
}

export async function searchBookings(db: Db, tenantId: string, outletId: string | null, q: string): Promise<Booking[]> {
  return withTenant(db, tenantId, async client => viewsOf(client, (await client.query(
    `${SELECT} WHERE ($1::uuid IS NULL OR b.outlet_id = $1) AND (b.number::text = $2 OR strpos(lower(g.name), lower($2)) > 0 OR strpos(g.phone, $2) > 0 OR lower(r.number) = lower($2))
     ORDER BY b.arrival DESC, b.number DESC LIMIT 50`, [outletId, q])).rows));
}

export async function inHouse(db: Db, tenantId: string) {
  return withTenant(db, tenantId, async client => (await client.query(
    `SELECT b.id AS "bookingId", r.number AS "roomNumber", g.name AS "guestName", o.name AS "outletName"
     FROM bookings b JOIN rooms r ON r.id = b.room_id JOIN guests g ON g.id = b.guest_id JOIN outlets o ON o.id = b.outlet_id
     WHERE b.status = 'in_house' ORDER BY length(r.number), r.number`)).rows);
}

// ---------- Rooms and prices ----------
export async function setup(db: Db, tenantId: string, outletId: string | null) {
  return withTenant(db, tenantId, async client => {
    const types = (await client.query('SELECT * FROM room_types WHERE $1::uuid IS NULL OR outlet_id = $1 ORDER BY rate_minor, name', [outletId])).rows;
    const rates = Map.groupBy((await client.query('SELECT * FROM room_rates ORDER BY first_night')).rows, r => r.room_type_id as string);
    const rooms = (await client.query(
      `SELECT r.*, EXISTS (SELECT 1 FROM bookings b WHERE b.room_id = r.id AND b.status = 'in_house') AS occupied
       FROM rooms r WHERE $1::uuid IS NULL OR r.outlet_id = $1 ORDER BY length(r.number), r.number`, [outletId])).rows;
    return {
      today: await F.tenantToday(client, tenantId),
      types: types.map(t => ({
        id: t.id, outletId: t.outlet_id, name: t.name, sleeps: t.sleeps, rateMinor: Number(t.rate_minor),
        weekendRateMinor: t.weekend_rate_minor === null ? null : Number(t.weekend_rate_minor), supplies: t.supplies,
        rates: (rates.get(t.id) ?? []).map(r => ({ id: r.id, name: r.name, firstNight: r.first_night, lastNight: r.last_night, rateMinor: Number(r.rate_minor) })),
      })),
      rooms: rooms.map(r => ({ id: r.id, outletId: r.outlet_id, roomTypeId: r.room_type_id, number: r.number, housekeeping: r.housekeeping, inService: r.in_service, occupied: r.occupied })),
    };
  });
}

export interface RoomTypeInput { name: string; sleeps: number; rateMinor: number; weekendRateMinor: number | null; supplies: { ingredientId: string; qty: number }[] }

export async function saveRoomType(db: Db, ctx: Ctx, id: string | null, outletId: string, t: RoomTypeInput): Promise<{ id: string } | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    if (t.supplies.length) {
      const known = await client.query('SELECT COUNT(*)::int AS n FROM ingredients WHERE id = ANY($1)', [t.supplies.map(s => s.ingredientId)]);
      if (known.rows[0].n !== t.supplies.length) return { error: 'invalid_ingredient' };
    }
    const values = [t.name, t.sleeps, t.rateMinor, t.weekendRateMinor, JSON.stringify(t.supplies)];
    const r = id
      ? await client.query('UPDATE room_types SET name = $1, sleeps = $2, rate_minor = $3, weekend_rate_minor = $4, supplies = $5 WHERE id = $6 RETURNING id', [...values, id])
      : await client.query('INSERT INTO room_types (name, sleeps, rate_minor, weekend_rate_minor, supplies, tenant_id, outlet_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [...values, ctx.tenantId, outletId]);
    if (!r.rows[0]) return { error: 'not_found' };
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: id ? 'room_type.update' : 'room_type.create', entity: 'room_type', entityId: r.rows[0].id });
    return { id: r.rows[0].id };
  });
}

export async function addRate(db: Db, ctx: Ctx, r: { roomTypeId: string; name: string; firstNight: string; lastNight: string; rateMinor: number }): Promise<{ id: string } | Err> {
  return overlapAs('rate_dates_overlap', withTenant(db, ctx.tenantId, async client => {
    if (!(await client.query('SELECT 1 FROM room_types WHERE id = $1', [r.roomTypeId])).rows[0]) return { error: 'not_found' };
    const row = (await client.query('INSERT INTO room_rates (tenant_id, room_type_id, name, first_night, last_night, rate_minor) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [ctx.tenantId, r.roomTypeId, r.name, r.firstNight, r.lastNight, r.rateMinor])).rows[0];
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'room_rate.create', entity: 'room_type', entityId: r.roomTypeId });
    return { id: row.id as string };
  }));
}

export async function removeRate(db: Db, ctx: Ctx, id: string): Promise<{ ok: true } | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const r = await client.query('DELETE FROM room_rates WHERE id = $1 RETURNING room_type_id', [id]);
    if (!r.rows[0]) return { error: 'not_found' };
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'room_rate.remove', entity: 'room_type', entityId: r.rows[0].room_type_id });
    return { ok: true };
  });
}

export async function addRooms(db: Db, ctx: Ctx, roomTypeId: string, numbers: string[]): Promise<{ added: number } | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const type = (await client.query('SELECT outlet_id FROM room_types WHERE id = $1 FOR UPDATE', [roomTypeId])).rows[0];
    if (!type) return { error: 'not_found' };
    const taken = await client.query('SELECT 1 FROM rooms WHERE outlet_id = $1 AND lower(number) = ANY($2) LIMIT 1', [type.outlet_id, numbers.map(n => n.toLowerCase())]);
    if (taken.rows[0]) return { error: 'room_number_in_use' };
    const r = await client.query('INSERT INTO rooms (tenant_id, outlet_id, room_type_id, number) SELECT $1, $2, $3, unnest($4::text[])', [ctx.tenantId, type.outlet_id, roomTypeId, numbers]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'room.create', entity: 'room_type', entityId: roomTypeId });
    return { added: r.rowCount! };
  });
}

export async function updateRoom(db: Db, ctx: Ctx, id: string, patch: { roomTypeId?: string; inService?: boolean }): Promise<{ ok: true } | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const room = await lockRoom(client, id);
    if (!room) return { error: 'not_found' };
    if (patch.roomTypeId && !(await client.query('SELECT 1 FROM room_types WHERE id = $1 AND outlet_id = $2', [patch.roomTypeId, room.outlet_id])).rows[0]) return { error: 'invalid_room_type' };
    if (patch.inService === false || (patch.roomTypeId && patch.roomTypeId !== room.room_type_id)) {
      if ((await client.query(`SELECT 1 FROM bookings WHERE room_id = $1 AND status IN ('booked','in_house') LIMIT 1`, [id])).rows[0]) return { error: 'room_has_bookings' };
    }
    await client.query('UPDATE rooms SET room_type_id = COALESCE($2, room_type_id), in_service = COALESCE($3, in_service) WHERE id = $1', [id, patch.roomTypeId ?? null, patch.inService ?? null]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'room.update', entity: 'room', entityId: id });
    return { ok: true };
  });
}

// Cleaning a room uses up its supplies. Only the change from dirty to clean counts, so tapping the
// button twice uses them once.
export async function setHousekeeping(db: Db, ctx: Ctx, id: string, status: 'clean' | 'dirty'): Promise<{ ok: true } | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const changed = (await client.query('UPDATE rooms SET housekeeping = $2 WHERE id = $1 AND housekeeping <> $2 RETURNING outlet_id, room_type_id, number', [id, status])).rows[0];
    if (!changed) return (await client.query('SELECT 1 FROM rooms WHERE id = $1', [id])).rows[0] ? { ok: true } : { error: 'not_found' };
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: `room.${status}`, entity: 'room', entityId: id });
    if (status === 'clean' && await F.planIncludesModule(client, ctx.tenantId, 'inventory')) {
      const supplies: { ingredientId: string; qty: number }[] = (await client.query('SELECT supplies FROM room_types WHERE id = $1', [changed.room_type_id])).rows[0].supplies;
      const cleaning = randomUUID();
      let cost = 0;
      for (const s of supplies.toSorted((a, b) => (a.ingredientId < b.ingredientId ? -1 : 1))) {
        cost += await consumeIngredient(client, ctx.tenantId, { outletId: changed.outlet_id, ingredientId: s.ingredientId, use: s.qty, orderId: cleaning, by: ctx.user.id });
      }
      await autoPost(client, ctx.tenantId, `Room supplies, room ${changed.number}`, 'room_supplies', `cleaning:${cleaning}`, ctx.user.id, [['5150', 'dr', cost], ['1200', 'cr', cost]]);
    }
    return { ok: true };
  });
}

// ---------- Availability ----------
// Friday and Saturday nights use the weekend price where there is one; a price set for certain dates
// comes before both.
async function nightlyRates(client: pg.PoolClient, roomTypeId: string, arrival: string, departure: string): Promise<{ night: string; rateMinor: number }[]> {
  return (await client.query(
    `SELECT d::date AS night, COALESCE(s.rate_minor, CASE WHEN extract(isodow FROM d) IN (5, 6) THEN t.weekend_rate_minor END, t.rate_minor) AS rate
     FROM generate_series($2::date, $3::date - 1, interval '1 day') d
     JOIN room_types t ON t.id = $1 LEFT JOIN room_rates s ON s.room_type_id = t.id AND d::date BETWEEN s.first_night AND s.last_night ORDER BY d`,
    [roomTypeId, arrival, departure])).rows.map(r => ({ night: r.night, rateMinor: Number(r.rate) }));
}

const stayRatesOf = async (client: pg.PoolClient, outletId: string): Promise<Rates> =>
  (await client.query('SELECT stay_rates FROM outlets WHERE id = $1', [outletId])).rows[0].stay_rates;

// A guest who should have left but has not still has the room tonight.
const FREE = `r.in_service AND NOT EXISTS (
  SELECT 1 FROM bookings b JOIN tenants z ON z.id = b.tenant_id CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE z.timezone)::date AS today) d
  WHERE b.room_id = r.id AND b.status IN ('booked','in_house')
    AND daterange(b.arrival, CASE WHEN b.status = 'in_house' AND b.departure < d.today THEN d.today + 1 ELSE b.departure END) && daterange($2::date, $3::date))`;

export async function availability(db: Db, tenantId: string, outletId: string, arrival: string, departure: string) {
  return withTenant(db, tenantId, async client => {
    const types = (await client.query('SELECT id, name, sleeps FROM room_types WHERE outlet_id = $1 ORDER BY rate_minor, name', [outletId])).rows;
    const rates = await stayRatesOf(client, outletId);
    const free = Map.groupBy((await client.query(`SELECT r.id, r.number, r.room_type_id, r.housekeeping FROM rooms r WHERE r.outlet_id = $1 AND ${FREE} ORDER BY length(r.number), r.number`, [outletId, arrival, departure])).rows, r => r.room_type_id as string);
    return Promise.all(types.map(async t => {
      const nights = await nightlyRates(client, t.id, arrival, departure);
      return {
        roomTypeId: t.id, name: t.name, sleeps: t.sleeps, nights, totalMinor: nights.reduce((s, n) => s + chargesOn(n.rateMinor, rates).totalMinor, 0),
        rooms: (free.get(t.id) ?? []).map(r => ({ id: r.id, number: r.number, clean: r.housekeeping === 'clean' })),
      };
    }));
  });
}

// ---------- Bookings ----------
export interface BookingInput {
  idempotencyKey: string; outletId: string; roomTypeId?: string; roomId?: string; arrival: string; departure: string;
  guest: GuestInput; guestsCount: number; source?: string; note?: string; rateMinor?: number;
}

export async function createBooking(pool: pg.Pool, ctx: Ctx, input: BookingInput): Promise<{ booking: Booking; created: boolean } | Err> {
  return overlapAs('room_not_available', withTenant(pool, ctx.tenantId, async client => {
    const { arrival, departure } = input;
    const wanted = input.roomId ? (await client.query('SELECT room_type_id FROM rooms WHERE id = $1', [input.roomId])).rows[0]?.room_type_id : input.roomTypeId;
    // Holding the type makes bookings for it queue up, so each one sees the rooms the last one took.
    const type = wanted && (await client.query('SELECT id, sleeps FROM room_types WHERE id = $1 AND outlet_id = $2 FOR UPDATE', [wanted, input.outletId])).rows[0];
    if (!type) return { error: 'invalid_room' };
    const dup = (await client.query(`${SELECT} WHERE b.${MINE} AND b.idempotency_key = $1`, [input.idempotencyKey])).rows;
    if (dup[0]) return { booking: (await viewsOf(client, dup))[0]!, created: false };
    if (arrival < await F.tenantToday(client, ctx.tenantId)) return { error: 'arrival_in_past' };
    if (input.guestsCount > type.sleeps) return { error: 'too_many_guests' };
    const room = (await client.query(
      `SELECT r.id FROM rooms r WHERE r.room_type_id = $1 AND ($4::uuid IS NULL OR r.id = $4) AND ${FREE} ORDER BY length(r.number), r.number LIMIT 1`,
      [type.id, arrival, departure, input.roomId ?? null])).rows[0];
    if (!room) return { error: 'room_not_available' };
    const guestId = await resolveGuest(client, ctx.tenantId, input.guest);
    if (!guestId) return { error: 'invalid_guest' };

    const rates = await stayRatesOf(client, input.outletId);
    const number = Number((await client.query(
      `INSERT INTO booking_number_seq (tenant_id, next_number) VALUES ($1, 2)
       ON CONFLICT (tenant_id) DO UPDATE SET next_number = booking_number_seq.next_number + 1 RETURNING next_number - 1 AS number`, [ctx.tenantId])).rows[0].number);
    const id = (await client.query(
      `INSERT INTO bookings (tenant_id, number, outlet_id, room_id, guest_id, guests_count, arrival, departure, source, note, created_by, idempotency_key, stay_rates)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [ctx.tenantId, number, input.outletId, room.id, guestId, input.guestsCount, arrival, departure, input.source ?? 'direct', input.note ?? null, ctx.user.id, input.idempotencyKey, JSON.stringify(rates)])).rows[0].id;
    const nights = await nightlyRates(client, type.id, arrival, departure);
    await insertNights(client, ctx.tenantId, id, rates, nights.map(n => ({ ...n, rateMinor: input.rateMinor ?? n.rateMinor })));
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'booking.create', entity: 'booking', entityId: id });
    return { booking: (await getBooking(client, ctx.tenantId, id))!, created: true };
  }));
}

const insertNights = (client: pg.PoolClient, tenantId: string, bookingId: string, rates: Rates, nights: { night: string; rateMinor: number }[]) => {
  const c = nights.map(n => chargesOn(n.rateMinor, rates));
  return client.query(
    `INSERT INTO booking_nights (tenant_id, booking_id, night, rate_minor, total_minor, net_minor) SELECT $1, $2, * FROM unnest($3::date[], $4::bigint[], $5::bigint[], $6::bigint[]) ON CONFLICT (booking_id, night) DO NOTHING`,
    [tenantId, bookingId, nights.map(n => n.night), nights.map(n => n.rateMinor), c.map(x => x.totalMinor), c.map(x => x.netMinor)]);
};

// Moves a stay to other dates or another room. Nights already agreed keep their price unless
// `reprice` asks for the new room's; added nights get the price that applies to them. Giving a dearer
// room at the old price is a special price, so it needs that permission.
export async function changeBooking(pool: pg.Pool, ctx: Ctx, id: string, to: { roomId?: string; arrival?: string; departure?: string; reprice?: boolean; maySetPrice: boolean }): Promise<Booking | Err> {
  return overlapAs('room_not_available', withTenant(pool, ctx.tenantId, async client => {
    const b = await lockBooking(client, id);
    if (!b) return { error: 'not_found' };
    if (!isLive(b.status)) return { error: 'booking_closed' };
    const today = await F.tenantToday(client, ctx.tenantId);
    const arrival = to.arrival ?? b.arrival, departure = to.departure ?? b.departure, roomId = to.roomId ?? b.roomId;
    if (arrival !== b.arrival && b.status === 'in_house') return { error: 'already_arrived' };
    if (arrival !== b.arrival && arrival < today) return { error: 'arrival_in_past' };
    if (departure <= arrival || departure < today) return { error: 'invalid_dates' };

    const target = await lockRoom(client, roomId);
    if (!target || target.outlet_id !== b.outletId) return { error: 'invalid_room' };
    const moving = roomId !== b.roomId;
    if (moving) {
      if (!target.in_service) return { error: 'room_not_available' };
      if (b.guestsCount > target.sleeps) return { error: 'too_many_guests' };
      if (b.status === 'in_house') {
        if (target.housekeeping !== 'clean') return { error: 'room_not_clean' };
        if (await occupied(client, roomId)) return { error: 'room_occupied' };
      }
      const open = b.nights.filter(n => !n.charged && n.night >= arrival && n.night < departure);
      if (open.length && !to.reprice && !to.maySetPrice && target.room_type_id !== b.roomTypeId) {
        const price = async (type: string) => (await nightlyRates(client, type, open[0]!.night, departure)).filter(n => n.night <= open.at(-1)!.night).reduce((s, n) => s + n.rateMinor, 0);
        if (await price(target.room_type_id) > await price(b.roomTypeId)) return { error: 'price_needs_permission' };
      }
    }
    await client.query('UPDATE bookings SET room_id = $2, arrival = $3, departure = $4 WHERE id = $1', [id, roomId, arrival, departure]);
    if (moving && b.status === 'in_house') await client.query(`UPDATE rooms SET housekeeping = 'dirty' WHERE id = $1`, [b.roomId]);
    await client.query('DELETE FROM booking_nights WHERE booking_id = $1 AND NOT charged AND ($4 OR night < $2 OR night >= $3)', [id, arrival, departure, to.reprice === true]);
    await insertNights(client, ctx.tenantId, id, b.stayRates, await nightlyRates(client, target.room_type_id, arrival, departure));
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'booking.change', entity: 'booking', entityId: id });
    return (await getBooking(client, ctx.tenantId, id))!;
  }));
}

const occupied = async (client: pg.PoolClient, roomId: string) =>
  (await client.query(`SELECT 1 FROM bookings WHERE room_id = $1 AND status = 'in_house'`, [roomId])).rows.length > 0;

// ---------- The guest's bill ----------
// `part` is what of the amount is service charge and tax.
interface Entry { kind: string; description: string; amountMinor: number; part?: Part; night?: string; method?: Method; orderId?: string; idempotencyKey?: string; reverses?: string }

async function addEntry(client: pg.PoolClient, ctx: Ctx, bookingId: string, e: Entry): Promise<string> {
  const { serviceMinor, taxes } = e.part ?? NONE;
  return (await client.query(
    'INSERT INTO folio_entries (tenant_id, booking_id, kind, description, amount_minor, method, order_id, by, idempotency_key, night, service_minor, tax_minor, taxes, reverses) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id',
    [ctx.tenantId, bookingId, e.kind, e.description, e.amountMinor, e.method ?? null, e.orderId ?? null, ctx.user.id, e.idempotencyKey ?? null, e.night ?? null, serviceMinor, taxOf(e.part), JSON.stringify(taxes), e.reverses ?? null])).rows[0].id;
}

const taxOf = (p: Part = NONE) => p.taxes.reduce((s, t) => s + t.minor, 0);
// The other side of a line on the bill: the income in `account`, and the charges in accounts of their own.
const incomeLines = (e: Entry, account: string) => {
  const side = e.amountMinor > 0 ? 'cr' as const : 'dr' as const, service = Math.abs(e.part?.serviceMinor ?? 0), tax = Math.abs(taxOf(e.part));
  return [[account, side, Math.abs(e.amountMinor) - service - tax], ['4050', side, service], ['2400', side, tax]] as [string, 'dr' | 'cr', number][];
};

// Adds a line to the bill and posts it against `account`. The guest's side is deposits before
// check-in and their account after it.
async function post(client: pg.PoolClient, ctx: Ctx, b: Booking, e: Entry, account: string) {
  const entryId = await addEntry(client, ctx, b.id, e);
  const guestSide = b.status === 'booked' ? '2300' : '1150';
  await autoPost(client, ctx.tenantId, `${e.description} (booking #${b.number}, room ${b.roomNumber})`, `folio_${e.kind}`, `folio:${entryId}`, ctx.user.id, [[guestSide, e.amountMinor > 0 ? 'dr' : 'cr', Math.abs(e.amountMinor)], ...incomeLines(e, account)]);
}

async function moveMoney(client: pg.PoolClient, ctx: Ctx, b: Booking, e: Entry & { kind: 'payment' | 'refund'; method: Method }) {
  if (e.method === 'cash') {
    await guestCash(client, ctx, { outletId: b.outletId, kind: e.kind === 'payment' ? 'guest_payment' : 'guest_refund', amountMinor: Math.abs(e.amountMinor), reason: `Booking #${b.number}, room ${b.roomNumber}` });
  }
  await post(client, ctx, b, e, HELD_IN[e.method]);
}

// Runs one change to a bill exactly once, however often the same request arrives.
async function billChange(db: Db, ctx: Ctx, id: string, key: string, change: (client: pg.PoolClient, b: Booking) => Promise<Err | void>): Promise<Booking | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const b = await lockBooking(client, id);
    if (!b) return { error: 'not_found' };
    const seen = (await client.query(`SELECT booking_id FROM folio_entries WHERE ${MINE} AND idempotency_key = $1`, [key])).rows[0];
    if (seen) return seen.booking_id === id ? b : { error: 'conflict' };
    return (await change(client, b)) ?? (await getBooking(client, ctx.tenantId, id))!;
  });
}

// `amountMinor` is the price; the bill gets it with service charge and tax.
export const addCharge = (db: Db, ctx: Ctx, id: string, e: { description: string; amountMinor: number; idempotencyKey: string }) =>
  billChange(db, ctx, id, e.idempotencyKey, async (client, b) => {
    if (b.status !== 'in_house') return { error: 'guest_not_in_house' };
    const c = chargesOn(e.amountMinor, b.stayRates);
    await post(client, ctx, b, { ...e, kind: 'extra', amountMinor: c.totalMinor, part: c }, '4400');
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'folio.charge', entity: 'booking', entityId: id });
  });

// Taking money off a bill takes the tax and service charge in it off as well. Restaurant orders on the bill
// have their own, so whatever is taken off beyond rooms and extras carries none.
function takenOff(b: Booking, reason: string, amountMinor: number): Entry {
  return { kind: 'adjustment', description: `Taken off: ${reason}`, amountMinor: -amountMinor, part: shareOf(b.stay, -Math.min(amountMinor, Math.max(0, b.stay.totalMinor)), b.stay.totalMinor) };
}

export const takeOff = (db: Db, ctx: Ctx, id: string, e: { reason: string; amountMinor: number; idempotencyKey: string }) =>
  billChange(db, ctx, id, e.idempotencyKey, async (client, b) => {
    if (b.status !== 'in_house') return { error: 'guest_not_in_house' };
    if (e.amountMinor > b.dueMinor) return { error: 'exceeds_outstanding' };
    await post(client, ctx, b, { ...takenOff(b, e.reason, e.amountMinor), idempotencyKey: e.idempotencyKey }, '4100');
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'folio.adjust', entity: 'booking', entityId: id });
  });

export const takePayment = (db: Db, ctx: Ctx, id: string, e: { method: Method; amountMinor: number; idempotencyKey: string }) =>
  billChange(db, ctx, id, e.idempotencyKey, async (client, b) => {
    if (!isLive(b.status)) return { error: 'booking_closed' };
    if (e.amountMinor > b.dueMinor) return { error: 'exceeds_outstanding' };
    await moveMoney(client, ctx, b, { kind: 'payment', method: e.method, description: b.status === 'booked' ? `Deposit (${e.method})` : `Payment (${e.method})`, amountMinor: -e.amountMinor, idempotencyKey: e.idempotencyKey });
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'folio.payment', entity: 'booking', entityId: id });
  });

// During a stay this hands back what was paid over the price of the stay. After checkout the bill is
// settled, so the same amount is taken off it. After a cancellation it gives back what was kept.
export const refund = (db: Db, ctx: Ctx, id: string, e: { method: Method; amountMinor: number; reason: string; idempotencyKey: string }) =>
  billChange(db, ctx, id, e.idempotencyKey, async (client, b) => {
    if (e.amountMinor > b.refundableMinor) return { error: 'exceeds_refundable' };
    await moveMoney(client, ctx, b, { kind: 'refund', method: e.method, description: `Refund (${e.method}): ${e.reason}`, amountMinor: e.amountMinor, idempotencyKey: e.idempotencyKey });
    if (b.status === 'checked_out') await post(client, ctx, b, takenOff(b, e.reason, e.amountMinor), '4100');
    else if (!isLive(b.status)) await post(client, ctx, b, { kind: 'cancellation', description: `Given back: ${e.reason}`, amountMinor: -e.amountMinor }, '4500');
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'folio.refund', entity: 'booking', entityId: id });
  });

// Takes back a line someone entered by mistake: a payment on the wrong booking, a charge that was not
// theirs. With `method` it is entered again as paid that way, which is possible after checkout too since
// the bill comes to the same.
const INCOME: Record<string, string> = { extra: '4400', adjustment: '4100' };
export const undoEntry = (db: Db, ctx: Ctx, id: string, e: { entryId: string; reason: string; method?: Method }) =>
  billChange(db, ctx, id, `undo:${e.entryId}`, async (client, b) => {
    const line = (await client.query('SELECT *, at::text AS exact_at FROM folio_entries WHERE id = $1 AND booking_id = $2', [e.entryId, id])).rows[0];
    if (!line) return { error: 'not_found' };
    const money = line.kind === 'payment' || line.kind === 'refund';
    if (line.reverses || (!money && !INCOME[line.kind]) || (e.method && (!money || e.method === line.method))) return { error: 'cannot_be_undone' };
    if (!isLive(b.status) && !e.method) return { error: 'booking_closed' };
    if (!e.method && line.kind === 'payment' && b.entries.reduce((sum, x) => (x.kind === 'payment' || x.kind === 'refund' ? sum + x.amountMinor : sum), 0) > Number(line.amount_minor)) return { error: 'undo_refund_first' };
    const amountMinor = Number(line.amount_minor), kind = line.kind === 'payment' ? 'guest_payment' : 'guest_refund';
    if (line.method === 'cash') await undoCash(client, ctx, { kind, at: line.exact_at, amountMinor: -amountMinor }, `Undone: booking #${b.number}, ${e.reason}`);
    const part = { serviceMinor: -Number(line.service_minor), taxes: line.taxes.map((t: Charges['taxes'][number]) => ({ ...t, minor: -t.minor })) };
    await post(client, ctx, b, { kind: line.kind, description: `Undone: ${line.description} (${e.reason})`, amountMinor: -amountMinor, method: line.method ?? undefined, part, reverses: e.entryId, idempotencyKey: `undo:${e.entryId}` }, money ? HELD_IN[line.method as Method] : INCOME[line.kind]!);
    if (e.method === 'cash') await addCash(client, ctx, { outletId: b.outletId, kind, at: line.exact_at, change: -amountMinor, reason: `Booking #${b.number}, paid in cash` });
    if (e.method) await post(client, ctx, b, { kind: line.kind, method: e.method, description: line.description.replace(`(${line.method})`, `(${e.method})`), amountMinor }, HELD_IN[e.method]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: e.method ? 'folio.method' : 'folio.undo', entity: 'booking', entityId: id });
  });

// A restaurant bill signed to a room, or (negative) taken back off it. The caller holds the order and
// posts the sale itself, because that belongs to the payment.
export async function addToRoomBill(client: pg.PoolClient, ctx: Ctx, bookingId: string, order: { id: string; number: number }, amountMinor: number): Promise<Err | undefined> {
  if (amountMinor > 0 && !(await F.planIncludesModule(client, ctx.tenantId, 'hotel'))) return { error: 'module_not_in_plan' };
  const b = await lockBooking(client, bookingId);
  if (!b) return { error: 'invalid_booking' };
  if (b.status !== 'in_house') return { error: amountMinor > 0 ? 'guest_not_in_house' : 'guest_checked_out' };
  await addEntry(client, ctx, bookingId, { kind: 'order', description: amountMinor > 0 ? `Restaurant order #${order.number}` : `Refund on restaurant order #${order.number}`, amountMinor, orderId: order.id });
  return undefined;
}

// ---------- Arriving, staying, leaving ----------
async function chargeNights(client: pg.PoolClient, ctx: Ctx, b: Booking, before: string): Promise<number> {
  const due = (await client.query('UPDATE booking_nights SET charged = true WHERE booking_id = $1 AND NOT charged AND night < $2 RETURNING night, rate_minor', [b.id, before])).rows
    .map(r => ({ night: r.night as string, rateMinor: Number(r.rate_minor) })).sort((x, y) => (x.night < y.night ? -1 : 1));
  for (const n of due) {
    if (n.rateMinor === 0) continue;
    const c = chargesOn(n.rateMinor, b.stayRates);
    const e: Entry = { kind: 'night', description: `Room ${b.roomNumber}, night of ${n.night}`, amountMinor: c.totalMinor, part: c, night: n.night };
    await addEntry(client, ctx, b.id, e);
    await autoPost(client, ctx.tenantId, `Room ${b.roomNumber}, booking #${b.number}`, 'room_night', `night:${b.id}:${n.night}`, ctx.user.id, [['1150', 'dr', c.totalMinor], ...incomeLines(e, '4300')], n.night);
  }
  return due.length;
}

export async function checkIn(db: Db, ctx: Ctx, id: string): Promise<Booking | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const b = await lockBooking(client, id);
    if (!b) return { error: 'not_found' };
    if (b.status === 'in_house') return b;
    if (b.status !== 'booked') return { error: 'booking_closed' };
    const today = await F.tenantToday(client, ctx.tenantId);
    if (today < b.arrival) return { error: 'not_arrival_day' };
    // Until the end of the departure day: a guest can arrive after midnight for the night before.
    if (today > b.departure) return { error: 'stay_is_over' };
    const room = (await client.query('SELECT housekeeping FROM rooms WHERE id = $1 FOR UPDATE', [b.roomId])).rows[0];
    if (await occupied(client, b.roomId)) return { error: 'room_occupied' };
    if (room.housekeeping !== 'clean') return { error: 'room_not_clean' };
    await client.query(`UPDATE bookings SET status = 'in_house', checked_in_by = $2, checked_in_at = now() WHERE id = $1`, [id, ctx.user.id]);
    const deposit = -b.balanceMinor;
    await autoPost(client, ctx.tenantId, `Deposit used at check-in, booking #${b.number}`, 'check_in', `check_in:${id}:${randomUUID()}`, ctx.user.id, [['2300', 'dr', deposit], ['1150', 'cr', deposit]]);
    await chargeNights(client, ctx, { ...b, status: 'in_house' }, today);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'booking.check_in', entity: 'booking', entityId: id });
    return (await getBooking(client, ctx.tenantId, id))!;
  });
}

// For the wrong guest checked in: only while nothing but payments has happened since.
export async function undoCheckIn(db: Db, ctx: Ctx, id: string): Promise<Booking | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const b = await lockBooking(client, id);
    if (!b) return { error: 'not_found' };
    if (b.status === 'booked') return b;
    if (b.status !== 'in_house') return { error: 'booking_closed' };
    if (b.nights.some(n => n.charged) || b.entries.some(e => e.kind !== 'payment' && e.kind !== 'refund' && !e.undone && !e.undoes)) return { error: 'stay_has_charges' };
    await client.query(`UPDATE bookings SET status = 'booked', checked_in_by = NULL, checked_in_at = NULL WHERE id = $1`, [id]);
    const deposit = -b.balanceMinor;
    await autoPost(client, ctx.tenantId, `Check-in undone, booking #${b.number}`, 'check_in', `check_in_undone:${id}:${randomUUID()}`, ctx.user.id, [['1150', 'dr', deposit], ['2300', 'cr', deposit]]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'booking.check_in_undo', entity: 'booking', entityId: id });
    return (await getBooking(client, ctx.tenantId, id))!;
  });
}

export async function checkOut(db: Db, ctx: Ctx, id: string, how: { leftOnTime: boolean }): Promise<Booking | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const b = await lockBooking(client, id);
    if (!b) return { error: 'not_found' };
    if (b.status === 'checked_out') return b;
    if (b.status !== 'in_house') return { error: 'guest_not_in_house' };
    const today = await F.tenantToday(client, ctx.tenantId);
    // Someone who arrived today pays for tonight even if they leave today.
    if (today < b.departure && !(today === b.arrival && b.nights.length === 1)) return { error: 'leaving_early' };
    // Extra nights are charged by making the stay longer, so someone has to say whether there were any.
    if (today > b.departure && !how.leftOnTime) return { error: 'stayed_past_departure' };
    // After checkout an order can no longer be taken back off the bill, so none may still be cancelled.
    const cooking = await client.query(
      `SELECT 1 FROM folio_entries f JOIN orders o ON o.id = f.order_id WHERE f.booking_id = $1 AND o.status IN ('new','preparing') GROUP BY o.id HAVING SUM(f.amount_minor) > 0 LIMIT 1`, [id]);
    if (cooking.rows[0]) return { error: 'orders_unfinished' };
    // Below zero with nothing left to pay back means more was taken off than the stay came to in the end.
    const unused = b.dueMinor < 0 && b.refundableMinor === 0 ? -b.dueMinor : 0;
    if (b.dueMinor + unused !== 0) return { error: 'bill_not_settled' };
    await client.query(`UPDATE rooms SET housekeeping = 'dirty' WHERE id = $1`, [b.roomId]);
    if (unused) {
      const off = (await client.query(`SELECT amount_minor, service_minor, taxes FROM folio_entries WHERE booking_id = $1 AND kind = 'adjustment'`, [id])).rows;
      const part = shareOf(off.map(e => ({ serviceMinor: -Number(e.service_minor), taxes: e.taxes.map((x: Charges['taxes'][number]) => ({ ...x, minor: -x.minor })) })).reduce(plusPart, NONE), unused, -off.reduce((s, e) => s + Number(e.amount_minor), 0));
      await post(client, ctx, b, { kind: 'adjustment', description: 'Part taken off that was not needed', amountMinor: unused, part }, '4100');
    }
    await chargeNights(client, ctx, b, b.departure);
    await client.query(`UPDATE bookings SET status = 'checked_out', checked_out_at = now() WHERE id = $1`, [id]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'booking.check_out', entity: 'booking', entityId: id });
    return (await getBooking(client, ctx.tenantId, id))!;
  });
}

// Ends a booking whose guest is not coming. The hotel keeps `keepMinor` of what they paid and gives
// back the rest.
export async function closeBooking(db: Db, ctx: Ctx, id: string, how: { status: 'cancelled' | 'no_show'; keepMinor: number; method?: Method; reason: string; mayPayBack: boolean }): Promise<Booking | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const b = await lockBooking(client, id);
    if (!b) return { error: 'not_found' };
    if (b.status === how.status) return b;
    if (b.status !== 'booked') return { error: b.status === 'in_house' ? 'already_arrived' : 'booking_closed' };
    if (how.status === 'no_show' && await F.tenantToday(client, ctx.tenantId) < b.arrival) return { error: 'not_arrival_day' };
    const back = -b.balanceMinor - how.keepMinor;
    if (back < 0) return { error: 'exceeds_deposit' };
    if (back > 0 && !how.mayPayBack) return { error: 'refund_needs_permission' };
    if (back > 0 && !how.method) return { error: 'refund_method_needed' };
    if (back > 0) await moveMoney(client, ctx, b, { kind: 'refund', method: how.method!, description: `Refund (${how.method}): ${how.reason}`, amountMinor: back });
    if (how.keepMinor > 0) await post(client, ctx, b, { kind: 'cancellation', description: how.status === 'no_show' ? 'Kept: guest did not arrive' : 'Kept: booking cancelled', amountMinor: how.keepMinor }, '4500');
    await client.query('UPDATE bookings SET status = $2, closed_reason = $3 WHERE id = $1', [id, how.status, how.reason]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: `booking.${how.status}`, entity: 'booking', entityId: id });
    return (await getBooking(client, ctx.tenantId, id))!;
  });
}

// The night audit: once a night has passed where the hotel is, it goes on the bill and the room needs
// a clean. Safe to run at any time and as often as wanted. A booking that fails does not hold up the rest.
export async function chargePastNights(pool: pg.Pool): Promise<number> {
  const due = await withPlatform(pool, async client => (await client.query(
    `SELECT DISTINCT b.id, b.tenant_id, b.checked_in_by, (now() AT TIME ZONE t.timezone)::date AS today
     FROM bookings b JOIN booking_nights n ON n.booking_id = b.id AND NOT n.charged JOIN tenants t ON t.id = b.tenant_id
     WHERE b.status = 'in_house' AND n.night < (now() AT TIME ZONE t.timezone)::date`)).rows);
  let charged = 0;
  const failed: unknown[] = [];
  for (const d of due) {
    await withTenant(pool, d.tenant_id, async client => {
      const b = await lockBooking(client, d.id);
      if (b?.status !== 'in_house' || !b.nights.some(n => !n.charged && n.night < d.today)) return;
      await client.query(`UPDATE rooms SET housekeeping = 'dirty' WHERE id = $1`, [b.roomId]);
      charged += await chargeNights(client, { user: { id: d.checked_in_by } as F.PgUser, tenantId: d.tenant_id }, b, d.today);
    }).catch(e => { failed.push(e); });
  }
  if (failed.length) throw new AggregateError(failed, `Night audit: ${failed.length} of ${due.length} bookings failed`);
  return charged;
}

// ---------- Report ----------
// Counts nights of guests who came, plus those still booked ahead. A room let twice in one night (the
// first guest left the day they came) is one room sold, with both prices.
export async function occupancy(db: Db, tenantId: string, q: { outletId: string | null; from: string; to: string }) {
  return withTenant(db, tenantId, async client => {
    const rooms = Number((await client.query('SELECT COUNT(*) AS n FROM rooms WHERE in_service AND ($1::uuid IS NULL OR outlet_id = $1)', [q.outletId])).rows[0].n);
    const daily = (await client.query(
      `SELECT d::date AS date, COUNT(DISTINCT b.room_id)::int AS sold, COALESCE(SUM(n.net_minor) FILTER (WHERE b.id IS NOT NULL), 0) AS revenue
       FROM generate_series($2::date, $3::date, interval '1 day') d
       LEFT JOIN booking_nights n ON n.${MINE} AND n.night = d::date
       LEFT JOIN bookings b ON b.id = n.booking_id AND (b.status IN ('in_house','checked_out') OR (b.status = 'booked' AND d::date >= $4::date)) AND ($1::uuid IS NULL OR b.outlet_id = $1)
       GROUP BY d ORDER BY d`, [q.outletId, q.from, q.to, await F.tenantToday(client, tenantId)])).rows.map(r => ({ date: r.date as string, sold: r.sold as number, revenueMinor: Number(r.revenue) }));
    const sold = daily.reduce((s, d) => s + d.sold, 0), revenueMinor = daily.reduce((s, d) => s + d.revenueMinor, 0);
    return {
      rooms, daily, sold, revenueMinor,
      occupancyBp: rooms ? Math.round((sold * 10000) / (rooms * daily.length)) : null,
      averageRateMinor: sold ? Math.round(revenueMinor / sold) : null,
      revenuePerRoomMinor: rooms ? Math.round(revenueMinor / (rooms * daily.length)) : null,
    };
  });
}
