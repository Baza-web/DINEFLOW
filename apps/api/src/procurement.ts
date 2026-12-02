import type { IncomingMessage, ServerResponse } from 'node:http';
import { autoPost } from './finance.ts';
import { postReceipt } from './inventory.ts';
import type { Deps } from './restaurant.ts';
import * as F from './foundation.ts';
import type { PurchaseOrder } from './store.ts';

const MODULE = 'procurement';
const posInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const minor = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

const view = (po: PurchaseOrder) => ({ ...po, totalMinor: po.lines.reduce((s, l) => s + l.qty * l.unitCostMinor, 0) });

export async function procurementRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  const { store, pool, authorize, send, readJson, str } = d;
  const route = `${req.method} ${path}`;
  const deny = (c: { status: number; error: string }) => { send(res, c.status, { error: c.error }); return true; };
  const bad = (error = 'invalid_input') => { send(res, 400, { error }); return true; };

  if (route === 'GET /suppliers') {
    const c = await authorize(req, MODULE, 'proc.supplier.view');
    if ('error' in c) return deny(c);
    send(res, 200, store.scoped(store.suppliers, c.tenantId));
    return true;
  }
  if (route === 'POST /suppliers') {
    const c = await authorize(req, MODULE, 'proc.supplier.manage');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const name = str(b.name);
    if (!name) return bad();
    const s = { id: store.id('sup'), tenantId: c.tenantId, name, contact: str(b.contact), active: true };
    store.suppliers.set(s.id, s);
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'supplier.create', entity: 'supplier', entityId: s.id });
    send(res, 201, s);
    return true;
  }

  if (route === 'GET /purchase-orders') {
    const c = await authorize(req, MODULE, 'proc.po.view');
    if ('error' in c) return deny(c);
    send(res, 200, store.scoped(store.purchaseOrders, c.tenantId).map(view));
    return true;
  }

  if (route === 'POST /purchase-orders') {
    const c = await authorize(req, MODULE, 'proc.po.create');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const supplier = store.scopedGet(store.suppliers, c.tenantId, String(b.supplierId));
    const outlet = await F.getOutlet(pool, c.tenantId, String(b.outletId));
    if (!supplier?.active || !outlet || !Array.isArray(b.lines) || b.lines.length === 0) return bad();
    const seen = new Set<string>();
    const lines = [];
    for (const l of b.lines as Record<string, unknown>[]) {
      const ing = store.scopedGet(store.ingredients, c.tenantId, String(l?.ingredientId));
      if (!ing || seen.has(ing.id) || !posInt(l.qty) || !minor(l.unitCostMinor)) return bad();
      seen.add(ing.id);
      lines.push({ ingredientId: ing.id, qty: l.qty, unitCostMinor: l.unitCostMinor, receivedQty: 0 });
    }
    const number = (store.orderSeq.get(`po|${c.tenantId}`) ?? 0) + 1;
    store.orderSeq.set(`po|${c.tenantId}`, number);
    const po: PurchaseOrder = { id: store.id('po'), tenantId: c.tenantId, number, supplierId: supplier.id, outletId: outlet.id, status: 'draft', lines, createdBy: c.user.id, receiptKeys: [] };
    store.purchaseOrders.set(po.id, po);
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'po.create', entity: 'purchase_order', entityId: po.id });
    send(res, 201, view(po));
    return true;
  }

  const m = /^POST \/purchase-orders\/([^/]+)\/(approve|receive|cancel)$/.exec(route);
  if (m) {
    const action = m[2]!;
    const c = await authorize(req, MODULE, `proc.po.${action}`);
    if ('error' in c) return deny(c);
    const po = store.scopedGet(store.purchaseOrders, c.tenantId, m[1]!);
    if (!po) { send(res, 404, { error: 'not_found' }); return true; }

    if (action === 'approve') {
      if (po.status !== 'draft') return bad('invalid_transition');
      if (po.createdBy === c.user.id) { send(res, 403, { error: 'segregation_of_duties' }); return true; }
      po.status = 'approved';
      po.approvedBy = c.user.id;
    } else if (action === 'cancel') {
      if (po.status !== 'draft' && po.status !== 'approved') return bad('invalid_transition');
      po.status = 'cancelled';
    } else {
      const b = await readJson(req);
      const key = str(b.idempotencyKey);
      if (!key) return bad();
      if (po.receiptKeys.includes(key)) { send(res, 200, view(po)); return true; }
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
        line.receivedQty += qty;
        postReceipt(store, { tenantId: c.tenantId, outletId: po.outletId, ingredientId, qty, totalCostMinor: qty * line.unitCostMinor, by: c.user.id, ref: po.id, idempotencyKey: `${po.id}:${key}:${ingredientId}` });
      }
      po.receiptKeys.push(key);
      const value = [...got].reduce((sum, [id, q]) => sum + q * po.lines.find(x => x.ingredientId === id)!.unitCostMinor, 0);
      await autoPost(pool, store, c.tenantId, `Goods received for PO #${po.number}`, 'goods_receipt', `grn:${po.id}:${key}`, c.user.id, [['1200', 'dr', value], ['2100', 'cr', value]]);
      po.status = po.lines.every(l => l.receivedQty === l.qty) ? 'received' : 'partial';
    }
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: `po.${action}`, entity: 'purchase_order', entityId: po.id });
    send(res, 200, view(po));
    return true;
  }
  return false;
}
