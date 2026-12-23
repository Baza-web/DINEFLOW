// Postgres-backed suppliers/purchase-orders. Mirrors the in-memory Store's equivalent
// behaviour exactly (atomic per-tenant PO numbering, over-receipt blocked, partial/received
// status derived from line receivedQty, receipt-key idempotency) - this module is a thin data
// layer; procurement.ts keeps the business-transition logic (segregation of duties, status
// transition validity, what counts as "fully received"), same split as restaurant.ts/
// restaurant-pg.ts. See docs/ARCHITECTURE.md for what's wired up.
import type pg from 'pg';
import { MINE, withTenant, type Db } from './db.ts';
import * as F from './foundation.ts';

export interface SupplierRow { id: string; tenantId: string; name: string; contact?: string; active: boolean }
// receivedMinor is the value of what has arrived: its share of the line total, so that receiving a
// line in parts always adds up to exactly the agreed price.
export interface PoLineRow { ingredientId: string; qty: number; totalMinor: number; receivedQty: number; receivedMinor: number }

export const lineValue = (l: { qty: number; totalMinor: number }, received: number) => Math.round((l.totalMinor * received) / l.qty);
export interface PurchaseOrderRow {
  id: string; tenantId: string; number: number; supplierId: string; outletId: string;
  status: 'draft' | 'approved' | 'partial' | 'received' | 'cancelled';
  lines: PoLineRow[]; createdBy: string; approvedBy?: string; totalMinor: number;
  deliveries: Delivery[];
}
export interface Delivery { key: string; at: number; lines: { movementId: string; ingredientId: string; qty: number }[]; cancelled: boolean }

const toSupplier = (r: { id: string; tenant_id: string; name: string; contact: string | null; active: boolean }): SupplierRow =>
  ({ id: r.id, tenantId: r.tenant_id, name: r.name, contact: r.contact ?? undefined, active: r.active });

const toLine = (r: { ingredient_id: string; qty: string; total_minor: string; received_qty: string }): PoLineRow => {
  const line = { ingredientId: r.ingredient_id, qty: Number(r.qty), totalMinor: Number(r.total_minor), receivedQty: Number(r.received_qty) };
  return { ...line, receivedMinor: lineValue(line, line.receivedQty) };
};

function buildView(
  row: { id: string; tenant_id: string; number: string; supplier_id: string; outlet_id: string; status: PurchaseOrderRow['status']; created_by: string; approved_by: string | null },
  lines: PoLineRow[],
  deliveries: Delivery[] = [],
): PurchaseOrderRow {
  return {
    id: row.id, tenantId: row.tenant_id, number: Number(row.number), supplierId: row.supplier_id, outletId: row.outlet_id,
    status: row.status, createdBy: row.created_by, approvedBy: row.approved_by ?? undefined, lines, deliveries,
    totalMinor: lines.reduce((s, l) => s + l.totalMinor, 0),
  };
}

async function linesFor(client: pg.PoolClient, poId: string): Promise<PoLineRow[]> {
  const r = await client.query(
    'SELECT ingredient_id, qty, total_minor, received_qty FROM purchase_order_lines WHERE purchase_order_id = $1 ORDER BY id',
    [poId],
  );
  return r.rows.map(toLine);
}

// One delivery is what was received under one key; its movements carry `<order>:<key>:<ingredient>`.
async function deliveriesOf(client: pg.PoolClient, poIds: string[]): Promise<Map<string, Delivery[]>> {
  const rows = (await client.query(
    `SELECT m.id, m.ref, m.ingredient_id, m.qty, m.at, m.idempotency_key, EXISTS (SELECT 1 FROM movements r WHERE r.reverses = m.id) AS cancelled
     FROM movements m WHERE m.type = 'receipt' AND m.reverses IS NULL AND m.ref = ANY($1) ORDER BY m.at, m.ingredient_id`, [poIds])).rows;
  const of = new Map<string, Delivery[]>();
  for (const r of rows) {
    const key = r.idempotency_key.slice(37, -37), list = of.get(r.ref) ?? [];
    of.set(r.ref, list);
    let d = list.find(x => x.key === key);
    if (!d) list.push(d = { key, at: r.at.getTime(), lines: [], cancelled: r.cancelled });
    d.lines.push({ movementId: r.id, ingredientId: r.ingredient_id, qty: Number(r.qty) });
  }
  return of;
}

export async function takeBackReceipt(client: pg.PoolClient, poId: string, lines: { ingredientId: string; receivedQty: number }[]) {
  for (const l of lines) await client.query('UPDATE purchase_order_lines SET received_qty = $3 WHERE purchase_order_id = $1 AND ingredient_id = $2', [poId, l.ingredientId, l.receivedQty]);
  await client.query('UPDATE purchase_orders SET status = $2 WHERE id = $1', [poId, lines.some(l => l.receivedQty > 0) ? 'partial' : 'approved']);
}

