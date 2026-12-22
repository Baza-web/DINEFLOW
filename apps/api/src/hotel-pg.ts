// Rooms, bookings and guest bills. A booking's bill ("folio") is the sum of folio_entries: positive
// means the guest owes money, negative means the hotel holds some of theirs. In the ledger that sum
// sits in 2300 Guest deposits until check-in and in 1150 Guest accounts from then on.
//
// Lock order: order -> booking -> room type -> room -> cash drawer -> stock -> journal.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withPlatform, withTenant, type Db } from './db.ts';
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
  id: string; number: number; outletId: string; roomId: string; roomNumber: string; roomTypeId: string; roomTypeName: string;
  guest: { id: string; name: string; phone: string | null; email: string | null };
  guestsCount: number; arrival: string; departure: string; status: 'booked' | 'in_house' | 'checked_out' | 'cancelled' | 'no_show';
  source: string; note: string | null; closedReason: string | null; createdAt: number;
  nights: { night: string; rateMinor: number; charged: boolean }[];
  entries: { id: string; kind: string; description: string; amountMinor: number; method: Method | null; orderId: string | null; by: string; at: number }[];
  // What is on the bill now, the nights still to be added to it, and the two together: what the
  // guest has left to pay for the whole stay (negative when they have paid too much).
  balanceMinor: number; toComeMinor: number; dueMinor: number;
}

const isLive = (status: string) => status === 'booked' || status === 'in_house';

