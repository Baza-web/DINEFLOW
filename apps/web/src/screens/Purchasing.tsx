import { useState } from 'react';
import { ClipboardList, FileText, Plus, Trash2, Truck } from 'lucide-react';
import { api, can, getSession, post } from '../lib/api';
import { addDays, count, dateTime, day, money, moneyInput, parseMoney, parseWhole, today } from '../lib/format';
import { go, goBackTo, useLoad, useOnceKey, useOutlets } from '../lib/hooks';
import type { Ingredient, Invoice, PurchaseOrder, Supplier } from '../lib/types';
import { Badge, check, Dialog, Empty, Field, FormDialog, Loading, Notice, Page, Stat, Table, Tabs, toast, UndoDialog, useAct } from '../ui/ui';

const STATUS: Record<PurchaseOrder['status'], [string, 'warn' | 'info' | 'ok' | 'neutral' | 'bad']> = {
  draft: ['Needs approval', 'warn'], approved: ['Awaiting delivery', 'info'], partial: ['Part delivered', 'info'], received: ['Delivered', 'ok'], cancelled: ['Cancelled', 'neutral'],
};
interface Data { orders: PurchaseOrder[]; suppliers: Supplier[]; ingredients: Ingredient[]; invoices: Invoice[] }
type Doing = 'order' | 'supplier' | null;

export function Purchasing({ parts }: { parts: string[] }) {
  const tabs: [string, string][] = [['orders', 'Purchase orders'], ...(can('proc.invoice.view') ? [['invoices', 'Supplier invoices'] as [string, string]] : []), ['suppliers', 'Suppliers']];
  const tab = tabs.find(t => t[0] === parts[0])?.[0] ?? 'orders';
  const [doing, setDoing] = useState<Doing>(null);
  const { data, error, reload } = useLoad(async (): Promise<Data> => {
    const [orders, suppliers, ingredients, invoices] = await Promise.all([
      api<PurchaseOrder[]>('GET', '/purchase-orders'), can('proc.supplier.view') ? api<Supplier[]>('GET', '/suppliers') : [],
      can('inv.ingredient.view') ? api<Ingredient[]>('GET', '/ingredients') : [], can('proc.invoice.view') ? api<Invoice[]>('GET', '/supplier-invoices') : [],
    ]);
    // What still has to be paid comes first, soonest due at the top.
    const paid = (i: Invoice) => Number(i.dueMinor === 0);
    invoices.sort((a, b) => paid(a) - paid(b) || (paid(a) ? -1 : 1) * a.dueDate.localeCompare(b.dueDate));
    return { orders: orders.reverse(), suppliers, ingredients, invoices };
  }, []);
  const action = tab === 'orders' && can('proc.po.create') ? <button disabled={!data?.suppliers.length || !data.ingredients.length} onClick={() => setDoing('order')}><Plus aria-hidden /> New purchase order</button>
    : tab === 'suppliers' && can('proc.supplier.manage') ? <button onClick={() => setDoing('supplier')}><Plus aria-hidden /> Add supplier</button> : null;
  const open = data?.orders.find(o => tab === 'orders' && o.id === parts[1]);
  return (
    <Page title="Purchasing" actions={action}>
      <Tabs base="purchasing" current={tab} items={tabs} />
      {!data ? <Loading error={error} retry={reload} /> : <>
        {tab === 'orders' && <OrdersTab d={data} />}
        {tab === 'invoices' && <Invoices d={data} onChange={reload} />}
        {tab === 'suppliers' && (data.suppliers.length === 0 ? <Empty icon={Truck} title="No suppliers yet" action={action}>Add who you buy from, then raise purchase orders to them.</Empty>
          : <Table caption="Suppliers" rows={data.suppliers} rowKey={s => s.id} cols={[{ head: 'Supplier', cell: s => s.name }, { head: 'Contact', cell: s => s.contact ?? '–' }, { head: 'Orders', num: true, cell: s => count(data.orders.filter(o => o.supplierId === s.id).length) }]} />)}
        {open && <OrderPanel key={open.id} o={open} d={data} onClose={() => goBackTo('purchasing/orders')} onChange={reload} />}
        {doing === 'order' && <NewOrder d={data} onClose={() => setDoing(null)} onDone={reload} />}
        {doing === 'supplier' && <NewSupplier onClose={() => setDoing(null)} onDone={reload} />}
      </>}
    </Page>
  );
}