// ---------- Suppliers ----------
export async function listSuppliers(pool: Db, tenantId: string): Promise<SupplierRow[]> {
  return withTenant(pool, tenantId, async client =>
    (await client.query('SELECT id, tenant_id, name, contact, active FROM suppliers ORDER BY name')).rows.map(toSupplier));
}

export async function createSupplier(pool: Db, ctx: { user: F.PgUser; tenantId: string }, input: { name: string; contact?: string }): Promise<SupplierRow> {
  return withTenant(pool, ctx.tenantId, async client => {
    const r = await client.query(
      'INSERT INTO suppliers (tenant_id, name, contact) VALUES ($1,$2,$3) RETURNING id, tenant_id, name, contact, active',
      [ctx.tenantId, input.name, input.contact ?? null],
    );
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'supplier.create', entity: 'supplier', entityId: r.rows[0].id });
    return toSupplier(r.rows[0]);
  });
}

export async function getSupplier(pool: Db, tenantId: string, id: string): Promise<SupplierRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT id, tenant_id, name, contact, active FROM suppliers WHERE id = $1', [id]);
    return r.rows[0] && toSupplier(r.rows[0]);
  });
}

// ---------- Purchase orders ----------
// Everything still open, and the latest 500.
export async function listPurchaseOrders(pool: Db, tenantId: string): Promise<PurchaseOrderRow[]> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(`SELECT * FROM purchase_orders WHERE ${MINE} AND (status IN ('draft','approved','partial') OR number > (SELECT max(number) FROM purchase_orders WHERE ${MINE}) - 500) ORDER BY number`);
    const lines = await client.query(
      'SELECT purchase_order_id, ingredient_id, qty, total_minor, received_qty FROM purchase_order_lines WHERE purchase_order_id = ANY($1) ORDER BY id',
      [r.rows.map(row => row.id)],
    );
    const byPo = Map.groupBy(lines.rows, l => l.purchase_order_id as string);
    const deliveries = await deliveriesOf(client, r.rows.map(row => row.id));
    return r.rows.map(row => buildView(row, (byPo.get(row.id) ?? []).map(toLine), deliveries.get(row.id)));
  });
}

// Holds the order until the caller's transaction ends, so two people approving, receiving or
// invoicing it at once are handled one after the other.
export async function lockPurchaseOrder(pool: Db, tenantId: string, id: string): Promise<PurchaseOrderRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE', [id]);
    if (!r.rows[0]) return undefined;
    return buildView(r.rows[0], await linesFor(client, id), (await deliveriesOf(client, [id])).get(id));
  });
}

export async function createPurchaseOrder(
  pool: Db,
  ctx: { user: F.PgUser; tenantId: string },
  input: { supplierId: string; outletId: string; lines: { ingredientId: string; qty: number; totalMinor: number }[] },
): Promise<PurchaseOrderRow> {
  return withTenant(pool, ctx.tenantId, async client => {
    const seq = await client.query(
      `INSERT INTO purchase_order_number_seq (tenant_id, next_number) VALUES ($1, 2)
       ON CONFLICT (tenant_id) DO UPDATE SET next_number = purchase_order_number_seq.next_number + 1
       RETURNING next_number - 1 AS number`,
      [ctx.tenantId],
    );
    const number = Number(seq.rows[0].number);

    const po = await client.query(
      `INSERT INTO purchase_orders (tenant_id, number, supplier_id, outlet_id, status, created_by)
       VALUES ($1,$2,$3,$4,'draft',$5) RETURNING *`,
      [ctx.tenantId, number, input.supplierId, input.outletId, ctx.user.id],
    );
    const poId = po.rows[0].id;

    for (const l of input.lines) {
      await client.query(
        'INSERT INTO purchase_order_lines (purchase_order_id, ingredient_id, qty, total_minor) VALUES ($1,$2,$3,$4)',
        [poId, l.ingredientId, l.qty, l.totalMinor],
      );
    }
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'po.create', entity: 'purchase_order', entityId: poId });

    return buildView(po.rows[0], await linesFor(client, poId));
  });
}

export async function setPurchaseOrderStatus(
  pool: Db,
  ctx: { user: F.PgUser; tenantId: string },
  id: string,
  status: 'approved' | 'cancelled',
  action: 'approve' | 'cancel',
  approvedBy?: string,
): Promise<void> {
  await withTenant(pool, ctx.tenantId, async client => {
    if (approvedBy) {
      await client.query('UPDATE purchase_orders SET status = $1, approved_by = $2 WHERE id = $3', [status, approvedBy, id]);
    } else {
      await client.query('UPDATE purchase_orders SET status = $1 WHERE id = $2', [status, id]);
    }
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: `po.${action}`, entity: 'purchase_order', entityId: id });
  });
}

