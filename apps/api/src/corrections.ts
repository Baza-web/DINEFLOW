import type { IncomingMessage, ServerResponse } from 'node:http';
import * as C from './corrections-pg.ts';
import type { Deps } from './restaurant.ts';
import { isMinor, isPosInt } from './validate.ts';

// What each correction takes: usually the right that the mistake itself was made with.
const UNDO: [RegExp, module: string, permission: string, (pool: Deps['pool'], ctx: Parameters<typeof C.cancelInvoice>[1], id: string, reason: string) => Promise<object>][] = [
  [/^\/cash-movements\/([\w-]+)\/undo$/, 'pos', 'pos.shift.manage', C.undoCashMovement],
  [/^\/supplier-invoices\/([\w-]+)\/cancel$/, 'procurement', 'proc.invoice.create', C.cancelInvoice],
  [/^\/supplier-payments\/([\w-]+)\/undo$/, 'procurement', 'proc.invoice.pay', C.undoSupplierPayment],
  [/^\/stock\/receipts\/([\w-]+)\/undo$/, 'inventory', 'inv.stock.receive', C.undoStockReceipt],
];

export async function correctionRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  const { pool, authorize, send, readJson, str } = d;
  if (req.method !== 'POST') return false;
  const bad = () => { send(res, 400, { error: 'invalid_input' }); return true; };
  const reply = (r: object) => { send(res, 'error' in r ? (r.error === 'not_found' ? 404 : 409) : 200, r); return true; };
  const start = async (module: string, permission: string) => {
    const c = await authorize(req, module, permission);
    if ('error' in c) { send(res, c.status, { error: c.error }); return undefined; }
    const b = await readJson(req), reason = str(b.reason);
    return { c, b, reason: reason && reason.length <= 200 ? reason : undefined };
  };

  for (const [pattern, module, permission, undo] of UNDO) {
    const id = pattern.exec(path)?.[1];
    if (!id) continue;
    const s = await start(module, permission);
    return !s || (s.reason ? reply(await undo(pool, s.c, id, s.reason)) : bad());
  }

  const recount = /^\/shifts\/([\w-]+)\/recount$/.exec(path);
  if (recount) {
    const s = await start('pos', 'pos.shift.manage');
    if (!s) return true;
    const { countedMinor, bankedMinor = 0 } = s.b;
    if (!s.reason || !isMinor(countedMinor) || !isMinor(bankedMinor) || bankedMinor > countedMinor) return bad();
    return reply(await C.recount(pool, s.c, recount[1]!, { countedMinor, bankedMinor, reason: s.reason }));
  }

  const delivery = /^\/purchase-orders\/([\w-]+)\/cancel-delivery$/.exec(path);
  if (delivery) {
    const s = await start('procurement', 'proc.po.receive');
    if (!s) return true;
    const key = str(s.b.key);
    return s.reason && key ? reply(await C.cancelDelivery(pool, s.c, delivery[1]!, key, s.reason)) : bad();
  }

  const credit = /^\/supplier-invoices\/([\w-]+)\/credits$/.exec(path);
  if (credit) {
    const s = await start('procurement', 'proc.invoice.create');
    if (!s) return true;
    const { amountMinor, how } = s.b, idempotencyKey = str(s.b.idempotencyKey);
    if (!s.reason || !idempotencyKey || !isPosInt(amountMinor) || (how !== 'owed' && how !== 'cash' && how !== 'bank')) return bad();
    return reply(await C.supplierCredit(pool, s.c, credit[1]!, { how, amountMinor, reason: s.reason, idempotencyKey }));
  }
  return false;
}
