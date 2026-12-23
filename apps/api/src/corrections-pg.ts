// Putting ordinary mistakes right. The wrong record stays and a second one takes it back, in the books
// too, so the history can always be read. See docs/ARCHITECTURE.md §31.
import type pg from 'pg';
import { MINE, withTenant, type Db } from './db.ts';
import { autoPost } from './finance.ts';
import { postRestatement } from './inventory.ts';
import * as F from './foundation.ts';
import * as IPG from './inventory-pg.ts';
import * as PPG from './procurement-pg.ts';
import { getShift, insertCashMovement, payFromDrawer, type CashKind, type ShiftRow } from './restaurant-pg.ts';

type Ctx = { user: F.PgUser; tenantId: string };
type Err = { error: string };

// ---------- Cash drawer ----------
// Changes the record of the drawer the mistake was in, not today's: no cash changes hands now. The
// caller posts the change itself. If that drawer was counted since, the amount it seemed to be over or
// short was this mistake, so that is taken back as well.
async function putRight(client: pg.PoolClient, ctx: Ctx, m: { shiftId: string; kind: CashKind; change: number; reason: string; reverses?: string }): Promise<string> {
  const { change, ...movement } = m;
  const shift = (await client.query(
    `SELECT closed_at, closed_at < (SELECT books_since FROM subscriptions WHERE tenant_id = $2) AS before_books FROM cash_shifts WHERE id = $1 FOR UPDATE`, [m.shiftId, ctx.tenantId])).rows[0];
  const id = await insertCashMovement(client, ctx, { ...movement, amountMinor: m.reverses ? change : Math.abs(change) });
  if (shift.closed_at) {
    await client.query('UPDATE cash_shifts SET expected_minor = expected_minor + $2 WHERE id = $1', [m.shiftId, change]);
    const account = shift.before_books ? '3000' : '5200';
    await autoPost(client, ctx.tenantId, `Drawer count, after a correction: ${m.reason}`, 'cash_shift', `recount:${id}`, ctx.user.id, [[account, change > 0 ? 'dr' : 'cr', Math.abs(change)], ['1000', change > 0 ? 'cr' : 'dr', Math.abs(change)]]);
  }
  return id;
}

// For records whose cash went through a drawer in the same transaction, and so at the same instant. `at`
// is that instant as the database writes it, because a Date drops the last digits.
export async function undoCash(client: pg.PoolClient, ctx: Ctx, of: { kind: CashKind; at: string; amountMinor: number }, reason: string) {
  const m = (await client.query(
    `SELECT id, shift_id FROM cash_movements m WHERE ${MINE} AND kind = $1 AND at = $2 AND amount_minor = $3 AND reverses IS NULL AND NOT EXISTS (SELECT 1 FROM cash_movements r WHERE r.reverses = m.id) LIMIT 1`,
    [of.kind, of.at, of.amountMinor])).rows[0];
  if (m) await putRight(client, ctx, { shiftId: m.shift_id, kind: of.kind, change: -of.amountMinor, reason, reverses: m.id });
}

// Cash that was taken or given at that time but recorded as something else.
export async function addCash(client: pg.PoolClient, ctx: Ctx, m: { outletId: string; kind: CashKind; at: string; change: number; reason: string }) {
  const shift = (await client.query('SELECT id FROM cash_shifts WHERE outlet_id = $1 AND opened_at <= $2 AND (closed_at IS NULL OR closed_at >= $2) ORDER BY opened_at DESC LIMIT 1', [m.outletId, m.at])).rows[0];
  if (shift) await putRight(client, ctx, { shiftId: shift.id, kind: m.kind, change: m.change, reason: m.reason });
}

const OWN_ACCOUNT: Partial<Record<CashKind, string>> = { bank: '1020', expense: '6900' };
const IN_THE_DRAWER = new Set<CashKind>(['bank', 'expense', 'to_safe', 'from_safe']);