const supplierName = (d: Data, id: string) => d.suppliers.find(s => s.id === id)?.name ?? '–';

function OrdersTab({ d }: { d: Data }) {
  const { outletId, outlets, nameOf } = useOutlets();
  const rows = d.orders.filter(o => !outletId || o.outletId === outletId);
  if (!d.orders.length && can('proc.supplier.view') && can('inv.ingredient.view') && (!d.suppliers.length || !d.ingredients.length)) return <Empty icon={ClipboardList} title="Set up purchasing" action={!d.suppliers.length ? <a className="button" href="#/purchasing/suppliers">Add a supplier</a> : <a className="button" href="#/inventory/ingredients">Add ingredients</a>}>You need at least one supplier and one ingredient before raising a purchase order.</Empty>;
  if (!rows.length) return <Empty icon={ClipboardList} title="No purchase orders yet">Raise one to a supplier. Someone else approves it, then you receive the goods into stock.</Empty>;
  return <Table caption="Purchase orders" rows={rows} rowKey={o => o.id} onOpen={o => go(`purchasing/orders/${o.id}`)} cols={[
    { head: 'Order', cell: o => `PO ${o.number}` }, { head: 'Supplier', cell: o => supplierName(d, o.supplierId) },
    ...(!outletId && outlets.length > 1 ? [{ head: 'For', cell: (o: PurchaseOrder) => nameOf(o.outletId) }] : []),
    { head: 'Status', cell: o => <Badge tone={STATUS[o.status][1]}>{STATUS[o.status][0]}</Badge> }, { head: 'Total', num: true, cell: o => money(o.totalMinor) },
  ]} />;
}