export async function hasReceiptKey(pool: Db, tenantId: string, poId: string, key: string): Promise<boolean> {
  return withTenant(pool, tenantId, async client =>
    (await client.query('SELECT 1 FROM purchase_order_receipt_keys WHERE purchase_order_id = $1 AND idempotency_key = $2', [poId, key])).rows.length > 0);
}

// Records a receipt against one or more PO lines in one transaction: marks the idempotency
// key used, bumps each line's receivedQty (the received_qty<=qty CHECK is a backstop; the
// caller has already validated against over-receipt before calling this), and sets the PO's
// resulting status (the caller computes 'partial' vs 'received' from the lines it already
// has and passes it straight through - this function doesn't re-derive it, to avoid a second,
// possibly-inconsistent read of line state inside the same logical operation).
export async function recordReceipt(
  pool: Db,
  ctx: { user: F.PgUser; tenantId: string },
  poId: string,
  key: string,
  received: { ingredientId: string; qty: number }[],
  newStatus: 'partial' | 'received',
): Promise<void> {
  await withTenant(pool, ctx.tenantId, async client => {
    await client.query('INSERT INTO purchase_order_receipt_keys (purchase_order_id, idempotency_key) VALUES ($1,$2)', [poId, key]);
    for (const l of received) {
      await client.query(
        'UPDATE purchase_order_lines SET received_qty = received_qty + $1 WHERE purchase_order_id = $2 AND ingredient_id = $3',
        [l.qty, poId, l.ingredientId],
      );
    }
    await client.query('UPDATE purchase_orders SET status = $1 WHERE id = $2', [newStatus, poId]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'po.receive', entity: 'purchase_order', entityId: poId });
  });
}

// ---------- Supplier invoices ----------
export interface InvoiceRow {
  id: string; supplierId: string; purchaseOrderId: string; purchaseOrderNumber: number; outletId: string; matchedMinor: number; invoiceNumber: string;
  invoiceDate: string; dueDate: string; totalMinor: number; paidMinor: number; status: 'unpaid' | 'part_paid' | 'paid' | 'cancelled';
  // Less to pay because the supplier gave a credit, and what is left; money they paid back is apart from both.
  creditMinor: number; dueMinor: number; moneyBackMinor: number;
  payments: SupplierPayment[]; cancelReason: string | null;
}
export interface SupplierPayment { id: string; kind: 'payment' | 'credit' | 'money_back'; amountMinor: number; method: 'cash' | 'bank' | null; reason: string | null; at: number; undone: boolean }

export const OWED = `(CASE WHEN i.cancelled_at IS NULL THEN i.total_minor - COALESCE((SELECT SUM(p.amount_minor) FROM supplier_payments p WHERE p.invoice_id = i.id AND p.kind <> 'money_back'), 0) ELSE 0 END)`;
const INVOICE_SELECT = `
  SELECT i.id, i.supplier_id, i.purchase_order_id, po.number, po.outlet_id, i.invoice_number, i.invoice_date, i.due_date, i.total_minor, i.matched_minor,
         i.cancelled_at, i.cancel_reason,
         COALESCE((SELECT json_agg(json_build_object('id', p.id, 'kind', p.kind, 'amountMinor', p.amount_minor, 'method', p.method, 'reason', p.reason, 'at', floor(extract(epoch FROM p.at) * 1000), 'undone', EXISTS (SELECT 1 FROM supplier_payments u WHERE u.reverses = p.id)) ORDER BY p.at)
                   FROM supplier_payments p WHERE p.invoice_id = i.id AND p.reverses IS NULL), '[]') AS payments
  FROM supplier_invoices i JOIN purchase_orders po ON po.id = i.purchase_order_id`;

function toInvoice(r: { id: string; supplier_id: string; purchase_order_id: string; number: string; invoice_number: string; invoice_date: string; due_date: string; total_minor: string; matched_minor: string; outlet_id: string; payments: SupplierPayment[]; cancelled_at: Date | null; cancel_reason: string | null }): InvoiceRow {
  const totalMinor = Number(r.total_minor), sum = (kind: SupplierPayment['kind']) => r.payments.reduce((s, p) => (p.kind === kind && !p.undone ? s + p.amountMinor : s), 0);
  const paidMinor = sum('payment'), creditMinor = sum('credit'), dueMinor = r.cancelled_at ? 0 : totalMinor - paidMinor - creditMinor;
  return {
    id: r.id, supplierId: r.supplier_id, purchaseOrderId: r.purchase_order_id, purchaseOrderNumber: Number(r.number), outletId: r.outlet_id, matchedMinor: Number(r.matched_minor),
    invoiceNumber: r.invoice_number, invoiceDate: r.invoice_date, dueDate: r.due_date, totalMinor, paidMinor,
    creditMinor, dueMinor, moneyBackMinor: sum('money_back'), payments: r.payments, cancelReason: r.cancel_reason,
    status: r.cancelled_at ? 'cancelled' : dueMinor === 0 ? 'paid' : dueMinor < totalMinor ? 'part_paid' : 'unpaid',
  };
}