export async function undoCashMovement(db: Db, ctx: Ctx, id: string, reason: string): Promise<ShiftRow | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const m = (await client.query('SELECT id, shift_id, kind, amount_minor, reverses, reason FROM cash_movements WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!m) return { error: 'not_found' };
    if (m.reverses || !IN_THE_DRAWER.has(m.kind)) return { error: 'cannot_be_undone' };
    if ((await client.query('SELECT 1 FROM cash_movements WHERE reverses = $1', [id])).rows[0]) return { error: 'already_undone' };
    const amount = Number(m.amount_minor), undone = await putRight(client, ctx, { shiftId: m.shift_id, kind: m.kind, change: -amount, reason: `Undone: ${reason}`, reverses: id });
    const account = OWN_ACCOUNT[m.kind as CashKind];
    if (account) await autoPost(client, ctx.tenantId, `Undone: ${m.reason} (${reason})`, 'cash_movement', `cash:${undone}`, ctx.user.id, [['1000', 'dr', -amount], [account, 'cr', -amount]]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'shift.cash_undo', entity: 'cash_shift', entityId: m.shift_id });
    return getShift(client, m.shift_id);
  });
}

// Until the next drawer is opened, which starts from this count.
export async function recount(db: Db, ctx: Ctx, id: string, to: { countedMinor: number; bankedMinor: number; reason: string }): Promise<ShiftRow | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const s = (await client.query(
      `SELECT s.*, s.closed_at < (SELECT books_since FROM subscriptions WHERE tenant_id = $2) AS before_books FROM cash_shifts s WHERE id = $1 FOR UPDATE`, [id, ctx.tenantId])).rows[0];
    if (!s) return { error: 'not_found' };
    if (!s.closed_at) return { error: 'shift_still_open' };
    if ((await client.query('SELECT 1 FROM cash_shifts n JOIN cash_shifts s ON n.outlet_id = s.outlet_id AND n.opened_at > s.opened_at WHERE s.id = $1 LIMIT 1', [id])).rows[0]) return { error: 'next_drawer_opened' };
    const [counted, banked] = [Number(s.counted_minor), Number(s.banked_minor ?? 0)];
    const more = to.countedMinor - counted, moreBanked = to.bankedMinor - banked;
    if (!more && !moreBanked) return getShift(client, id);
    const r = (await client.query(
      'INSERT INTO cash_recounts (tenant_id, shift_id, old_counted_minor, new_counted_minor, old_banked_minor, new_banked_minor, reason, by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [ctx.tenantId, id, counted, to.countedMinor, banked, to.bankedMinor, to.reason, ctx.user.id])).rows[0];
    await client.query('UPDATE cash_shifts SET counted_minor = $2, banked_minor = $3 WHERE id = $1', [id, to.countedMinor, to.bankedMinor]);
    const side = (n: number, whenMore: 'dr' | 'cr') => ((n > 0) === (whenMore === 'dr') ? 'dr' : 'cr');
    await autoPost(client, ctx.tenantId, `Drawer count corrected: ${to.reason}`, 'cash_shift', `counted:${r.id}`, ctx.user.id, [
      ['1000', side(more, 'dr'), Math.abs(more)], [s.before_books ? '3000' : '5200', side(more, 'cr'), Math.abs(more)],
      ['1020', side(moreBanked, 'dr'), Math.abs(moreBanked)], ['1000', side(moreBanked, 'cr'), Math.abs(moreBanked)]]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'shift.recount', entity: 'cash_shift', entityId: id });
    return getShift(client, id);
  });
}

// ---------- Suppliers ----------
const HELD_IN = { cash: '1000', bank: '1020' } as const;