function OrderPanel({ o, d, onClose, onChange }: { o: PurchaseOrder; d: Data; onClose: () => void; onChange: () => Promise<void> }) {
  const { nameOf } = useOutlets();
  const { busy, act } = useAct();
  const [sub, setSub] = useState<'receive' | 'invoice' | 'cancel' | null>(null);
  const ing = (id: string) => d.ingredients.find(i => i.id === id);
  const mine = o.createdBy === getSession()?.userId;
  const received = o.lines.reduce((s, l) => s + l.receivedMinor, 0);
  const invoices = d.invoices.filter(i => i.purchaseOrderId === o.id);
  const toInvoice = received - invoices.reduce((s, i) => (i.status === 'cancelled' ? s : s + i.matchedMinor), 0);
  const [undoing, setUndoing] = useState<PurchaseOrder['deliveries'][number] | null>(null);
  const what = (x: PurchaseOrder['deliveries'][number]) => x.lines.map(l => `${ing(l.ingredientId)?.name ?? 'Ingredient'} ${count(l.qty)} ${ing(l.ingredientId)?.unit ?? ''}`).join(', ');
  const act_ = (what: string, done: string) => act(async () => { try { await post(`/purchase-orders/${o.id}/${what}`); } finally { await onChange(); } }, done);
  return (
    <Dialog side title={`PO ${o.number}`} onClose={onClose}>
      <div className="form-body">
        <p className="badges"><Badge tone={STATUS[o.status][1]}>{STATUS[o.status][0]}</Badge></p>
        <p className="muted">{supplierName(d, o.supplierId)} · for {nameOf(o.outletId)}</p>
        <ul className="lines plain">{o.lines.map(l => <li key={l.ingredientId}><div><span>{ing(l.ingredientId)?.name ?? '–'}</span><small>{count(l.qty)} {ing(l.ingredientId)?.unit}{o.status !== 'draft' && `, ${count(l.receivedQty)} delivered`}</small></div><strong>{money(l.totalMinor)}</strong></li>)}</ul>
        <dl className="totals"><dt className="big">Total</dt><dd className="big">{money(o.totalMinor)}</dd>{received > 0 && <><dt>Delivered so far</dt><dd>{money(received)}</dd></>}{received > 0 && can('proc.invoice.view') && <><dt>Not invoiced yet</dt><dd>{money(toInvoice)}</dd></>}</dl>
        {o.deliveries.length > 0 && <section><h3>Deliveries</h3><ul className="pays">{o.deliveries.map(x => <li key={x.key}><div><span>{dateTime(x.at)}</span><small>{what(x)}</small></div>{x.cancelled ? <Badge>Cancelled</Badge> : can('proc.po.receive') && <button className="ghost small" onClick={() => setUndoing(x)}>Cancel</button>}</li>)}</ul></section>}
        {invoices.length > 0 && <section><h3>Invoices</h3><ul className="pays">{invoices.map(i => <li key={i.id}><div><span>{i.invoiceNumber}</span><small>Due {day(i.dueDate)}</small></div>{i.status === 'cancelled' ? <><s>{money(i.totalMinor)}</s><Badge>Cancelled</Badge></> : money(i.totalMinor)}</li>)}</ul></section>}
        {o.status === 'draft' && mine && can('proc.po.approve') && <Notice tone="info">You raised this order, so a colleague has to approve it.</Notice>}
      </div>
      <footer className="stack">
        {o.status === 'draft' && !mine && can('proc.po.approve') && <button className="big" disabled={busy} onClick={() => act_('approve', `PO ${o.number} approved`)}>Approve</button>}
        {(o.status === 'approved' || o.status === 'partial') && can('proc.po.receive') && <button className="big" onClick={() => setSub('receive')}>Receive goods</button>}
        {toInvoice > 0 && can('proc.invoice.create') && <button className={o.status === 'received' ? 'big' : 'ghost'} onClick={() => setSub('invoice')}>Enter supplier invoice</button>}
        {(o.status === 'draft' || o.status === 'approved') && can('proc.po.cancel') && <button className="ghost bad" onClick={() => setSub('cancel')}>Cancel order</button>}
      </footer>
      {undoing && <UndoDialog title="Cancel this delivery?" submit="Cancel delivery" done="Delivery cancelled" onClose={() => setUndoing(null)} run={async reason => { try { await post(`/purchase-orders/${o.id}/cancel-delivery`, { key: undoing.key, reason }); } finally { await onChange(); } }}>
        <p><strong>{what(undoing)}</strong></p>
        <p>The goods come out of stock, and what was cooked since is costed again without them. Then receive what really arrived. If you have counted these items since, count them again afterwards.</p>
      </UndoDialog>}
      {sub === 'receive' && <Receive o={o} d={d} onClose={() => setSub(null)} onDone={onChange} />}
      {sub === 'invoice' && <EnterInvoice o={o} maxMinor={toInvoice} onClose={() => setSub(null)} onDone={onChange} />}
      {sub === 'cancel' && <FormDialog danger title={`Cancel PO ${o.number}?`} submit="Cancel order" onClose={() => setSub(null)} onSubmit={async () => { await post(`/purchase-orders/${o.id}/cancel`); await onChange(); toast(`PO ${o.number} cancelled`); }}><p>This cannot be undone. Remember to tell the supplier.</p></FormDialog>}
    </Dialog>
  );
}

function Receive({ o, d, onClose, onDone }: { o: PurchaseOrder; d: Data; onClose: () => void; onDone: () => Promise<void> }) {
  const due = o.lines.filter(l => l.receivedQty < l.qty);
  const [qty, setQty] = useState<Record<string, string>>(() => Object.fromEntries(due.map(l => [l.ingredientId, String(l.qty - l.receivedQty)])));
  const once = useOnceKey(JSON.stringify([o.id, qty, o.lines]));
  return (
    <FormDialog title={`Receive PO ${o.number}`} submit="Add to stock" onClose={onClose} onSubmit={async () => {
      const lines = due.map(l => {
        const q = check(parseWhole(qty[l.ingredientId] || '0'), 'Enter each quantity as a whole number.');
        check(q <= l.qty - l.receivedQty, 'A quantity is more than is still due.');
        return { ingredientId: l.ingredientId, qty: q };
      }).filter(l => l.qty > 0);
      check(lines.length > 0, 'Enter what was delivered.');
      await post(`/purchase-orders/${o.id}/receive`, { idempotencyKey: once.key(), lines });
      once.done(); await onDone(); toast('Goods added to stock');
    }}>
      <p>Change any quantity that differs from what arrived.</p>
      {due.map(l => { const i = d.ingredients.find(x => x.id === l.ingredientId); return <Field key={l.ingredientId} label={`${i?.name ?? 'Ingredient'} (${i?.unit ?? ''})`} hint={`${count(l.qty - l.receivedQty)} still due`}><input inputMode="numeric" value={qty[l.ingredientId]} onChange={e => setQty(q => ({ ...q, [l.ingredientId]: e.target.value }))} /></Field>; })}
    </FormDialog>
  );
}

