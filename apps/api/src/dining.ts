import type { IncomingMessage, ServerResponse } from 'node:http';
import * as D from './dining-pg.ts';
import * as F from './foundation.ts';
import { guestInput } from './guests-pg.ts';
import type { Deps } from './restaurant.ts';
import { isDate, isPosInt } from './validate.ts';

const MODULE = 'dining';
const isTime = (v: unknown): v is string => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const isStay = (v: unknown): v is number => isPosInt(v) && v >= 15 && v <= 720;
const STATUS = { seat: 'seated', finish: 'done', cancel: 'cancelled', 'no-show': 'no_show' } as const;

export async function diningRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const { pool, authorize, send, readJson, str } = d;
  const path = url.pathname;
  if (!path.startsWith('/dining/')) return false;
  const route = `${req.method} ${path}`;
  const bad = (error = 'invalid_input') => { send(res, 400, { error }); return true; };
  const reply = (r: object, created = false) => {
    if ('error' in r) send(res, r.error === 'not_found' ? 404 : String(r.error).startsWith('invalid_') ? 400 : 409, { error: r.error });
    else send(res, created ? 201 : 200, r);
    return true;
  };
  const may = async (permission: string) => {
    const c = await authorize(req, MODULE, permission);
    if ('error' in c) { send(res, c.status, { error: c.error }); return undefined; }
    return c;
  };
  const q = url.searchParams;
  const outletId = q.get('outletId');

  if (route === 'GET /dining/outlets') {
    const c = await may('dining.reservation.view');
    return c ? reply(await D.outletsWithTables(pool, c.tenantId)) : true;
  }
  if (route === 'GET /dining/tables') {
    const c = await may('dining.reservation.view');
    if (!c) return true;
    return outletId ? reply(await D.floor(pool, c.tenantId, outletId)) : bad('invalid_outlet');
  }
  const table = /^\/dining\/tables(?:\/([\w-]+))?$/.exec(path);
  if (table && req.method === 'POST') {
    const c = await may('dining.table.manage');
    if (!c) return true;
    const b = await readJson(req);
    const label = str(b.label), area = str(b.area) ?? 'Main', active = b.active ?? true;
    if (!label || label.length > 20 || area.length > 40 || !isPosInt(b.seats) || b.seats > 100 || typeof active !== 'boolean') return bad();
    if (!table[1] && !(await F.getOutlet(pool, c.tenantId, String(b.outletId)))) return bad('invalid_outlet');
    return reply(await D.saveTable(pool, c, table[1] ?? null, String(b.outletId), { label, area, seats: b.seats, active }), !table[1]);
  }

  if (route === 'GET /dining/free') {
    const c = await may('dining.reservation.view');
    if (!c) return true;
    const [date, time, party, minutes] = [q.get('date'), q.get('time'), Number(q.get('party')), Number(q.get('minutes') ?? D.USUAL_MINUTES)];
    if (!outletId || !isDate(date) || !isTime(time) || !isPosInt(party) || !isStay(minutes)) return bad();
    return reply(await D.free(pool, c.tenantId, { outletId, date, time, party, minutes }));
  }
  if (route === 'GET /dining/reservations') {
    const c = await may('dining.reservation.view');
    if (!c) return true;
    const date = q.get('date') ?? await F.tenantToday(pool, c.tenantId);
    return isDate(date) ? reply(await D.listDay(pool, c.tenantId, outletId, date)) : bad('invalid_period');
  }
  if (route === 'POST /dining/reservations') {
    const c = await may('dining.reservation.manage');
    if (!c) return true;
    const b = await readJson(req);
    const idempotencyKey = str(b.idempotencyKey), guest = guestInput(b.guest, str), note = str(b.note), minutes = b.minutes ?? D.USUAL_MINUTES;
    if (!idempotencyKey || !guest || !isDate(b.date) || !isTime(b.time) || !isStay(minutes) || !isPosInt(b.party) || b.party > 500 || (note?.length ?? 0) > 300) return bad();
    const r = await D.reserve(pool, c, { idempotencyKey, guest, note, minutes, date: b.date, time: b.time, party: b.party, outletId: String(b.outletId), tableId: str(b.tableId) });
    return 'error' in r ? reply(r) : reply(r.reservation, r.created);
  }

  const m = /^\/dining\/reservations\/([\w-]+)\/(change|seat|finish|cancel|no-show)$/.exec(path);
  if (!m || req.method !== 'POST') return false;
  const c = await may('dining.reservation.manage');
  if (!c) return true;
  const [, id, action] = m as unknown as [string, string, 'change' | keyof typeof STATUS];
  if (action !== 'change') return reply(await D.move(pool, c, id, STATUS[action]));
  const b = await readJson(req);
  if ((b.date !== undefined && !isDate(b.date)) || (b.time !== undefined && !isTime(b.time)) || (b.minutes !== undefined && !isStay(b.minutes))
    || (b.party !== undefined && (!isPosInt(b.party) || b.party > 500)) || (b.note !== undefined && (typeof b.note !== 'string' || b.note.length > 300))) return bad();
  return reply(await D.change(pool, c, id, { date: b.date as string | undefined, time: b.time as string | undefined, minutes: b.minutes as number | undefined, party: b.party as number | undefined, note: (b.note as string | undefined)?.trim(), tableId: str(b.tableId) }));
}
