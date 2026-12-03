import type { IncomingMessage, ServerResponse } from 'node:http';
import { autoPost } from './finance.ts';
import * as IPG from './inventory-pg.ts';
import * as PPG from './procurement-pg.ts';
import type { Deps } from './restaurant.ts';
import * as F from './foundation.ts';

const MODULE = 'procurement';
const posInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const minor = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export async function procurementRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  const { store, pool, authorize, send, readJson, str } = d;
  const route = `${req.method} ${path}`;
  const deny = (c: { status: number; error: string }) => { send(res, c.status, { error: c.error }); return true; };
  const bad = (error = 'invalid_input') => { send(res, 400, { error }); return true; };

  if (route === 'GET /suppliers') {
    const c = await authorize(req, MODULE, 'proc.supplier.view');
    if ('error' in c) return deny(c);
    send(res, 200, await PPG.listSuppliers(pool, c.tenantId));
    return true;
  }
  if (route === 'POST /suppliers') {
    const c = await authorize(req, MODULE, 'proc.supplier.manage');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const name = str(b.name);
    if (!name) return bad();
    const s = await PPG.createSupplier(pool, c, { name, contact: str(b.contact) });
    send(res, 201, s);
    return true;
  }

  if (route === 'GET /purchase-orders') {
    const c = await authorize(req, MODULE, 'proc.po.view');
    if ('error' in c) return deny(c);
    send(res, 200, await PPG.listPurchaseOrders(pool, c.tenantId));
    return true;
  }

  if (route === 'POST /purchase-orders') {
    const c = await authorize(req, MODULE, 'proc.po.create');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const supplier = await PPG.getSupplier(pool, c.tenantId, String(b.supplierId));
    const outlet = await F.getOutlet(pool, c.tenantId, String(b.outletId));
    if (!supplier?.active || !outlet || !Array.isArray(b.lines) || b.lines.length === 0) return bad();
    const seen = new Set<string>();
    const lines = [];
    for (const l of b.lines as Record<string, unknown>[]) {
      const ing = await IPG.getIngredient(pool, c.tenantId, String(l?.ingredientId));
      if (!ing || seen.has(ing.id) || !posInt(l.qty) || !minor(l.unitCostMinor)) return bad();
      seen.add(ing.id);
      lines.push({ ingredientId: ing.id, qty: l.qty, unitCostMinor: l.unitCostMinor });
    }
    const po = await PPG.createPurchaseOrder(pool, c, { supplierId: supplier.id, outletId: outlet.id, lines });
    send(res, 201, po);
    return true;
  }

  const m = /^POST \/purchase-orders\/([^/]+)\/(approve|receive|cancel)$/.exec(route);
  if (m) {
    const action = m[2]!;
    const c = await authorize(req, MODULE, `proc.po.${action}`);
    if ('error' in c) return deny(c);
    const po = await PPG.getPurchaseOrder(pool, c.tenantId, m[1]!);
    if (!po) { send(res, 404, { error: 'not_found' }); return true; }

    if (action === 'approve') {
      if (po.status !== 'draft') return bad('invalid_transition');
      if (po.createdBy === c.user.id) { send(res, 403, { error: 'segregation_of_duties' }); return true; }
      await PPG.setPurchaseOrderStatus(pool, c, po.id, 'approved', 'approve', c.user.id);
      send(res, 200, { ...po, status: 'approved', approvedBy: c.user.id });
      return true;
    } else if (action === 'cancel') {
      if (po.status !== 'draft' && po.status !== 'approved') return bad('invalid_transition');
      await PPG.setPurchaseOrderStatus(pool, c, po.id, 'cancelled', 'cancel');
      send(res, 200, { ...po, status: 'cancelled' });
      return true;
    } else {
      const b = await readJson(req);
      const key = str(b.idempotencyKey);
      if (!key) return bad();
      if (await PPG.hasReceiptKey(pool, c.tenantId, po.id, key)) { send(res, 200, po); return true; }
      if (po.status !== 'approved' && po.status !== 'partial') return bad('invalid_transition');
      if (!Array.isArray(b.lines) || b.lines.length === 0) return bad();
      const got = new Map<string, number>();
      for (const l of b.lines as Record<string, unknown>[]) {
        const line = po.lines.find(x => x.ingredientId === l?.ingredientId);
        if (!line || !posInt(l.qty) || got.has(line.ingredientId)) return bad();
        if (line.receivedQty + l.qty > line.qty) return bad('over_receipt');
        got.set(line.ingredientId, l.qty);
      }
      for (const [ingredientId, qty] of got) {
        const line = po.lines.find(x => x.ingredientId === ingredientId)!;
        await IPG.postReceipt(pool, c, { outletId: po.outletId, ingredientId, qty, totalCostMinor: qty * line.unitCostMinor, ref: po.id, idempotencyKey: `${po.id}:${key}:${ingredientId}` });
      }
      const newLines = po.lines.map(l => ({ ...l, receivedQty: l.receivedQty + (got.get(l.ingredientId) ?? 0) }));
      const newStatus = newLines.every(l => l.receivedQty === l.qty) ? 'received' : 'partial';
      await PPG.recordReceipt(pool, c, po.id, key, [...got].map(([ingredientId, qty]) => ({ ingredientId, qty })), newStatus);
      const value = [...got].reduce((sum, [id, q]) => sum + q * po.lines.find(x => x.ingredientId === id)!.unitCostMinor, 0);
      await autoPost(pool, store, c.tenantId, `Goods received for PO #${po.number}`, 'goods_receipt', `grn:${po.id}:${key}`, c.user.id, [['1200', 'dr', value], ['2100', 'cr', value]]);
      send(res, 200, { ...po, lines: newLines, status: newStatus });
      return true;
    }
  }
  return false;
}