function EnterInvoice({ o, maxMinor, onClose, onDone }: { o: PurchaseOrder; maxMinor: number; onClose: () => void; onDone: () => Promise<void> }) {
  const [number, setNumber] = useState('');
  const [date, setDate] = useState(today());
  const [due, setDue] = useState(addDays(today(), 30));
  const [total, setTotal] = useState(moneyInput(maxMinor));
  const [accept, setAccept] = useState(false);
  const diff = (parseMoney(total) ?? maxMinor) - maxMinor;
  return (
    <FormDialog title={`Invoice for PO ${o.number}`} submit="Save invoice" onClose={onClose} onSubmit={async () => {
      check(date, 'Choose the invoice date.'); check(due >= date, 'The due date is before the invoice date.');
      await post('/supplier-invoices', { purchaseOrderId: o.id, invoiceNumber: check(number.trim(), "Enter the supplier's invoice number."), invoiceDate: date, dueDate: due, totalMinor: check(parseMoney(total) || undefined, 'Enter the invoice total.'), acceptDifference: accept && diff !== 0 });
      await onDone(); toast('Invoice saved');
    }}>
      <Field label="Invoice number" hint="As printed on the supplier's invoice"><input data-autofocus value={number} onChange={e => setNumber(e.target.value)} /></Field>
      <div className="pair"><Field label="Invoice date"><input type="date" value={date} onChange={e => setDate(e.target.value)} /></Field><Field label="Due date"><input type="date" value={due} onChange={e => setDue(e.target.value)} /></Field></div>
      <Field label="Total" hint={`Goods delivered and not yet invoiced come to ${money(maxMinor)}`}><input inputMode="decimal" value={total} onChange={e => setTotal(e.target.value)} /></Field>
      {diff !== 0 && <label className="check"><input type="checkbox" checked={accept} onChange={e => setAccept(e.target.checked)} /> <span>This is the final invoice for what was delivered. Accept that it is {money(Math.abs(diff))} {diff > 0 ? 'more' : 'less'}.</span></label>}
    </FormDialog>
  );
}

function Invoices({ d, onChange }: { d: Data; onChange: () => Promise<void> }) {
  const [openId, setOpen] = useState<string | null>(null);
  const [paying, setPaying] = useState<Invoice | null>(null);
  const { outletId, outlets, nameOf } = useOutlets();
  const rows = d.invoices.filter(i => !outletId || i.outletId === outletId);
  if (!rows.length) return <Empty icon={FileText} title="No supplier invoices yet">Open a delivered purchase order to enter its invoice.</Empty>;
  const now = today();
  const overdue = rows.filter(i => i.dueDate < now && i.dueMinor > 0);
  const total = (l: Invoice[]) => money(l.reduce((s, i) => s + i.dueMinor, 0));
  return <>
    <div className="stats"><Stat label="You owe" value={total(rows)} /><Stat label="Overdue" value={total(overdue)} /><Stat label="Due in 7 days" value={total(rows.filter(i => i.dueDate >= now && i.dueDate <= addDays(now, 7)))} /></div>
    <Table caption="Supplier invoices" rows={rows} rowKey={i => i.id} onOpen={i => setOpen(i.id)} cols={[
      { head: 'Invoice', cell: i => i.invoiceNumber }, { head: 'Supplier', cell: i => <span className="clip">{supplierName(d, i.supplierId)}</span> }, { head: 'For', cell: i => <a href={`#/purchasing/orders/${i.purchaseOrderId}`}>PO {i.purchaseOrderNumber}</a> },
      ...(!outletId && outlets.length > 1 ? [{ head: 'Outlet', cell: (i: Invoice) => nameOf(i.outletId) }] : []),
      { head: 'Due', cell: i => day(i.dueDate) }, { head: 'Status', cell: i => invoiceBadge(i) },
      { head: 'Total', num: true, cell: i => money(i.totalMinor) }, { head: 'Still to pay', num: true, cell: i => money(i.dueMinor) },
      { head: '', cell: i => i.dueMinor > 0 && can('proc.invoice.pay') && <button className="ghost small" onClick={() => setPaying(i)}>Pay</button> },
    ]} />
    {openId && d.invoices.some(i => i.id === openId) && <InvoicePanel i={d.invoices.find(i => i.id === openId)!} supplier={supplierName(d, d.invoices.find(i => i.id === openId)!.supplierId)} onClose={() => setOpen(null)} onDone={onChange} />}
    {paying && <PayInvoice i={paying} supplier={supplierName(d, paying.supplierId)} onClose={() => setPaying(null)} onDone={onChange} />}
  </>;
}