export async function cancelInvoice(db: Db, ctx: Ctx, id: string, reason: string): Promise<PPG.InvoiceRow | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const order = (await client.query('SELECT purchase_order_id FROM supplier_invoices WHERE id = $1', [id])).rows[0];
    if (order) await PPG.lockPurchaseOrder(client, ctx.tenantId, order.purchase_order_id);
    const i = await PPG.lockInvoice(client, ctx.tenantId, id);
    if (!i) return { error: 'not_found' };
    if (i.status === 'cancelled') return i;
    if (i.payments.some(p => !p.undone)) return { error: 'undo_payments_first' };
    await client.query('UPDATE supplier_invoices SET cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1', [id, ctx.user.id, reason]);
    const extra = i.totalMinor - i.matchedMinor;
    await autoPost(client, ctx.tenantId, `Supplier invoice ${i.invoiceNumber} cancelled: ${reason}`, 'supplier_invoice', `invoice_cancelled:${id}`, ctx.user.id,
      [['2000', 'dr', i.totalMinor], ['5050', extra > 0 ? 'cr' : 'dr', Math.abs(extra)], ['2100', 'cr', i.matchedMinor]]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'invoice.cancel', entity: 'supplier_invoice', entityId: id });
    return (await PPG.lockInvoice(client, ctx.tenantId, id))!;
  });
}

// What the supplier gives back: off what is still owed, or as money. Goods sent back leave the stock as
// their own record (reason "returned"), which posts to the same account.
export async function supplierCredit(db: Db, ctx: Ctx, id: string, c: { how: 'owed' | 'cash' | 'bank'; amountMinor: number; reason: string; idempotencyKey: string }): Promise<PPG.InvoiceRow | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const i = await PPG.lockInvoice(client, ctx.tenantId, id);
    if (!i) return { error: 'not_found' };
    const usedFor = await PPG.supplierPaymentInvoice(client, ctx.tenantId, c.idempotencyKey);
    if (usedFor) return usedFor === id ? i : { error: 'conflict' };
    if (i.status === 'cancelled') return { error: 'invoice_cancelled' };
    if (c.how === 'owed' ? c.amountMinor > i.dueMinor : c.amountMinor > i.paidMinor - i.moneyBackMinor) return { error: c.how === 'owed' ? 'exceeds_outstanding' : 'exceeds_paid' };
    if (c.how === 'cash') await payFromDrawer(client, ctx, { outletId: i.outletId, kind: 'supplier', amountMinor: -c.amountMinor, reason: `Money back, invoice ${i.invoiceNumber}` });
    const paymentId = await PPG.createSupplierPayment(client, ctx, { invoiceId: id, kind: c.how === 'owed' ? 'credit' : 'money_back', amountMinor: c.amountMinor, method: c.how === 'owed' ? null : c.how, reason: c.reason, idempotencyKey: c.idempotencyKey });
    await autoPost(client, ctx.tenantId, `Supplier credit, invoice ${i.invoiceNumber}: ${c.reason}`, 'supplier_payment', `supplier_payment:${paymentId}`, ctx.user.id,
      [[c.how === 'owed' ? '2000' : HELD_IN[c.how], 'dr', c.amountMinor], ['5050', 'cr', c.amountMinor]]);
    return (await PPG.lockInvoice(client, ctx.tenantId, id))!;
  });
}

export async function undoSupplierPayment(db: Db, ctx: Ctx, id: string, reason: string): Promise<PPG.InvoiceRow | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const p = (await client.query('SELECT *, at::text AS exact_at FROM supplier_payments WHERE id = $1', [id])).rows[0];
    if (!p) return { error: 'not_found' };
    const i = (await PPG.lockInvoice(client, ctx.tenantId, p.invoice_id))!, own = i.payments.find(x => x.id === id);
    if (!own) return { error: 'cannot_be_undone' };
    if (own.undone) return i;
    const amountMinor = Number(p.amount_minor), kind = p.kind as PPG.SupplierPayment['kind'];
    if (kind === 'payment' && i.paidMinor - amountMinor < i.moneyBackMinor) return { error: 'undo_money_back_first' };
    if (p.method === 'cash') await undoCash(client, ctx, { kind: 'supplier', at: p.exact_at, amountMinor: kind === 'payment' ? -amountMinor : amountMinor }, `Undone: invoice ${i.invoiceNumber}`);
    const paymentId = await PPG.createSupplierPayment(client, ctx, { invoiceId: i.id, kind, amountMinor: -amountMinor, method: p.method, reason, reverses: id, idempotencyKey: `undo:${id}` });
    const held = p.method ? HELD_IN[p.method as 'cash' | 'bank'] : '';
    const [dr, cr] = kind === 'payment' ? [held, '2000'] : ['5050', kind === 'credit' ? '2000' : held];
    await autoPost(client, ctx.tenantId, `Undone on supplier invoice ${i.invoiceNumber}: ${reason}`, 'supplier_payment', `supplier_payment:${paymentId}`, ctx.user.id, [[dr, 'dr', amountMinor], [cr, 'cr', amountMinor]]);
    return (await PPG.lockInvoice(client, ctx.tenantId, i.id))!;
  });
}