async function viewsOf(client: pg.PoolClient, rows: any[]): Promise<Booking[]> {
  const ids = [rows.map(r => r.id)];
  const nights = Map.groupBy((await client.query('SELECT booking_id, night, rate_minor, charged FROM booking_nights WHERE booking_id = ANY($1) ORDER BY night', ids)).rows, r => r.booking_id as string);
  const entries = Map.groupBy((await client.query(
    'SELECT e.*, u.email FROM folio_entries e JOIN users u ON u.id = e.by WHERE e.booking_id = ANY($1) ORDER BY e.at, e.kind, e.description', ids)).rows, r => r.booking_id as string);
  return rows.map(r => {
    const own = (nights.get(r.id) ?? []).map(n => ({ night: n.night as string, rateMinor: Number(n.rate_minor), charged: n.charged as boolean }));
    const bill = (entries.get(r.id) ?? []).map(e => ({
      id: e.id, kind: e.kind, description: e.description, amountMinor: Number(e.amount_minor), method: e.method, orderId: e.order_id, by: e.email, at: e.at.getTime(),
    }));
    const balanceMinor = bill.reduce((s, e) => s + e.amountMinor, 0);
    const toComeMinor = isLive(r.status) ? own.reduce((s, n) => (n.charged ? s : s + n.rateMinor), 0) : 0;
    return {
      id: r.id, number: Number(r.number), outletId: r.outlet_id, roomId: r.room_id, roomNumber: r.room_number, roomTypeId: r.room_type_id, roomTypeName: r.room_type_name,
      guest: { id: r.guest_id, name: r.guest_name, phone: r.guest_phone, email: r.guest_email },
      guestsCount: r.guests_count, arrival: r.arrival, departure: r.departure, status: r.status, source: r.source, note: r.note,
      closedReason: r.closed_reason, createdAt: r.created_at.getTime(), nights: own, entries: bill,
      balanceMinor, toComeMinor, dueMinor: balanceMinor + toComeMinor,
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
  return (await viewsOf(client, (await client.query(`${SELECT} WHERE b.id = $1 FOR UPDATE OF b`, [id])).rows))[0];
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
    // The type is held as well, because bookings hold it while they look for a free room.
    const room = (await client.query('SELECT r.*, t.sleeps FROM rooms r JOIN room_types t ON t.id = r.room_type_id WHERE r.id = $1 FOR UPDATE', [id])).rows[0];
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

const FREE = `r.in_service AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.room_id = r.id AND b.status IN ('booked','in_house') AND daterange(b.arrival, b.departure) && daterange($2::date, $3::date))`;

export async function availability(db: Db, tenantId: string, outletId: string, arrival: string, departure: string) {
  return withTenant(db, tenantId, async client => {
    const types = (await client.query('SELECT id, name, sleeps FROM room_types WHERE outlet_id = $1 ORDER BY rate_minor, name', [outletId])).rows;
    const free = Map.groupBy((await client.query(`SELECT r.id, r.number, r.room_type_id, r.housekeeping FROM rooms r WHERE r.outlet_id = $1 AND ${FREE} ORDER BY length(r.number), r.number`, [outletId, arrival, departure])).rows, r => r.room_type_id as string);
    return Promise.all(types.map(async t => {
      const nights = await nightlyRates(client, t.id, arrival, departure);
      return {
        roomTypeId: t.id, name: t.name, sleeps: t.sleeps, nights, totalMinor: nights.reduce((s, n) => s + n.rateMinor, 0),
        rooms: (free.get(t.id) ?? []).map(r => ({ id: r.id, number: r.number, clean: r.housekeeping === 'clean' })),
      };
    }));
  });
}

// The database refuses overlapping stays outright; this turns that refusal into an answer. `work`
// must own its transaction, which the refusal has already ended.
async function overlapAs<T>(error: string, work: Promise<T>): Promise<T | Err> {
  try { return await work; } catch (e) {
    if ((e as { code?: string }).code === '23P01') return { error };
    throw e;
  }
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
    const dup = (await client.query(`${SELECT} WHERE b.idempotency_key = $1`, [input.idempotencyKey])).rows;
    if (dup[0]) return { booking: (await viewsOf(client, dup))[0]!, created: false };
    if (arrival < await F.tenantToday(client, ctx.tenantId)) return { error: 'arrival_in_past' };
    if (input.guestsCount > type.sleeps) return { error: 'too_many_guests' };
    const room = (await client.query(
      `SELECT r.id FROM rooms r WHERE r.room_type_id = $1 AND ($4::uuid IS NULL OR r.id = $4) AND ${FREE} ORDER BY length(r.number), r.number LIMIT 1`,
      [type.id, arrival, departure, input.roomId ?? null])).rows[0];
    if (!room) return { error: 'room_not_available' };
    const guestId = await resolveGuest(client, ctx.tenantId, input.guest);
    if (!guestId) return { error: 'invalid_guest' };

    const number = Number((await client.query(
      `INSERT INTO booking_number_seq (tenant_id, next_number) VALUES ($1, 2)
       ON CONFLICT (tenant_id) DO UPDATE SET next_number = booking_number_seq.next_number + 1 RETURNING next_number - 1 AS number`, [ctx.tenantId])).rows[0].number);
    const id = (await client.query(
      `INSERT INTO bookings (tenant_id, number, outlet_id, room_id, guest_id, guests_count, arrival, departure, source, note, created_by, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [ctx.tenantId, number, input.outletId, room.id, guestId, input.guestsCount, arrival, departure, input.source ?? 'direct', input.note ?? null, ctx.user.id, input.idempotencyKey])).rows[0].id;
    const nights = await nightlyRates(client, type.id, arrival, departure);
    await insertNights(client, ctx.tenantId, id, nights.map(n => ({ ...n, rateMinor: input.rateMinor ?? n.rateMinor })));
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'booking.create', entity: 'booking', entityId: id });
    return { booking: (await getBooking(client, ctx.tenantId, id))!, created: true };
  }));
}

const insertNights = (client: pg.PoolClient, tenantId: string, bookingId: string, nights: { night: string; rateMinor: number }[]) =>
  client.query(
    `INSERT INTO booking_nights (tenant_id, booking_id, night, rate_minor) SELECT $1, $2, * FROM unnest($3::date[], $4::bigint[]) ON CONFLICT (booking_id, night) DO NOTHING`,
    [tenantId, bookingId, nights.map(n => n.night), nights.map(n => n.rateMinor)]);

// Moves a stay to other dates or another room. Nights already agreed keep their price unless
// `reprice` asks for the new room's; added nights get the price that applies to them.
export async function changeBooking(pool: pg.Pool, ctx: Ctx, id: string, to: { roomId?: string; arrival?: string; departure?: string; reprice?: boolean }): Promise<Booking | Err> {
  return overlapAs('room_not_available', withTenant(pool, ctx.tenantId, async client => {
    const b = await lockBooking(client, id);
    if (!b) return { error: 'not_found' };
    if (!isLive(b.status)) return { error: 'booking_closed' };
    const today = await F.tenantToday(client, ctx.tenantId);
    const arrival = to.arrival ?? b.arrival, departure = to.departure ?? b.departure, roomId = to.roomId ?? b.roomId;
    if (arrival !== b.arrival && b.status === 'in_house') return { error: 'already_arrived' };
    if (arrival !== b.arrival && arrival < today) return { error: 'arrival_in_past' };
    if (departure <= arrival || departure < today) return { error: 'invalid_dates' };

    const target = (await client.query('SELECT r.id, r.housekeeping, r.in_service, r.room_type_id, r.outlet_id, t.sleeps FROM rooms r JOIN room_types t ON t.id = r.room_type_id WHERE r.id = $1 FOR UPDATE', [roomId])).rows[0];
    if (!target || target.outlet_id !== b.outletId) return { error: 'invalid_room' };
    const moving = roomId !== b.roomId;
    if (moving) {
      if (!target.in_service) return { error: 'room_not_available' };
      if (b.guestsCount > target.sleeps) return { error: 'too_many_guests' };
      if (b.status === 'in_house') {
        if (target.housekeeping !== 'clean') return { error: 'room_not_clean' };
        if (await occupied(client, roomId)) return { error: 'room_occupied' };
      }
    }
    await client.query('UPDATE bookings SET room_id = $2, arrival = $3, departure = $4 WHERE id = $1', [id, roomId, arrival, departure]);
    if (moving && b.status === 'in_house') await client.query(`UPDATE rooms SET housekeeping = 'dirty' WHERE id = $1`, [b.roomId]);
    await client.query('DELETE FROM booking_nights WHERE booking_id = $1 AND NOT charged AND ($4 OR night < $2 OR night >= $3)', [id, arrival, departure, to.reprice === true]);
    await insertNights(client, ctx.tenantId, id, await nightlyRates(client, target.room_type_id, arrival, departure));
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'booking.change', entity: 'booking', entityId: id });
    return (await getBooking(client, ctx.tenantId, id))!;
  }));
}

const occupied = async (client: pg.PoolClient, roomId: string) =>
  (await client.query(`SELECT 1 FROM bookings WHERE room_id = $1 AND status = 'in_house'`, [roomId])).rows.length > 0;

// ---------- The guest's bill ----------
interface Entry { kind: string; description: string; amountMinor: number; method?: Method; orderId?: string; idempotencyKey?: string }

async function addEntry(client: pg.PoolClient, ctx: Ctx, bookingId: string, e: Entry): Promise<string> {
  return (await client.query(
    'INSERT INTO folio_entries (tenant_id, booking_id, kind, description, amount_minor, method, order_id, by, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
    [ctx.tenantId, bookingId, e.kind, e.description, e.amountMinor, e.method ?? null, e.orderId ?? null, ctx.user.id, e.idempotencyKey ?? null])).rows[0].id;
}

// Adds a line to the bill and posts it against `account`. The guest's side is deposits before
// check-in and their account after it.
async function post(client: pg.PoolClient, ctx: Ctx, b: Booking, e: Entry, account: string) {
  const entryId = await addEntry(client, ctx, b.id, e);
  const guestSide = b.status === 'booked' ? '2300' : '1150';
  const amount = Math.abs(e.amountMinor);
  const [dr, cr] = e.amountMinor > 0 ? [guestSide, account] : [account, guestSide];
  await autoPost(client, ctx.tenantId, `${e.description} (booking #${b.number}, room ${b.roomNumber})`, `folio_${e.kind}`, `folio:${entryId}`, ctx.user.id, [[dr, 'dr', amount], [cr, 'cr', amount]]);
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
    const seen = (await client.query('SELECT booking_id FROM folio_entries WHERE idempotency_key = $1', [key])).rows[0];
    if (seen) return seen.booking_id === id ? b : { error: 'conflict' };
    return (await change(client, b)) ?? (await getBooking(client, ctx.tenantId, id))!;
  });
}

export const addCharge = (db: Db, ctx: Ctx, id: string, e: { description: string; amountMinor: number; idempotencyKey: string }) =>
  billChange(db, ctx, id, e.idempotencyKey, async (client, b) => {
    if (b.status !== 'in_house') return { error: 'guest_not_in_house' };
    await post(client, ctx, b, { ...e, kind: 'extra' }, '4400');
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'folio.charge', entity: 'booking', entityId: id });
  });

export const takeOff = (db: Db, ctx: Ctx, id: string, e: { reason: string; amountMinor: number; idempotencyKey: string }) =>
  billChange(db, ctx, id, e.idempotencyKey, async (client, b) => {
    if (b.status !== 'in_house') return { error: 'guest_not_in_house' };
    if (e.amountMinor > b.dueMinor) return { error: 'exceeds_outstanding' };
    await post(client, ctx, b, { kind: 'adjustment', description: `Taken off: ${e.reason}`, amountMinor: -e.amountMinor, idempotencyKey: e.idempotencyKey }, '4100');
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
// settled, so the same amount is first taken off it.
export const refund = (db: Db, ctx: Ctx, id: string, e: { method: Method; amountMinor: number; reason: string; idempotencyKey: string }) =>
  billChange(db, ctx, id, e.idempotencyKey, async (client, b) => {
    if (b.status === 'cancelled' || b.status === 'no_show') return { error: 'booking_closed' };
    if (isLive(b.status)) {
      if (e.amountMinor > -b.dueMinor) return { error: 'exceeds_refundable' };
    } else {
      const paid = -b.entries.reduce((s, x) => (x.kind === 'payment' || x.kind === 'refund' ? s + x.amountMinor : s), 0);
      if (e.amountMinor > paid) return { error: 'exceeds_refundable' };
      await post(client, ctx, b, { kind: 'adjustment', description: `Taken off: ${e.reason}`, amountMinor: -e.amountMinor }, '4100');
    }
    await moveMoney(client, ctx, b, { kind: 'refund', method: e.method, description: `Refund (${e.method}): ${e.reason}`, amountMinor: e.amountMinor, idempotencyKey: e.idempotencyKey });
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'folio.refund', entity: 'booking', entityId: id });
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
    await addEntry(client, ctx, b.id, { kind: 'night', description: `Room ${b.roomNumber}, night of ${n.night}`, amountMinor: n.rateMinor });
    await autoPost(client, ctx.tenantId, `Room ${b.roomNumber}, booking #${b.number}`, 'room_night', `night:${b.id}:${n.night}`, ctx.user.id, [['1150', 'dr', n.rateMinor], ['4300', 'cr', n.rateMinor]], n.night);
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
    if (today >= b.departure) return { error: 'stay_is_over' };
    const room = (await client.query('SELECT housekeeping FROM rooms WHERE id = $1 FOR UPDATE', [b.roomId])).rows[0];
    if (await occupied(client, b.roomId)) return { error: 'room_occupied' };
    if (room.housekeeping !== 'clean') return { error: 'room_not_clean' };
    await client.query(`UPDATE bookings SET status = 'in_house', checked_in_by = $2, checked_in_at = now() WHERE id = $1`, [id, ctx.user.id]);
    const deposit = -b.balanceMinor;
    await autoPost(client, ctx.tenantId, `Deposit used at check-in, booking #${b.number}`, 'check_in', `check_in:${id}`, ctx.user.id, [['2300', 'dr', deposit], ['1150', 'cr', deposit]]);
    await chargeNights(client, ctx, { ...b, status: 'in_house' }, today);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'booking.check_in', entity: 'booking', entityId: id });
    return (await getBooking(client, ctx.tenantId, id))!;
  });
}

