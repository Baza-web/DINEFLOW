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
}

const toSupplier = (r: { id: string; tenant_id: string; name: string; contact: string | null; active: boolean }): SupplierRow =>
  ({ id: r.id, tenantId: r.tenant_id, name: r.name, contact: r.contact ?? undefined, active: r.active });

const toLine = (r: { ingredient_id: string; qty: string; total_minor: string; received_qty: string }): PoLineRow => {
  const line = { ingredientId: r.ingredient_id, qty: Number(r.qty), totalMinor: Number(r.total_minor), receivedQty: Number(r.received_qty) };
  return { ...line, receivedMinor: lineValue(line, line.receivedQty) };
};

function buildView(
  row: { id: string; tenant_id: string; number: string; supplier_id: string; outlet_id: string; status: PurchaseOrderRow['status']; created_by: string; approved_by: string | null },
  lines: PoLineRow[],
): PurchaseOrderRow {
  return {
    id: row.id, tenantId: row.tenant_id, number: Number(row.number), supplierId: row.supplier_id, outletId: row.outlet_id,
    status: row.status, createdBy: row.created_by, approvedBy: row.approved_by ?? undefined, lines,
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
    return r.rows.map(row => buildView(row, (byPo.get(row.id) ?? []).map(toLine)));
  });
}

// Holds the order until the caller's transaction ends, so two people approving, receiving or
// invoicing it at once are handled one after the other.
export async function lockPurchaseOrder(pool: Db, tenantId: string, id: string): Promise<PurchaseOrderRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE', [id]);
    if (!r.rows[0]) return undefined;
    return buildView(r.rows[0], await linesFor(client, id));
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
  invoiceDate: string; dueDate: string; totalMinor: number; paidMinor: number; status: 'unpaid' | 'part_paid' | 'paid';
}

const INVOICE_SELECT = `
  SELECT i.id, i.supplier_id, i.purchase_order_id, po.number, po.outlet_id, i.invoice_number, i.invoice_date, i.due_date, i.total_minor, i.matched_minor,
         COALESCE((SELECT SUM(p.amount_minor) FROM supplier_payments p WHERE p.invoice_id = i.id), 0) AS paid_minor
  FROM supplier_invoices i JOIN purchase_orders po ON po.id = i.purchase_order_id`;

function toInvoice(r: { id: string; supplier_id: string; purchase_order_id: string; number: string; invoice_number: string; invoice_date: string; due_date: string; total_minor: string; matched_minor: string; outlet_id: string; paid_minor: string }): InvoiceRow {
  const totalMinor = Number(r.total_minor), paidMinor = Number(r.paid_minor);
  return {
    id: r.id, supplierId: r.supplier_id, purchaseOrderId: r.purchase_order_id, purchaseOrderNumber: Number(r.number), outletId: r.outlet_id, matchedMinor: Number(r.matched_minor),
    invoiceNumber: r.invoice_number, invoiceDate: r.invoice_date, dueDate: r.due_date, totalMinor, paidMinor,
    status: paidMinor === 0 ? 'unpaid' : paidMinor < totalMinor ? 'part_paid' : 'paid',
  };
}

// Everything unpaid, and the latest 500.
export async function listInvoices(pool: Db, tenantId: string): Promise<InvoiceRow[]> {
  return withTenant(pool, tenantId, async client =>
    (await client.query(`${INVOICE_SELECT} WHERE i.${MINE} AND (i.id IN (SELECT id FROM supplier_invoices WHERE ${MINE} ORDER BY created_at DESC LIMIT 500)
      OR i.total_minor > COALESCE((SELECT SUM(p.amount_minor) FROM supplier_payments p WHERE p.invoice_id = i.id), 0)) ORDER BY i.due_date, i.created_at`)).rows.map(toInvoice));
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
    Number((await client.query('SELECT COALESCE(SUM(matched_minor), 0) AS s FROM supplier_invoices WHERE purchase_order_id = $1', [poId])).rows[0].s));
}

export async function invoiceNumberExists(pool: Db, tenantId: string, supplierId: string, invoiceNumber: string): Promise<boolean> {
  return withTenant(pool, tenantId, async client =>
    (await client.query('SELECT 1 FROM supplier_invoices WHERE supplier_id = $1 AND lower(invoice_number) = lower($2)', [supplierId, invoiceNumber])).rows.length > 0);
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
  input: { invoiceId: string; amountMinor: number; method: 'cash' | 'bank'; idempotencyKey: string },
): Promise<string> {
  return withTenant(pool, ctx.tenantId, async client => {
    const r = await client.query(
      'INSERT INTO supplier_payments (tenant_id, invoice_id, amount_minor, method, by, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [ctx.tenantId, input.invoiceId, input.amountMinor, input.method, ctx.user.id, input.idempotencyKey],
    );
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'invoice.pay', entity: 'supplier_invoice', entityId: input.invoiceId });
    return r.rows[0].id;
  });
}