const invoiceBadge = (i: Invoice) => i.status === 'cancelled' ? <Badge>Cancelled</Badge> : i.status === 'paid' ? <Badge tone="ok">Paid</Badge> : i.dueDate < today() ? <Badge tone="bad">Overdue</Badge> : i.status === 'part_paid' ? <Badge tone="warn">Part paid</Badge> : <Badge>Not paid</Badge>;
type SupplierMoney = Invoice['payments'][number];
const paidHow = (p: SupplierMoney) => (p.kind === 'credit' ? 'Taken off by the supplier' : `${p.kind === 'payment' ? 'Paid' : 'Money back'}, ${p.method === 'cash' ? 'cash' : 'bank'}`);

function InvoicePanel({ i, supplier, onClose, onDone }: { i: Invoice; supplier: string; onClose: () => void; onDone: () => Promise<void> }) {
  const [sub, setSub] = useState<'pay' | 'credit' | 'cancel' | null>(null);
  const [undoing, setUndoing] = useState<SupplierMoney | null>(null);
  const close = () => setSub(null), enter = can('proc.invoice.create'), open = i.status !== 'cancelled';
  const after = async (path: string, reason: string) => { try { await post(path, { reason }); } finally { await onDone(); } };
  return (
    <Dialog side title={`Invoice ${i.invoiceNumber}`} onClose={onClose}>
      <div className="form-body">
        <p className="badges">{invoiceBadge(i)}</p>
        <dl className="facts"><dt>Supplier</dt><dd>{supplier}</dd><dt>For</dt><dd><a href={`#/purchasing/orders/${i.purchaseOrderId}`}>PO {i.purchaseOrderNumber}</a></dd><dt>Dated</dt><dd>{day(i.invoiceDate)}</dd><dt>Due</dt><dd>{day(i.dueDate)}</dd></dl>
        {i.cancelReason && <p className="muted">Cancelled: {i.cancelReason}</p>}
        <dl className="totals"><dt>Total</dt><dd>{money(i.totalMinor)}</dd>{i.creditMinor > 0 && <><dt>Taken off by the supplier</dt><dd>−{money(i.creditMinor)}</dd></>}{i.paidMinor > 0 && <><dt>Paid</dt><dd>−{money(i.paidMinor)}</dd></>}<dt className="big">Still to pay</dt><dd className="big">{money(i.dueMinor)}</dd>{i.moneyBackMinor > 0 && <><dt>Money the supplier gave back</dt><dd>{money(i.moneyBackMinor)}</dd></>}</dl>
        {i.payments.length > 0 && <section><h3>Payments and credits</h3><ul className="pays">{i.payments.map(p => (
          <li key={p.id}><div><span>{paidHow(p)}</span><small>{dateTime(p.at)}{p.reason && `, ${p.reason}`}</small></div>
            {p.undone ? <><s>{money(p.amountMinor)}</s><Badge>Undone</Badge></> : <>{money(p.amountMinor)}{can('proc.invoice.pay') && <button className="ghost small" onClick={() => setUndoing(p)}>Undo</button>}</>}</li>))}</ul></section>}
      </div>
      {open && <footer className="stack">
        {i.dueMinor > 0 && can('proc.invoice.pay') && <button className="big" onClick={() => setSub('pay')}>Record a payment</button>}
        {enter && <div className="row-buttons">{(i.dueMinor > 0 || i.paidMinor > i.moneyBackMinor) && <button className="ghost" onClick={() => setSub('credit')}>Supplier credit</button>}<button className="ghost bad" onClick={() => setSub('cancel')}>Cancel invoice</button></div>}
      </footer>}
      {sub === 'pay' && <PayInvoice i={i} supplier={supplier} onClose={close} onDone={onDone} />}
      {sub === 'credit' && <CreditDialog i={i} onClose={close} onDone={onDone} />}
      {sub === 'cancel' && <UndoDialog title={`Cancel invoice ${i.invoiceNumber}?`} submit="Cancel invoice" done="Invoice cancelled" onClose={close} run={reason => after(`/supplier-invoices/${i.id}/cancel`, reason)}>
        <p>For an invoice entered by mistake. It no longer counts as money you owe, and you can enter the right one from PO {i.purchaseOrderNumber}.</p>
      </UndoDialog>}
      {undoing && <UndoDialog title="Undo this?" done="Undone" onClose={() => setUndoing(null)} run={reason => after(`/supplier-payments/${undoing.id}/undo`, reason)}>
        <p><strong>{paidHow(undoing)}, {money(undoing.amountMinor)}</strong></p>
        <p>Use this when it was written down by mistake. If the supplier really sent money back, record a supplier credit instead.</p>
      </UndoDialog>}
    </Dialog>
  );
}