export async function checkOut(db: Db, ctx: Ctx, id: string): Promise<Booking | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const b = await lockBooking(client, id);
    if (!b) return { error: 'not_found' };
    if (b.status === 'checked_out') return b;
    if (b.status !== 'in_house') return { error: 'guest_not_in_house' };
    const today = await F.tenantToday(client, ctx.tenantId);
    // Someone who arrived today pays for tonight even if they leave today.
    if (today < b.departure && !(today === b.arrival && b.nights.length === 1)) return { error: 'leaving_early' };
    if (b.dueMinor !== 0) return { error: 'bill_not_settled' };
    await chargeNights(client, ctx, b, b.departure);
    await client.query(`UPDATE bookings SET status = 'checked_out', checked_out_at = now() WHERE id = $1`, [id]);
    await client.query(`UPDATE rooms SET housekeeping = 'dirty' WHERE id = $1`, [b.roomId]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'booking.check_out', entity: 'booking', entityId: id });
    return (await getBooking(client, ctx.tenantId, id))!;
  });
}

// Ends a booking whose guest is not coming. The hotel keeps `keepMinor` of what they paid and gives
// back the rest.
export async function closeBooking(db: Db, ctx: Ctx, id: string, how: { status: 'cancelled' | 'no_show'; keepMinor: number; method?: Method; reason: string }): Promise<Booking | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const b = await lockBooking(client, id);
    if (!b) return { error: 'not_found' };
    if (b.status === how.status) return b;
    if (b.status !== 'booked') return { error: b.status === 'in_house' ? 'already_arrived' : 'booking_closed' };
    if (how.status === 'no_show' && await F.tenantToday(client, ctx.tenantId) < b.arrival) return { error: 'not_arrival_day' };
    const back = -b.balanceMinor - how.keepMinor;
    if (back < 0) return { error: 'exceeds_deposit' };
    if (back > 0 && !how.method) return { error: 'refund_method_needed' };
    if (how.keepMinor > 0) await post(client, ctx, b, { kind: 'cancellation', description: how.status === 'no_show' ? 'Kept: guest did not arrive' : 'Kept: booking cancelled', amountMinor: how.keepMinor }, '4500');
    if (back > 0) await moveMoney(client, ctx, b, { kind: 'refund', method: how.method!, description: `Refund (${how.method}): ${how.reason}`, amountMinor: back });
    await client.query('UPDATE bookings SET status = $2, closed_reason = $3 WHERE id = $1', [id, how.status, how.reason]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: `booking.${how.status}`, entity: 'booking', entityId: id });
    return (await getBooking(client, ctx.tenantId, id))!;
  });
}