// Everything unpaid, and the latest 500.
export async function listInvoices(pool: Db, tenantId: string): Promise<InvoiceRow[]> {
  return withTenant(pool, tenantId, async client =>
    (await client.query(`${INVOICE_SELECT} WHERE i.${MINE} AND (i.id IN (SELECT id FROM supplier_invoices WHERE ${MINE} ORDER BY created_at DESC LIMIT 500)
      OR ${OWED} > 0) ORDER BY i.due_date, i.created_at`)).rows.map(toInvoice));
}

export async function lockInvoice(pool: Db, tenantId: string, id: string): Promise<InvoiceRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    await client.query('SELECT 1 FROM supplier_invoices WHERE id = $1 FOR UPDATE', [id]);
    const r = await client.query(`${INVOICE_SELECT} WHERE i.id = $1`, [id]);
    return r.rows[0] && toInvoice(r.rows[0]);
  });
}

// Value of goods received on the order that invoices have already accounted for.
export async function matchedMinorFor(pool: Db, tenantId: string, poId: string): Promise<number> {
  return withTenant(pool, tenantId, async client =>
    Number((await client.query('SELECT COALESCE(SUM(matched_minor), 0) AS s FROM supplier_invoices WHERE purchase_order_id = $1 AND cancelled_at IS NULL', [poId])).rows[0].s));
}

export async function invoiceNumberExists(pool: Db, tenantId: string, supplierId: string, invoiceNumber: string): Promise<boolean> {
  return withTenant(pool, tenantId, async client =>
    (await client.query('SELECT 1 FROM supplier_invoices WHERE supplier_id = $1 AND lower(invoice_number) = lower($2) AND cancelled_at IS NULL', [supplierId, invoiceNumber])).rows.length > 0);
}

export async function createInvoice(
  pool: Db,
  ctx: { user: F.PgUser; tenantId: string },
  input: { supplierId: string; purchaseOrderId: string; invoiceNumber: string; invoiceDate: string; dueDate: string; totalMinor: number; matchedMinor: number },
): Promise<InvoiceRow> {
  return withTenant(pool, ctx.tenantId, async client => {
    const r = await client.query(
      `INSERT INTO supplier_invoices (tenant_id, supplier_id, purchase_order_id, invoice_number, invoice_date, due_date, total_minor, created_by, matched_minor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [ctx.tenantId, input.supplierId, input.purchaseOrderId, input.invoiceNumber, input.invoiceDate, input.dueDate, input.totalMinor, ctx.user.id, input.matchedMinor],
    );
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'invoice.create', entity: 'supplier_invoice', entityId: r.rows[0].id });
    return toInvoice((await client.query(`${INVOICE_SELECT} WHERE i.id = $1`, [r.rows[0].id])).rows[0]);
  });
}

export async function supplierPaymentInvoice(pool: Db, tenantId: string, key: string): Promise<string | undefined> {
  return withTenant(pool, tenantId, async client =>
    (await client.query(`SELECT invoice_id FROM supplier_payments WHERE ${MINE} AND idempotency_key = $1`, [key])).rows[0]?.invoice_id);
}

export async function createSupplierPayment(
  pool: Db,
  ctx: { user: F.PgUser; tenantId: string },
  input: { invoiceId: string; kind?: SupplierPayment['kind']; amountMinor: number; method: 'cash' | 'bank' | null; reason?: string; reverses?: string; idempotencyKey: string },
): Promise<string> {
  return withTenant(pool, ctx.tenantId, async client => {
    const r = await client.query(
      'INSERT INTO supplier_payments (tenant_id, invoice_id, amount_minor, method, by, idempotency_key, kind, reason, reverses) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
      [ctx.tenantId, input.invoiceId, input.amountMinor, input.method, ctx.user.id, input.idempotencyKey, input.kind ?? 'payment', input.reason ?? null, input.reverses ?? null],
    );
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: input.reverses ? 'invoice.pay_undo' : `invoice.${{ payment: 'pay', credit: 'credit', money_back: 'money_back' }[input.kind ?? 'payment']}`, entity: 'supplier_invoice', entityId: input.invoiceId });
    return r.rows[0].id;
  });
}
