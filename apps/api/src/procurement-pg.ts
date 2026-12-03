// Postgres-backed suppliers/purchase-orders. Mirrors the in-memory Store's equivalent
// behaviour exactly (atomic per-tenant PO numbering, over-receipt blocked, partial/received
// status derived from line receivedQty, receipt-key idempotency) - this module is a thin data
// layer; procurement.ts keeps the business-transition logic (segregation of duties, status
// transition validity, what counts as "fully received"), same split as restaurant.ts/
// restaurant-pg.ts. See docs/ARCHITECTURE.md for what's wired up.
import type pg from 'pg';
import { withTenant } from './db.ts';
import * as F from './foundation.ts';

export interface SupplierRow { id: string; tenantId: string; name: string; contact?: string; active: boolean }
export interface PoLineRow { ingredientId: string; qty: number; unitCostMinor: number; receivedQty: number }
export interface PurchaseOrderRow {
  id: string; tenantId: string; number: number; supplierId: string; outletId: string;
  status: 'draft' | 'approved' | 'partial' | 'received' | 'cancelled';
  lines: PoLineRow[]; createdBy: string; approvedBy?: string; totalMinor: number;
}

const toSupplier = (r: { id: string; tenant_id: string; name: string; contact: string | null; active: boolean }): SupplierRow =>
  ({ id: r.id, tenantId: r.tenant_id, name: r.name, contact: r.contact ?? undefined, active: r.active });

const toLine = (r: { ingredient_id: string; qty: string; unit_cost_minor: string; received_qty: string }): PoLineRow =>
  ({ ingredientId: r.ingredient_id, qty: Number(r.qty), unitCostMinor: Number(r.unit_cost_minor), receivedQty: Number(r.received_qty) });

// totalMinor is derived from ordered qty x unit cost (never receivedQty), same as the
// in-memory Store's view() - never stored redundantly.
function buildView(
  row: { id: string; tenant_id: string; number: string; supplier_id: string; outlet_id: string; status: PurchaseOrderRow['status']; created_by: string; approved_by: string | null },
  lines: PoLineRow[],
): PurchaseOrderRow {
  return {
    id: row.id, tenantId: row.tenant_id, number: Number(row.number), supplierId: row.supplier_id, outletId: row.outlet_id,
    status: row.status, createdBy: row.created_by, approvedBy: row.approved_by ?? undefined, lines,
    totalMinor: lines.reduce((s, l) => s + l.qty * l.unitCostMinor, 0),
  };
}

async function linesFor(client: pg.PoolClient, poId: string): Promise<PoLineRow[]> {
  const r = await client.query(
    'SELECT ingredient_id, qty, unit_cost_minor, received_qty FROM purchase_order_lines WHERE purchase_order_id = $1 ORDER BY id',
    [poId],
  );
  return r.rows.map(toLine);
}

// ---------- Suppliers ----------
export async function listSuppliers(pool: pg.Pool, tenantId: string): Promise<SupplierRow[]> {
  return withTenant(pool, tenantId, async client =>
    (await client.query('SELECT id, tenant_id, name, contact, active FROM suppliers ORDER BY name')).rows.map(toSupplier));
}

export async function createSupplier(pool: pg.Pool, ctx: { user: F.PgUser; tenantId: string }, input: { name: string; contact?: string }): Promise<SupplierRow> {
  return withTenant(pool, ctx.tenantId, async client => {
    const r = await client.query(
      'INSERT INTO suppliers (tenant_id, name, contact) VALUES ($1,$2,$3) RETURNING id, tenant_id, name, contact, active',
      [ctx.tenantId, input.name, input.contact ?? null],
    );
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'supplier.create', entity: 'supplier', entityId: r.rows[0].id });
    return toSupplier(r.rows[0]);
  });
}

export async function getSupplier(pool: pg.Pool, tenantId: string, id: string): Promise<SupplierRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT id, tenant_id, name, contact, active FROM suppliers WHERE id = $1', [id]);
    return r.rows[0] && toSupplier(r.rows[0]);
  });
}

// ---------- Purchase orders ----------
export async function listPurchaseOrders(pool: pg.Pool, tenantId: string): Promise<PurchaseOrderRow[]> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT * FROM purchase_orders ORDER BY number');
    const out: PurchaseOrderRow[] = [];
    for (const row of r.rows) out.push(buildView(row, await linesFor(client, row.id)));
    return out;
  });
}

export async function getPurchaseOrder(pool: pg.Pool, tenantId: string, id: string): Promise<PurchaseOrderRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT * FROM purchase_orders WHERE id = $1', [id]);
    if (!r.rows[0]) return undefined;
    return buildView(r.rows[0], await linesFor(client, id));
  });
}

export async function createPurchaseOrder(
  pool: pg.Pool,
  ctx: { user: F.PgUser; tenantId: string },
  input: { supplierId: string; outletId: string; lines: { ingredientId: string; qty: number; unitCostMinor: number }[] },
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
        'INSERT INTO purchase_order_lines (purchase_order_id, ingredient_id, qty, unit_cost_minor) VALUES ($1,$2,$3,$4)',
        [poId, l.ingredientId, l.qty, l.unitCostMinor],
      );
    }
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'po.create', entity: 'purchase_order', entityId: poId });

    return buildView(po.rows[0], await linesFor(client, poId));
  });
}

export async function setPurchaseOrderStatus(
  pool: pg.Pool,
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

export async function hasReceiptKey(pool: pg.Pool, tenantId: string, poId: string, key: string): Promise<boolean> {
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
  pool: pg.Pool,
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