// The night audit: once a night has passed where the hotel is, it goes on the bill and the room needs
// a clean. Safe to run at any time and as often as wanted.
export async function chargePastNights(pool: pg.Pool): Promise<number> {
  const due = await withPlatform(pool, async client => (await client.query(
    `SELECT DISTINCT b.id, b.tenant_id, b.checked_in_by, (now() AT TIME ZONE t.timezone)::date AS today
     FROM bookings b JOIN booking_nights n ON n.booking_id = b.id AND NOT n.charged JOIN tenants t ON t.id = b.tenant_id
     WHERE b.status = 'in_house' AND n.night < (now() AT TIME ZONE t.timezone)::date`)).rows);
  let charged = 0;
  for (const d of due) {
    await withTenant(pool, d.tenant_id, async client => {
      const b = await lockBooking(client, d.id);
      if (b?.status !== 'in_house') return;
      const n = await chargeNights(client, { user: { id: d.checked_in_by } as F.PgUser, tenantId: d.tenant_id }, b, d.today);
      if (n) await client.query(`UPDATE rooms SET housekeeping = 'dirty' WHERE id = $1`, [b.roomId]);
      charged += n;
    });
  }
  return charged;
}

// ---------- Report ----------
// `sold` counts nights of guests who came, plus those still booked ahead.
export async function occupancy(db: Db, tenantId: string, q: { outletId: string | null; from: string; to: string }) {
  return withTenant(db, tenantId, async client => {
    const rooms = Number((await client.query('SELECT COUNT(*) AS n FROM rooms WHERE in_service AND ($1::uuid IS NULL OR outlet_id = $1)', [q.outletId])).rows[0].n);
    const daily = (await client.query(
      `SELECT d::date AS date, COUNT(b.id)::int AS sold, COALESCE(SUM(n.rate_minor) FILTER (WHERE b.id IS NOT NULL), 0) AS revenue
       FROM generate_series($2::date, $3::date, interval '1 day') d
       LEFT JOIN booking_nights n ON n.night = d::date
       LEFT JOIN bookings b ON b.id = n.booking_id AND b.status IN ('booked','in_house','checked_out') AND ($1::uuid IS NULL OR b.outlet_id = $1)
       GROUP BY d ORDER BY d`, [q.outletId, q.from, q.to])).rows.map(r => ({ date: r.date as string, sold: r.sold as number, revenueMinor: Number(r.revenue) }));
    const sold = daily.reduce((s, d) => s + d.sold, 0), revenueMinor = daily.reduce((s, d) => s + d.revenueMinor, 0);
    return {
      rooms, daily, sold, revenueMinor,
      occupancyBp: rooms ? Math.round((sold * 10000) / (rooms * daily.length)) : null,
      averageRateMinor: sold ? Math.round(revenueMinor / sold) : null,
      revenuePerRoomMinor: rooms ? Math.round(revenueMinor / (rooms * daily.length)) : null,
    };
  });
}
