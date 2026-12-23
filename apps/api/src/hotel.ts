import type { IncomingMessage, ServerResponse } from 'node:http';
import * as F from './foundation.ts';
import { guestInput, searchGuests } from './guests-pg.ts';
import * as H from './hotel-pg.ts';
import type { Deps } from './restaurant.ts';
import { dateRange, isDate, isMinor, isPosInt } from './validate.ts';

const MODULE = 'hotel';
const METHODS = new Set(['cash', 'card', 'bank']);
const daysBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;

export async function hotelRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const { pool, authorize, send, readJson, str } = d;
  const path = url.pathname;
  if (!path.startsWith('/hotel/') && path !== '/guests') return false;
  const route = `${req.method} ${path}`;
  const bad = (error = 'invalid_input') => { send(res, 400, { error }); return true; };
  const reply = (r: object, created = false) => {
    if ('error' in r) send(res, r.error === 'not_found' ? 404 : String(r.error).endsWith('_needs_permission') ? 403 : String(r.error).startsWith('invalid_') ? 400 : 409, { error: r.error });
    else send(res, created ? 201 : 200, r);
    return true;
  };
  const may = async (permission: string) => {
    const c = await authorize(req, MODULE, permission);
    if ('error' in c) { send(res, c.status, { error: c.error }); return undefined; }
    return c;
  };
  const allowed = async (permission: string) => !('error' in await authorize(req, MODULE, permission));
  const short = (v: unknown, max: number) => { const s = str(v); return s && s.length <= max ? s : undefined; };
  const outletId = url.searchParams.get('outletId');

  // Guests are shared with table reservations, so either permission will do.
  if (route === 'GET /guests') {
    const hotel = await authorize(req, MODULE, 'hotel.booking.view');
    const c = 'error' in hotel ? await authorize(req, 'dining', 'dining.reservation.view') : hotel;
    if ('error' in c) { send(res, c.status, { error: c.error }); return true; }
    const q = str(url.searchParams.get('q'));
    send(res, 200, q ? await searchGuests(pool, c.tenantId, q) : []);
    return true;
  }

  // ---------- Rooms ----------
  if (route === 'GET /hotel/setup') {
    // Housekeeping needs the rooms, but not who is in them.
    const seen = await authorize(req, MODULE, 'hotel.booking.view');
    const c = 'error' in seen ? await may('hotel.housekeeping.update') : seen;
    return c ? reply(await H.setup(pool, c.tenantId, outletId)) : true;
  }

  const type = /^\/hotel\/room-types(?:\/([\w-]+))?$/.exec(path);
  if (type && req.method === 'POST') {
    const c = await may('hotel.room.manage');
    if (!c) return true;
    const b = await readJson(req);
    const name = short(b.name, 60);
    const weekendRateMinor = b.weekendRateMinor ?? null;
    const supplies = (Array.isArray(b.supplies) ? b.supplies : []) as { ingredientId?: unknown; qty?: unknown }[];
    if (!name || !isPosInt(b.sleeps) || b.sleeps > 20 || !isMinor(b.rateMinor) || (weekendRateMinor !== null && !isMinor(weekendRateMinor))
      || supplies.some(s => !str(s?.ingredientId) || !isPosInt(s.qty)) || new Set(supplies.map(s => s.ingredientId)).size !== supplies.length) return bad();
    if (!type[1] && !(await F.getOutlet(pool, c.tenantId, String(b.outletId)))) return bad('invalid_outlet');
    return reply(await H.saveRoomType(pool, c, type[1] ?? null, String(b.outletId), {
      name, sleeps: b.sleeps, rateMinor: b.rateMinor, weekendRateMinor, supplies: supplies.map(s => ({ ingredientId: String(s.ingredientId), qty: Number(s.qty) })),
    }), !type[1]);
  }

  if (route === 'POST /hotel/rates') {
    const c = await may('hotel.room.manage');
    if (!c) return true;
    const b = await readJson(req);
    const name = short(b.name, 60), roomTypeId = str(b.roomTypeId);
    if (!name || !roomTypeId || !isDate(b.firstNight) || !isDate(b.lastNight) || b.lastNight < b.firstNight || !isMinor(b.rateMinor)) return bad();
    return reply(await H.addRate(pool, c, { roomTypeId, name, firstNight: b.firstNight, lastNight: b.lastNight, rateMinor: b.rateMinor }), true);
  }
  const rate = /^\/hotel\/rates\/([\w-]+)\/remove$/.exec(path);
  if (rate && req.method === 'POST') {
    const c = await may('hotel.room.manage');
    return c ? reply(await H.removeRate(pool, c, rate[1]!)) : true;
  }

  if (route === 'POST /hotel/rooms') {
    const c = await may('hotel.room.manage');
    if (!c) return true;
    const b = await readJson(req);
    const roomTypeId = str(b.roomTypeId);
    const numbers = (Array.isArray(b.numbers) ? b.numbers : []).map(n => short(n, 10));
    if (!roomTypeId || numbers.length === 0 || numbers.length > 200 || !numbers.every(n => n !== undefined) || new Set(numbers.map(n => n.toLowerCase())).size !== numbers.length) return bad();
    return reply(await H.addRooms(pool, c, roomTypeId, numbers), true);
  }
  const room = /^\/hotel\/rooms\/([\w-]+)(\/housekeeping)?$/.exec(path);
  if (room && req.method === 'POST') {
    const c = await may(room[2] ? 'hotel.housekeeping.update' : 'hotel.room.manage');
    if (!c) return true;
    const b = await readJson(req);
    if (room[2]) return b.status === 'clean' || b.status === 'dirty' ? reply(await H.setHousekeeping(pool, c, room[1]!, b.status)) : bad();
    if (b.inService !== undefined && typeof b.inService !== 'boolean') return bad();
    return reply(await H.updateRoom(pool, c, room[1]!, { roomTypeId: str(b.roomTypeId), inService: b.inService as boolean | undefined }));
  }

  // ---------- Looking things up ----------
  if (route === 'GET /hotel/availability') {
    const c = await may('hotel.booking.view');
    if (!c) return true;
    const [arrival, departure] = [url.searchParams.get('arrival'), url.searchParams.get('departure')];
    if (!outletId || !isDate(arrival) || !isDate(departure) || departure <= arrival || daysBetween(arrival, departure) > 365) return bad('invalid_dates');
    return reply(await H.availability(pool, c.tenantId, outletId, arrival, departure));
  }
  if (route === 'GET /hotel/in-house') {
    const c = await may('pos.payment.create');
    return c ? reply(await H.inHouse(pool, c.tenantId)) : true;
  }
  if (route === 'GET /hotel/report' || route === 'GET /hotel/bookings') {
    const report = path === '/hotel/report';
    const c = await may(report ? 'report.sales.view' : 'hotel.booking.view');
    if (!c) return true;
    const q = str(url.searchParams.get('q'));
    if (!report && q) return reply(await H.searchBookings(pool, c.tenantId, outletId, q));
    const range = dateRange(url);
    if (!range || daysBetween(range.from, range.to) > 366) return bad('invalid_period');
    return reply(await (report ? H.occupancy : H.listBookings)(pool, c.tenantId, { outletId, ...range }));
  }

  // ---------- Bookings ----------
  if (route === 'POST /hotel/bookings') {
    const c = await may('hotel.booking.manage');
    if (!c) return true;
    const b = await readJson(req);
    const idempotencyKey = str(b.idempotencyKey), guest = guestInput(b.guest, str);
    const [roomId, roomTypeId, note, source] = [str(b.roomId), str(b.roomTypeId), str(b.note), str(b.source)];
    if (!idempotencyKey || !guest || (!roomId && !roomTypeId) || !isPosInt(b.guestsCount) || (note?.length ?? 0) > 500 || (source?.length ?? 0) > 40) return bad();
    if (!isDate(b.arrival) || !isDate(b.departure) || b.departure <= b.arrival || daysBetween(b.arrival, b.departure) > 365) return bad('invalid_dates');
    if (b.rateMinor !== undefined) {
      if (!isMinor(b.rateMinor)) return bad();
      if (!(await may('hotel.rate.override'))) return true;
    }
    const r = await H.createBooking(pool, c, {
      idempotencyKey, outletId: String(b.outletId), roomId, roomTypeId, arrival: b.arrival, departure: b.departure,
      guest, guestsCount: b.guestsCount, source, note, rateMinor: b.rateMinor as number | undefined,
    });
    return 'error' in r ? reply(r) : reply(r.booking, r.created);
  }

  const m = /^\/hotel\/bookings\/([\w-]+)(?:\/(change|check-in|undo-check-in|check-out|undo|cancel|no-show|charges|adjustments|payments|refunds))?$/.exec(path);
  if (!m) return false;
  const [, id, action] = m as unknown as [string, string, string | undefined];
  if (!action) {
    if (req.method !== 'GET') return false;
    const c = await may('hotel.booking.view');
    return c ? reply((await H.getBooking(pool, c.tenantId, id)) ?? { error: 'not_found' }) : true;
  }
  if (req.method !== 'POST') return false;
  const c = await may(({ charges: 'hotel.folio.charge', payments: 'hotel.folio.payment', adjustments: 'hotel.folio.adjust', undo: 'hotel.folio.adjust', refunds: 'hotel.folio.adjust' } as Record<string, string>)[action] ?? 'hotel.booking.manage');
  if (!c) return true;
  const b = await readJson(req);
  const method = METHODS.has(b.method as string) ? (b.method as H.Method) : undefined;
  const reason = short(b.reason, 200);

  if (action === 'check-in') return reply(await H.checkIn(pool, c, id));
  if (action === 'undo-check-in') return reply(await H.undoCheckIn(pool, c, id));
  if (action === 'undo') {
    const entryId = str(b.entryId);
    return entryId && reason && (b.method === undefined || method) ? reply(await H.undoEntry(pool, c, id, { entryId, reason, method })) : bad();
  }
  if (action === 'check-out') return reply(await H.checkOut(pool, c, id, { leftOnTime: b.leftOnTime === true }));
  if (action === 'change') {
    if ((b.arrival !== undefined && !isDate(b.arrival)) || (b.departure !== undefined && !isDate(b.departure))) return bad('invalid_dates');
    return reply(await H.changeBooking(pool, c, id, { roomId: str(b.roomId), arrival: b.arrival as string | undefined, departure: b.departure as string | undefined, reprice: b.reprice === true, maySetPrice: await allowed('hotel.rate.override') }));
  }
  if (action === 'cancel' || action === 'no-show') {
    const keepMinor = b.keepMinor ?? 0;
    if (!reason || !isMinor(keepMinor)) return bad();
    return reply(await H.closeBooking(pool, c, id, { status: action === 'cancel' ? 'cancelled' : 'no_show', keepMinor, method, reason, mayPayBack: await allowed('hotel.folio.adjust') }));
  }

  const idempotencyKey = str(b.idempotencyKey);
  const { amountMinor } = b;
  if (!idempotencyKey || !isPosInt(amountMinor)) return bad();
  if (action === 'charges') {
    const description = short(b.description, 100);
    return description ? reply(await H.addCharge(pool, c, id, { description, amountMinor, idempotencyKey }), true) : bad();
  }
  if (action === 'adjustments') return reason ? reply(await H.takeOff(pool, c, id, { reason, amountMinor, idempotencyKey }), true) : bad();
  if (!method) return bad();
  if (action === 'payments') return reply(await H.takePayment(pool, c, id, { method, amountMinor, idempotencyKey }), true);
  return reason ? reply(await H.refund(pool, c, id, { method, reason, amountMinor, idempotencyKey }), true) : bad();
}