function CreditDialog({ i, onClose, onDone }: { i: Invoice; onClose: () => void; onDone: () => Promise<void> }) {
  const back = i.paidMinor - i.moneyBackMinor;
  const [how, setHow] = useState(i.dueMinor > 0 ? 'owed' : 'bank');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const once = useOnceKey(JSON.stringify([i.id, how, amount, reason, i.payments.length]));
  const most = how === 'owed' ? i.dueMinor : back;
  return (
    <FormDialog title="Supplier credit" submit="Record credit" onClose={onClose} onSubmit={async () => {
      const amountMinor = check(parseMoney(amount) || undefined, 'Enter an amount.');
      check(amountMinor <= most, how === 'owed' ? `Only ${money(most)} is still owed.` : `You have only paid ${money(most)}.`);
      await post(`/supplier-invoices/${i.id}/credits`, { idempotencyKey: once.key(), how, amountMinor, reason: check(reason.trim(), 'Say what it is for.') });
      once.done(); await onDone(); toast(`${money(amountMinor)} credit recorded`);
    }}>
      <Field label="How they give it"><select value={how} onChange={e => setHow(e.target.value)}>{i.dueMinor > 0 && <option value="owed">Taken off what we owe</option>}{back > 0 && <><option value="bank">Paid back to our bank</option><option value="cash">Paid back in cash</option></>}</select></Field>
      <Field label="Amount" hint={`Up to ${money(most)}`}><input data-autofocus inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></Field>
      <Field label="What for"><input value={reason} maxLength={200} onChange={e => setReason(e.target.value)} placeholder="e.g. 2 kg arrived spoiled" /></Field>
      <p className="muted">Sent goods back? Also take them out of stock: Inventory, Record waste, “Returned to supplier”.</p>
    </FormDialog>
  );
}

function PayInvoice({ i, supplier, onClose, onDone }: { i: Invoice; supplier: string; onClose: () => void; onDone: () => Promise<void> }) {
  const left = i.dueMinor;
  const [amount, setAmount] = useState(moneyInput(left));
  const [method, setMethod] = useState('bank');
  const once = useOnceKey(`${i.id}|${amount}|${method}|${i.payments.length}`);
  return (
    <FormDialog title={`Pay invoice ${i.invoiceNumber}`} submit="Record payment" onClose={onClose} onSubmit={async () => {
      const amountMinor = check(parseMoney(amount) || undefined, 'Enter an amount.');
      check(amountMinor <= left, `Only ${money(left)} is owed.`);
      await post(`/supplier-invoices/${i.id}/payments`, { idempotencyKey: once.key(), amountMinor, method: method === 'bank' ? 'bank' : 'cash', ...(method !== 'bank' && { fromDrawer: method === 'drawer' }) });
      once.done(); await onDone(); toast(`${money(amountMinor)} to ${supplier} recorded`);
    }}>
      <p className="muted">This records a payment you make to {supplier}. It does not send money.</p>
      <div className="pair"><Field label="Amount"><input data-autofocus inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></Field>
        <Field label="Paid from"><select value={method} onChange={e => setMethod(e.target.value)}><option value="bank">Bank</option><option value="drawer">Cash drawer</option><option value="cash">Other cash</option></select></Field></div>
    </FormDialog>
  );
}

