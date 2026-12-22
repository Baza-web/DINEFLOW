import type { IncomingMessage, ServerResponse } from 'node:http';
import { autoPost } from './finance.ts';
import { postRestatement } from './inventory.ts';
import * as IPG from './inventory-pg.ts';
import * as PPG from './procurement-pg.ts';
import { payFromDrawer } from './restaurant-pg.ts';
import type { Deps } from './restaurant.ts';
import * as F from './foundation.ts';
import { withTenant } from './db.ts';
import { isDate, isMinor as minor, isPosInt as posInt } from './validate.ts';

const MODULE = 'procurement';

export async function procurementRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  const { pool, authorize, send, readJson, str } = d;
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
      if (!ing || seen.has(ing.id) || !posInt(l.qty)) return bad();
      // Either the line's total price, or a whole-number price per unit.
      const totalMinor = l.totalMinor ?? (minor(l.unitCostMinor) ? l.unitCostMinor * l.qty : undefined);
      if (!minor(totalMinor)) return bad();
      seen.add(ing.id);
      lines.push({ ingredientId: ing.id, qty: l.qty, totalMinor });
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
    const b = action === 'receive' ? await readJson(req) : {};
    const key = str(b.idempotencyKey);
    if (action === 'receive' && !key) return bad();

    const r = await withTenant(pool, c.tenantId, async (tx): Promise<PPG.PurchaseOrderRow | { error: string; status: number }> => {
      const po = await PPG.lockPurchaseOrder(tx, c.tenantId, m[1]!);
      if (!po) return { error: 'not_found', status: 404 };

      if (action === 'approve') {
        if (po.status !== 'draft') return { error: 'invalid_transition', status: 400 };
        if (po.createdBy === c.user.id) return { error: 'segregation_of_duties', status: 403 };
        await PPG.setPurchaseOrderStatus(tx, c, po.id, 'approved', 'approve', c.user.id);
        return { ...po, status: 'approved', approvedBy: c.user.id };
      }
      if (action === 'cancel') {
        if (po.status !== 'draft' && po.status !== 'approved') return { error: 'invalid_transition', status: 400 };
        await PPG.setPurchaseOrderStatus(tx, c, po.id, 'cancelled', 'cancel');
        return { ...po, status: 'cancelled' };
      }

      if (await PPG.hasReceiptKey(tx, c.tenantId, po.id, key!)) return po;
      if (po.status !== 'approved' && po.status !== 'partial') return { error: 'invalid_transition', status: 400 };
      if (!Array.isArray(b.lines) || b.lines.length === 0) return { error: 'invalid_input', status: 400 };
      const got = new Map<string, { qty: number; valueMinor: number }>();
      for (const l of b.lines as Record<string, unknown>[]) {
        const line = po.lines.find(x => x.ingredientId === l?.ingredientId);
        if (!line || !posInt(l.qty) || got.has(line.ingredientId)) return { error: 'invalid_input', status: 400 };
        if (line.receivedQty + l.qty > line.qty) return { error: 'over_receipt', status: 400 };
        got.set(line.ingredientId, { qty: l.qty, valueMinor: PPG.lineValue(line, line.receivedQty + l.qty) - line.receivedMinor });
      }
      let value = 0;
      for (const [ingredientId, l] of [...got].sort(([x], [y]) => (x < y ? -1 : 1))) {
        const receipt = await IPG.postReceipt(tx, c, { outletId: po.outletId, ingredientId, qty: l.qty, totalCostMinor: l.valueMinor, ref: po.id, idempotencyKey: `${po.id}:${key}:${ingredientId}` });
        await postRestatement(tx, c.tenantId, receipt, c.user.id);
        value += l.valueMinor;
      }
      const lines = po.lines.map(l => ({ ...l, receivedQty: l.receivedQty + (got.get(l.ingredientId)?.qty ?? 0), receivedMinor: l.receivedMinor + (got.get(l.ingredientId)?.valueMinor ?? 0) }));
      const status = lines.every(l => l.receivedQty === l.qty) ? 'received' : 'partial';
      await PPG.recordReceipt(tx, c, po.id, key!, [...got].map(([ingredientId, l]) => ({ ingredientId, qty: l.qty })), status);
      await autoPost(tx, c.tenantId, `Goods received for PO #${po.number}`, 'goods_receipt', `grn:${po.id}:${key}`, c.user.id, [['1200', 'dr', value], ['2100', 'cr', value]]);
      return { ...po, lines, status };
    });
    if ('error' in r) { send(res, r.status, { error: r.error }); return true; }
    send(res, 200, r);
    return true;
  }

  // ---------- Supplier invoices ----------
  if (route === 'GET /supplier-invoices') {
    const c = await authorize(req, MODULE, 'proc.invoice.view');
    if ('error' in c) return deny(c);
    send(res, 200, await PPG.listInvoices(pool, c.tenantId));
    return true;
  }

  // Three-way match: an invoice belongs to a purchase order and normally cannot exceed the value of
  // goods received against it and not yet invoiced. When the supplier's price really did change,
  // `acceptDifference` treats this as the final invoice for what has arrived and posts the
  // difference to 5050. Accepting a higher price takes someone who may approve purchase orders and
  // did not raise this one, as approving the order itself did.
  if (route === 'POST /supplier-invoices') {
    const c = await authorize(req, MODULE, 'proc.invoice.create');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const invoiceNumber = str(b.invoiceNumber);
    const { invoiceDate, dueDate, totalMinor } = b;
    if (!invoiceNumber || !isDate(invoiceDate) || !isDate(dueDate) || dueDate < invoiceDate || !posInt(totalMinor)
      || (b.acceptDifference !== undefined && typeof b.acceptDifference !== 'boolean')) return bad();
    const mayApprove = !('error' in await authorize(req, MODULE, 'proc.po.approve'));
    const r = await withTenant(pool, c.tenantId, async tx => {
      const po = await PPG.lockPurchaseOrder(tx, c.tenantId, String(b.purchaseOrderId));
      if (!po) return { error: 'not_found', status: 404 };
      if (await PPG.invoiceNumberExists(tx, c.tenantId, po.supplierId, invoiceNumber)) return { error: 'invoice_already_entered', status: 409 };
      const open = po.lines.reduce((s, l) => s + l.receivedMinor, 0) - await PPG.matchedMinorFor(tx, c.tenantId, po.id);
      if (open <= 0 || (totalMinor > open && !b.acceptDifference)) return { error: 'exceeds_received_value', status: 409 };
      if (totalMinor > open && (!mayApprove || po.createdBy === c.user.id)) return { error: 'higher_price_needs_approver', status: 403 };
      const matchedMinor = b.acceptDifference ? open : totalMinor;
      const extra = totalMinor - matchedMinor;
      const invoice = await PPG.createInvoice(tx, c, { supplierId: po.supplierId, purchaseOrderId: po.id, invoiceNumber, invoiceDate, dueDate, totalMinor, matchedMinor });
      await autoPost(tx, c.tenantId, `Supplier invoice ${invoiceNumber} (PO #${po.number})`, 'supplier_invoice', `invoice:${invoice.id}`, c.user.id, [
        ['2100', 'dr', matchedMinor], ['5050', extra > 0 ? 'dr' : 'cr', Math.abs(extra)], ['2000', 'cr', totalMinor]]);
      return invoice;
    });
    if ('error' in r) { send(res, r.status, { error: r.error }); return true; }
    send(res, 201, r);
    return true;
  }

  const pay = /^POST \/supplier-invoices\/([^/]+)\/payments$/.exec(route);
  if (pay) {
    const c = await authorize(req, MODULE, 'proc.invoice.pay');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const key = str(b.idempotencyKey);
    const { amountMinor, method } = b;
    if (!key || !posInt(amountMinor) || (method !== 'cash' && method !== 'bank')
      || (b.fromDrawer !== undefined && (typeof b.fromDrawer !== 'boolean' || method !== 'cash'))) return bad();
    const fromDrawer = b.fromDrawer as boolean | undefined;
    const r = await withTenant(pool, c.tenantId, async tx => {
      const invoice = await PPG.lockInvoice(tx, c.tenantId, pay[1]!);
      if (!invoice) return { error: 'not_found', status: 404 };
      const usedFor = await PPG.supplierPaymentInvoice(tx, c.tenantId, key);
      if (usedFor) return usedFor === invoice.id ? invoice : { error: 'conflict', status: 409 };
      if (amountMinor > invoice.totalMinor - invoice.paidMinor) return { error: 'exceeds_outstanding', status: 409 };
      if (method === 'cash') {
        const refused = await payFromDrawer(tx, c, { outletId: invoice.outletId, kind: 'supplier', amountMinor, reason: `Invoice ${invoice.invoiceNumber}`, fromDrawer });
        if (refused) return { ...refused, status: 409 };
      }
      const paymentId = await PPG.createSupplierPayment(tx, c, { invoiceId: invoice.id, amountMinor, method, idempotencyKey: key });
      await autoPost(tx, c.tenantId, `Paid supplier invoice ${invoice.invoiceNumber}`, 'supplier_payment', `supplier_payment:${paymentId}`, c.user.id, [['2000', 'dr', amountMinor], [method === 'cash' ? '1000' : '1020', 'cr', amountMinor]]);
      return (await PPG.lockInvoice(tx, c.tenantId, invoice.id))!;
    });
    if ('error' in r) { send(res, r.status, { error: r.error }); return true; }
    send(res, 200, r);
    return true;
  }
  return false;
}