// ---------- Goods received ----------
export async function cancelDelivery(db: Db, ctx: Ctx, orderId: string, key: string, reason: string): Promise<PPG.PurchaseOrderRow | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const po = await PPG.lockPurchaseOrder(client, ctx.tenantId, orderId);
    const delivery = po?.deliveries.find(d => d.key === key);
    if (!po || !delivery) return { error: 'not_found' };
    if (delivery.cancelled) return po;
    const after = po.lines.map(l => {
      const receivedQty = l.receivedQty - (delivery.lines.find(d => d.ingredientId === l.ingredientId)?.qty ?? 0);
      return { ...l, receivedQty, valueMinor: PPG.lineValue(l, receivedQty) };
    });
    if (after.reduce((s, l) => s + l.valueMinor, 0) < await PPG.matchedMinorFor(client, ctx.tenantId, orderId)) return { error: 'cancel_invoice_first' };
    let value = 0;
    for (const d of delivery.lines.toSorted((a, b) => (a.ingredientId < b.ingredientId ? -1 : 1))) {
      const line = po.lines.find(l => l.ingredientId === d.ingredientId)!, valueMinor = line.receivedMinor - after.find(l => l.ingredientId === d.ingredientId)!.valueMinor;
      await postRestatement(client, ctx.tenantId, await IPG.cancelReceipt(client, ctx, d.movementId, valueMinor), ctx.user.id);
      value += valueMinor;
    }
    await PPG.takeBackReceipt(client, orderId, after);
    await autoPost(client, ctx.tenantId, `Delivery cancelled, PO #${po.number}: ${reason}`, 'goods_receipt', `grn_cancelled:${orderId}:${key}`, ctx.user.id, [['2100', 'dr', value], ['1200', 'cr', value]]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'po.receive_undo', entity: 'purchase_order', entityId: orderId });
    return (await PPG.lockPurchaseOrder(client, ctx.tenantId, orderId))!;
  });
}

// Stock that was added without a purchase order.
export async function undoStockReceipt(db: Db, ctx: Ctx, id: string, reason: string): Promise<IPG.MovementRow | Err> {
  return withTenant(db, ctx.tenantId, async client => {
    const m = (await client.query('SELECT id, type, ref, qty, value_minor, at::text AS exact_at FROM movements WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!m) return { error: 'not_found' };
    if (m.type !== 'receipt' || m.ref || Number(m.qty) <= 0) return { error: 'cannot_be_undone' };
    if ((await client.query('SELECT 1 FROM movements WHERE reverses = $1', [id])).rows[0]) return { error: 'already_undone' };
    const value = Number(m.value_minor);
    const paidFrom = (await client.query(
      `SELECT a.code FROM journal_entries e JOIN journal_lines l ON l.journal_entry_id = e.id AND l.credit_minor > 0 JOIN accounts a ON a.id = l.account_id WHERE e.${MINE} AND e.source_key = $1`, [`movement:${id}`])).rows[0]?.code ?? '2100';
    await undoCash(client, ctx, { kind: 'stock', at: m.exact_at, amountMinor: -value }, `Undone: ${reason}`);
    const back = await IPG.cancelReceipt(client, ctx, id, value);
    await autoPost(client, ctx.tenantId, `Stock received by mistake: ${reason}`, 'stock_receipt', `movement:${back.id}`, ctx.user.id, [[paidFrom, 'dr', value], ['1200', 'cr', value]]);
    await postRestatement(client, ctx.tenantId, back, ctx.user.id);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'stock.receipt_undo', entity: 'ingredient', entityId: back.ingredientId });
    return back;
  });
}
