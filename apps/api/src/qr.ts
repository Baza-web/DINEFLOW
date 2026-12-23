// Ordering from a guest's own phone. The /guest/ routes are the only ones open to anyone without
// signing in, so they answer only to a code, take little, and never create an order themselves.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readLine } from './menu.ts';
import type { LineInput } from './menu-pg.ts';
import * as Q from './qr-pg.ts';
import type { Deps } from './restaurant.ts';
import { isMinor } from './validate.ts';

const MODES = new Set(['off', 'menu', 'order']);

export async function qrRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const { pool, authorize, send, readJson, str, tooMany } = d;
  const path = url.pathname, route = `${req.method} ${path}`;
  const answer = (status: number, body: unknown) => { send(res, status, body); return true; };
  const reply = (r: object, created = false) => ('error' in r ? answer(r.error === 'not_found' ? 404 : 409, { error: r.error }) : answer(created ? 201 : 200, r));

  const mine = /^\/guest\/orders\/([\w-]+)(\/cancel)?$/.exec(path);
  if (mine) {
    if (req.method !== (mine[2] ? 'POST' : 'GET')) return false;
    const r = await Q.guestOrder(pool, mine[1], !!mine[2]);
    return r ? answer(200, r) : answer(404, { error: 'not_found' });
  }
  const guest = /^\/guest\/([^/]+)(\/orders)?$/.exec(path);
  if (guest) {
    const [, code, orders] = guest;
    const place = Q.isCode(code) ? await Q.placeOf(pool, code) : undefined;
    if (!place) return answer(404, { error: 'code_not_found' });
    if (tooMany(`guest|${place.codeId}`, 3000)) return answer(429, { error: 'too_many_attempts' });
    const { business, outlet, table, currency, mode } = place;
    if (req.method === 'GET' && !orders) return answer(200, { business, outlet, table, currency, mode, ...await Q.menuFor(pool, place) });
    if (req.method !== 'POST' || !orders) return false;
    const b = await readJson(req, 50_000);
    const idempotencyKey = str(b.idempotencyKey), guestName = str(b.guestName), note = str(b.note);
    const raw = Array.isArray(b.items) && b.items.length > 0 && b.items.length <= 30 ? b.items as Record<string, unknown>[] : undefined;
    const items = raw?.map(l => {
      const line = l && typeof l === 'object' ? readLine(l, str) : undefined;
      return line && typeof l.qty === 'number' && Number.isInteger(l.qty) && l.qty >= 1 && l.qty <= 99 ? { ...line, qty: l.qty } : undefined;
    });
    if (!idempotencyKey || idempotencyKey.length > 60 || !items || items.some(i => !i) || !isMinor(b.totalMinor) || (note?.length ?? 0) > 200 || (guestName?.length ?? 0) > 40) return answer(400, { error: 'invalid_input' });
    // Without a table, a name is the only way to call the guest.
    if (!table && !guestName) return answer(400, { error: 'name_needed' });
    const r = await Q.ask(pool, place, { idempotencyKey, items: items as LineInput[], guestName, note, totalMinor: b.totalMinor }, () => tooMany(`guest-order|${place.codeId}`, table ? 20 : 60));
    return 'error' in r ? (r.error === 'too_many_attempts' ? answer(429, { error: r.error }) : reply(r)) : reply(r.order!, r.created);
  }

  if (!path.startsWith('/qr/')) return false;
  const may = async (permission: string) => {
    const c = await authorize(req, 'pos', permission);
    if ('error' in c) { answer(c.status, { error: c.error }); return undefined; }
    return c;
  };
  if (route === 'GET /qr/orders') {
    const c = await may('pos.order.view');
    return c ? answer(200, await Q.waiting(pool, c.tenantId)) : true;
  }
  const decide = /^\/qr\/orders\/([\w-]+)\/(accept|decline)$/.exec(path);
  if (decide && req.method === 'POST') {
    const c = await may('pos.order.create');
    if (!c) return true;
    if (decide[2] === 'accept') return reply(await Q.accept(pool, c, decide[1]));
    const reason = str((await readJson(req)).reason);
    return reason && reason.length > 100 ? answer(400, { error: 'invalid_input' }) : reply(await Q.decline(pool, c, decide[1], reason));
  }
  const outlet = /^\/qr\/outlets\/([\w-]+)$/.exec(path);
  if (outlet) {
    const c = await may(req.method === 'POST' ? 'menu.item.update' : 'menu.item.view');
    if (!c) return true;
    if (req.method === 'GET') return reply(await Q.codesOf(pool, c.tenantId, outlet[1]));
    if (req.method !== 'POST') return false;
    const { mode } = await readJson(req);
    return typeof mode === 'string' && MODES.has(mode) ? reply(await Q.setMode(pool, c, outlet[1], mode as Q.QrMode)) : answer(400, { error: 'invalid_input' });
  }
  const renew = /^\/qr\/codes\/([\w-]+)\/renew$/.exec(path);
  if (renew && req.method === 'POST') {
    const c = await may('menu.item.update');
    return c ? reply(await Q.renewCode(pool, c, renew[1])) : true;
  }
  return false;
}