function NewOrder({ d, onClose, onDone }: { d: Data; onClose: () => void; onDone: () => Promise<void> }) {
  const { outlets, outletId } = useOutlets();
  const [supplierId, setSupplier] = useState(d.suppliers.length === 1 ? d.suppliers[0]!.id : '');
  const [outlet, setOutlet] = useState(outletId || outlets[0]?.id || '');
  const [lines, setLines] = useState([{ ingredientId: '', qty: '', cost: '' }]);
  const set = (i: number, patch: object) => setLines(ls => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const total = lines.reduce((s, l) => s + (parseMoney(l.cost) ?? 0), 0);
  return (
    <FormDialog title="New purchase order" submit="Send for approval" onClose={onClose} onSubmit={async () => {
      check(supplierId, 'Choose a supplier.'); check(outlet, 'Choose an outlet.');
      const body = lines.map(l => ({ ingredientId: check(l.ingredientId, 'Choose an ingredient on every line.'), qty: check(parseWhole(l.qty) || undefined, 'Enter each quantity as a whole number.'), totalMinor: check(parseMoney(l.cost), 'Enter the price of each line, for example 12500.00.') }));
      check(new Set(body.map(l => l.ingredientId)).size === body.length, 'An ingredient is listed twice. Combine the two lines.');
      await post('/purchase-orders', { supplierId, outletId: outlet, lines: body });
      await onDone(); toast('Purchase order sent for approval');
    }}>
      <div className="pair">
        <Field label="Supplier"><select data-autofocus value={supplierId} onChange={e => setSupplier(e.target.value)}><option value="">Choose…</option>{d.suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
        <Field label="Deliver to"><select value={outlet} onChange={e => setOutlet(e.target.value)}>{outlets.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select></Field>
      </div>
      {lines.map((l, i) => {
        const unit = d.ingredients.find(x => x.id === l.ingredientId)?.unit;
        return (
          <div className="po-line" key={i}>
            <Field label="Ingredient"><select value={l.ingredientId} onChange={e => set(i, { ingredientId: e.target.value })}><option value="">Choose…</option>{d.ingredients.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}</select></Field>
            <Field label={`Quantity${unit ? ` (${unit})` : ''}`}><input inputMode="numeric" value={l.qty} onChange={e => set(i, { qty: e.target.value })} /></Field>
            <Field label="Price for all"><input inputMode="decimal" value={l.cost} onChange={e => set(i, { cost: e.target.value })} /></Field>
            {lines.length > 1 && <button type="button" className="icon" aria-label="Remove this line" onClick={() => setLines(ls => ls.filter((_, j) => j !== i))}><Trash2 aria-hidden /></button>}
          </div>
        );
      })}
      <button type="button" className="link" onClick={() => setLines(ls => [...ls, { ingredientId: '', qty: '', cost: '' }])}><Plus aria-hidden /> Add line</button>
      <dl className="totals"><dt className="big">Total</dt><dd className="big">{money(total)}</dd></dl>
    </FormDialog>
  );
}

function NewSupplier({ onClose, onDone }: { onClose: () => void; onDone: () => Promise<void> }) {
  const [name, setName] = useState('');
  const [contact, setContact] = useState('');
  return (
    <FormDialog title="Add a supplier" submit="Add supplier" onClose={onClose} onSubmit={async () => { await post('/suppliers', { name: check(name.trim(), 'Enter a name.'), contact: contact.trim() || undefined }); await onDone(); toast(`${name.trim()} added`); }}>
      <Field label="Name"><input data-autofocus value={name} onChange={e => setName(e.target.value)} /></Field>
      <Field label="Contact (optional)" hint="A phone number, email or person"><input value={contact} onChange={e => setContact(e.target.value)} /></Field>
    </FormDialog>
  );
}
