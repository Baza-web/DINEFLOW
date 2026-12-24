import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Plus, Printer, QrCode, ReceiptText } from 'lucide-react';
import { api, can, getSession, hasModule, isCutOff, lostConnection, post, serverNow } from '../lib/api';
import { ago, dateTime, minorPerUnit, money, moneyInput, orderType, parseMoney, timeOnly, words } from '../lib/format';
import { go, goBackTo, onceKey, useLoad, useOnceKey, useOutlets } from '../lib/hooks';
import { nest } from '../lib/menu';
import type { TakenPayment } from '../lib/offline';
import type { Order, OrderPayment, OrderStatus } from '../lib/types';
import { PrintedTotals, Totals } from '../ui/bill';
import { Sold } from '../ui/dish';
import { GuestOrders } from '../ui/guests';
import { CodeDialog, guestLink, Qr } from '../ui/qr';
import { Badge, check, Dialog, Empty, Field, FormDialog, Loading, Notice, Page, SearchBox, Segmented, Table, Tabs, toast, useAct } from '../ui/ui';
import { DiscountDialog } from './Pos';

const TONE: Record<OrderStatus, 'warn' | 'info' | 'ok' | 'neutral' | 'bad'> = { new: 'warn', preparing: 'info', ready: 'ok', completed: 'neutral', cancelled: 'bad' };
const isOpen = (o: Order) => o.status !== 'completed' && o.status !== 'cancelled';
const owed = (o: Order) => (o.status === 'cancelled' ? 0 : o.totalMinor - o.paidMinor - o.pendingMinor);

function PaidBadge({ o }: { o: Order }) {
  if (o.pendingMinor > 0) return <Badge tone="warn">Confirm payment</Badge>;
  if (o.status === 'cancelled') return <span className="muted">–</span>;
  if (o.paidMinor >= o.totalMinor) return <Badge tone="ok">Paid</Badge>;
  return o.paidMinor > 0 ? <Badge tone="warn">Part paid</Badge> : <Badge>Not paid</Badge>;
}

export function Orders({ parts }: { parts: string[] }) {
  const view = parts[0] === 'all' ? 'all' : 'open';
  const { outletId } = useOutlets();
  const [search, setSearch] = useState('');
  const q = search.trim().toLowerCase().replace(/^#/, '');
  const { data, error, reload } = useLoad(() => api<Order[]>('GET', view === 'open' ? '/orders?open=true' : '/orders'), [view], 8000);
  // The list holds the latest orders only; an older one is looked up by its number.
  const older = view === 'all' && /^\d{1,9}$/.test(q) && data && !data.some(o => String(o.number) === q) ? q : '';
  const { data: found } = useLoad(() => (older ? api<Order[]>('GET', `/orders?number=${older}`) : Promise.resolve([])), [older]);
  const rows = [...(older && found ? found : []), ...(data ?? [])].reverse().filter(o => (!outletId || o.outletId === outletId) && (!q || String(o.number) === q || o.tillRef?.toLowerCase() === q || `${o.tableLabel ?? ''} ${o.guestName ?? ''}`.toLowerCase().includes(q) || o.lines.some(l => l.name.toLowerCase().includes(q))));

  return (
    <Page title="Orders" actions={can('pos.order.create') && <a className="button" href="#/pos"><Plus aria-hidden /> New order</a>}>
      <Tabs base="orders" current={view} items={[['open', 'Open'], ['all', 'All']]} />
      {view === 'open' && <GuestOrders onAccepted={reload} />}
      {!data ? <Loading error={error} retry={reload} /> : <>
        <div className="toolbar"><SearchBox label="Order number, table, name or item" value={search} onChange={setSearch} />{view === 'all' && data.length === 200 && <span className="muted">Latest 200 orders. Search a number to find an older one</span>}</div>
        {rows.length === 0 ? <Empty icon={ReceiptText} title={q ? 'No matching orders' : view === 'open' ? 'No open orders' : 'No orders yet'}>{!q && 'New orders appear here as soon as they are placed.'}</Empty> : (
          <Table caption="Orders" rows={rows} rowKey={o => o.id} onOpen={o => go(`orders/${view}/${o.id}`)} cols={[
            { head: 'Order', cell: o => `#${o.number}`, under: o => o.tillRef && <small>Taken as {o.tillRef}</small> },
            { head: 'Placed', cell: o => (view === 'open' ? ago(o.createdAt) : dateTime(o.createdAt)) },
            { head: 'Type', cell: o => orderType(o.type) + (o.tableLabel ? `, table ${o.tableLabel}` : o.guestName ? ` for ${o.guestName}` : '') },
            { head: 'Items', cell: o => <span className="clip">{nest(o.lines).map(l => `${l.qty} × ${l.name}`).join(', ')}</span> },
            { head: 'Status', cell: o => <Badge tone={TONE[o.status]}>{words(o.status)}</Badge> },
            { head: 'Payment', cell: o => <PaidBadge o={o} /> },
            { head: 'Total', num: true, cell: o => money(o.totalMinor) },
          ]} />
        )}
      </>}
      {parts[1] && <OrderPanel key={parts[1]} id={parts[1]} onClose={() => goBackTo(`orders/${view}`)} onChange={reload} />}
    </Page>
  );
}

function OrderPanel({ id, onClose, onChange }: { id: string; onClose: () => void; onChange: () => void }) {
  const { data: o, error, reload } = useLoad(() => api<Order>('GET', `/orders/${id}`), [id], 8000);
  const { nameOf } = useOutlets();
  const { busy, act } = useAct();
  const [sub, setSub] = useState<'pay' | 'discount' | 'service' | 'cancel' | 'code' | null>(null);
  const [refunding, setRefunding] = useState<OrderPayment | null>(null);
  const refresh = async () => { await reload(); onChange(); };
  const move = (status: OrderStatus, done: string) => act(async () => { try { await post(`/orders/${id}/status`, { status }); } finally { await refresh(); } }, done);

  if (!o) return <Dialog side title="Order" onClose={onClose}><div className="form-body"><Loading error={error} retry={reload} /></div></Dialog>;
  const next = o.status === 'new' ? ['preparing', 'Start preparing'] : o.status === 'preparing' ? ['ready', 'Mark ready'] : o.status === 'ready' ? ['completed', 'Complete order'] : null;
  const canMove = can('pos.order.status');
  return (
    <Dialog side title={`Order #${o.number}`} onClose={onClose}>
      <div className="form-body">
        <p className="badges"><Badge tone={TONE[o.status]}>{words(o.status)}</Badge> <PaidBadge o={o} /></p>
        <p className="muted">{orderType(o.type)}{o.tableLabel && `, table ${o.tableLabel}`}{o.guestName && ` for ${o.guestName}`} · {nameOf(o.outletId)} · {dateTime(o.createdAt)}</p>
        {o.tillRef && <p className="muted">Taken without internet as {o.tillRef}.</p>}
        {o.cancelReason && <p className="muted">Cancelled: {o.cancelReason}</p>}
        {o.note && <Notice tone="info">{o.note}</Notice>}
        <ul className="lines plain">{nest(o.lines).map(l => <li key={l.id}><div><span>{l.qty} × {l.name}</span><Sold line={l} /></div><strong>{money(l.totalMinor)}</strong></li>)}</ul>
        <Totals bill={o}>
          {owed(o) > 0 && o.paidMinor + o.pendingMinor > 0 && <><dt>Still to pay</dt><dd>{money(owed(o))}</dd></>}
        </Totals>
        {o.payments.length > 0 && <section><h3>Payments</h3><ul className="pays">
          {o.payments.map(p => (
            <li key={p.id}>
              <div><span>{p.method === 'room' ? 'Room bill' : words(p.method)} · {money(p.amountMinor)}</span><small>{p.status === 'pending' ? 'Waiting for confirmation' : p.status === 'voided' ? 'Cancelled, not charged' : timeOnly(p.createdAt)}{p.refundedMinor > 0 && ` · ${money(p.refundedMinor)} refunded`}</small></div>
              {p.status === 'pending' && can('pos.payment.verify') && <button className="ghost" disabled={busy} onClick={() => act(async () => { try { await post(`/payments/${p.id}/verify`); } finally { await refresh(); } }, 'Payment confirmed')}>Money received</button>}
              {p.status === 'pending' && can('pos.payment.verify') && <button className="ghost" disabled={busy} onClick={() => act(async () => { try { await post(`/payments/${p.id}/void`); } finally { await refresh(); } }, 'Payment dropped. Take it another way')}>Declined</button>}
              {p.status === 'captured' && p.refundedMinor < p.amountMinor && can('pos.payment.refund') && <button className="ghost" onClick={() => setRefunding(p)}>Refund</button>}
            </li>
          ))}
        </ul></section>}
        <section><h3>History</h3><ol className="history">{o.history.map((h, i) => <li key={i}><span>{h.status === 'new' ? 'Placed' : words(h.status)}</span><small>{dateTime(h.at)}</small></li>)}</ol></section>
      </div>
      <footer className="stack">
        {owed(o) > 0 && can('pos.payment.create') && <button className="big" onClick={() => setSub('pay')}>Take payment</button>}
        {next && canMove && !(next[0] === 'completed' && o.paidMinor < o.totalMinor) && <button className={owed(o) > 0 ? 'ghost' : 'big'} disabled={busy} onClick={() => move(next[0] as OrderStatus, `Order #${o.number}: ${words(next[0]!).toLowerCase()}`)}>{next[1]}</button>}
        <div className="row-buttons">
          <button className="ghost" onClick={() => window.print()}><Printer aria-hidden /> Print</button>
          {o.code && <button className="ghost" onClick={() => setSub('code')}><QrCode aria-hidden /> Code</button>}
          {isOpen(o) && can('pos.order.discount') && <button className="ghost" onClick={() => setSub('discount')}>{o.discountMinor ? 'Change discount' : 'Discount'}</button>}
          {isOpen(o) && o.serviceBp > 0 && can('pos.order.discount') && <button className="ghost" onClick={() => setSub('service')}>No service charge</button>}
          {isOpen(o) && canMove && (o.status === 'new' || can('pos.order.void')) && <button className="ghost bad" onClick={() => setSub('cancel')}>Cancel order</button>}
        </div>
      </footer>
      {sub === 'pay' && <PayDialog title={`Payment for order #${o.number}`} due={owed(o)} order={o} onClose={() => setSub(null)} onPaid={() => { setSub(null); void refresh(); }} />}
      {sub === 'discount' && <DiscountDialog subtotalMinor={o.subtotalMinor} onClose={() => setSub(null)} onApply={async d => { await post(`/orders/${id}/discount`, { amountMinor: d.minor, reason: d.reason }); await refresh(); toast('Discount applied'); }} />}
      {sub === 'service' && <FormDialog title={`Take the service charge off order #${o.number}?`} submit="Take it off" onClose={() => setSub(null)} onSubmit={async () => { await post(`/orders/${id}/service`); await refresh(); toast('Service charge taken off'); }}><p>{money(o.serviceMinor)} comes off this bill, with any tax on it. It cannot be put back on this order.</p></FormDialog>}
      {sub === 'code' && o.code && <CodeDialog title={`Order #${o.number}`} link={guestLink(o.code)} onClose={() => setSub(null)}><p>The customer scans this to follow the order on their own phone and keep the receipt. Scan it yourself to find this order again.</p></CodeDialog>}
      {sub === 'cancel' && <CancelDialog o={o} onClose={() => setSub(null)} onDone={refresh} />}
      {refunding && <RefundDialog order={o} payment={refunding} onClose={() => setRefunding(null)} onDone={refresh} />}
      <Receipt o={o} outlet={nameOf(o.outletId)} />
    </Dialog>
  );
}

function CancelDialog({ o, onClose, onDone }: { o: Order; onClose: () => void; onDone: () => Promise<void> }) {
  const [reason, setReason] = useState('');
  const started = o.status !== 'new';
  return (
    <FormDialog danger title={`Cancel order #${o.number}?`} submit="Cancel order" dismiss="Keep it" onClose={onClose} disabled={o.paidMinor > 0} onSubmit={async () => {
      if (started) check(reason.trim(), 'Say why, so it can be checked later.');
      await post(`/orders/${o.id}/status`, { status: 'cancelled', reason: reason.trim() || undefined }); await onDone(); toast(`Order #${o.number} cancelled`);
    }}>
      {o.paidMinor > 0 ? <p>The customer has paid {money(o.paidMinor)}. Refund it first, then cancel the order.</p> : <>
        <p>The kitchen will stop seeing it. {started && 'Food already made is recorded as waste. '}This cannot be undone.</p>
        <Field label={started ? 'Reason' : 'Reason (optional)'}><input data-autofocus value={reason} maxLength={200} onChange={e => setReason(e.target.value)} placeholder="e.g. customer left" /></Field>
      </>}
    </FormDialog>
  );
}

interface InHouse { bookingId: string; roomNumber: string; guestName: string; outletName: string }

// `order` is an order already placed, or a function that places it. On the till the order is created
// only when the payment is, so leaving this dialog leaves nothing behind. `onClose` is given the order
// if it was placed and then could not be paid. `keep` saves the payment on this device when the server
// cannot be reached; without `order` that is the only way, and without `keep` there is none.
export const TILL_WAIT_MS = 8000;
export function PayDialog({ title, due, order, keep, onClose, onPaid }: { title: string; due: number; order?: Order | (() => Promise<Order>); keep?: (payment: TakenPayment, change?: number) => void; onClose: (sent?: Order) => void; onPaid?: (o: Order, paid: boolean, change?: number) => void }) {
  const hotel = hasModule('hotel');
  const { data: rooms, error: noRooms } = useLoad(() => (hotel ? api<InHouse[]>('GET', '/hotel/in-house') : Promise.resolve([])), []);
  const [method, setMethod] = useState<'cash' | 'card' | 'room'>('cash');
  const [amount, setAmount] = useState(moneyInput(due));
  const [given, setGiven] = useState('');
  const [bookingId, setBooking] = useState('');
  const [sent, setSent] = useState<Order>();
  const amountMinor = parseMoney(amount);
  const givenMinor = given.trim() ? parseMoney(given) : undefined;
  const change = amountMinor !== undefined && givenMinor !== undefined ? givenMinor - amountMinor : undefined;
  // The next round sums a customer is likely to hand over.
  const unit = minorPerUnit();
  const notes = [...new Set([100, 500, 1000, 5000].map(n => Math.ceil(due / (n * unit)) * n * unit))].filter(n => n > due).slice(0, 3);
  const attempt = useRef(crypto.randomUUID());
  return (
    <FormDialog title={title} submit={{ cash: 'Cash received', card: 'Record card payment', room: 'Charge to room' }[method]} onClose={() => onClose(sent)} onSubmit={async () => {
      const minor = check(amountMinor || undefined, `Enter an amount, for example ${moneyInput(1500 * unit)}.`);
      check(minor <= due, `Only ${money(due)} is owed.`);
      check(method !== 'cash' || given.trim() === '' || givenMinor !== undefined, `Enter the cash given as an amount, for example ${moneyInput(2000 * unit)}.`);
      check(method !== 'cash' || change === undefined || change >= 0, 'The cash given is less than the amount.');
      check(method !== 'room' || bookingId, 'Choose the room to charge.');
      const key = onceKey(`${attempt.current}|${method}|${minor}|${bookingId}`);
      const paidBack = method === 'cash' ? change : undefined;
      const keepHere = method === 'room' || !keep ? undefined : () => { keep({ key, method, amountMinor: minor, at: serverNow() }, paidBack); if (paidBack) toast(`Paid. Give ${money(paidBack)} change`, false, 10000); return 'handled'; };
      if (keepHere && (!order || isCutOff())) return keepHere();
      let o: Order;
      try {
        o = typeof order === 'function' ? await order() : check(order, 'Room bills need the connection.');
        setSent(typeof order === 'function' ? o : undefined);
        await post(`/orders/${o.id}/payments`, { idempotencyKey: key, method, amountMinor: minor, ...(method === 'room' && { bookingId }) }, keep && TILL_WAIT_MS);
      } catch (e) {
        if (keepHere && lostConnection(e)) return keepHere();
        throw e;
      }
      if (paidBack) toast(`Paid. Give ${money(paidBack)} change`, false, 10000);
      else toast({ cash: 'Paid in cash', card: 'Card payment recorded. Confirm it once the money arrives', room: `Added to the bill for room ${rooms?.find(r => r.bookingId === bookingId)?.roomNumber}` }[method]);
      onPaid?.(o, method !== 'card' && minor === due, paidBack);
      return 'handled';
    }}>
      <p className="amount-due"><span>To pay</span><strong>{money(due)}</strong></p>
      <Segmented label="Payment method" value={method} options={[['cash', 'Cash'], ['card', 'Card'], ...(hotel && order ? [['room', 'Room'] as ['room', string]] : [])]} onChange={setMethod} />
      <Field label="Amount to pay now" hint="Lower it to split the bill"><input inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></Field>
      {method === 'cash' && <>
        <Field label="Cash given (optional)"><input data-autofocus inputMode="decimal" value={given} onChange={e => setGiven(e.target.value)} placeholder={moneyInput(due)} /></Field>
        {notes.length > 0 && <div className="chips">{notes.map(n => <button type="button" key={n} onClick={() => setGiven(moneyInput(n))}>{money(n)}</button>)}</div>}
        {change !== undefined && change > 0 && <p className="amount-due change"><span>Change</span><strong>{money(change)}</strong></p>}
      </>}
      {method === 'card' && <p className="muted">Take the card on your own terminal. The order shows as paid once someone confirms the money was received.</p>}
      {method === 'room' && (rooms?.length ? <Field label="Room" hint="The guest pays it with their room when they leave"><select value={bookingId} onChange={e => setBooking(e.target.value)}><option value="">Choose…</option>{rooms.map(r => <option key={r.bookingId} value={r.bookingId}>{r.roomNumber}, {r.guestName}</option>)}</select></Field> : <p className="muted">{noRooms ?? 'No guests are checked in.'}</p>)}
    </FormDialog>
  );
}

function RefundDialog({ order, payment, onClose, onDone }: { order: Order; payment: OrderPayment; onClose: () => void; onDone: () => Promise<void> }) {
  const left = payment.amountMinor - payment.refundedMinor;
  const [amount, setAmount] = useState(moneyInput(left));
  const [reason, setReason] = useState('');
  const [offBill, setOffBill] = useState(true);
  // Without this, an unfinished order would show the refund as money still owed and could not be completed.
  const canTakeOff = isOpen(order) && can('pos.order.discount') && (parseMoney(amount) ?? 0) < order.paidMinor;
  const once = useOnceKey(`${payment.id}|${amount}|${reason}|${payment.refundedMinor}`);
  return (
    <FormDialog danger title={`Refund ${payment.method} payment`} submit="Refund" onClose={onClose} onSubmit={async () => {
      const amountMinor = check(parseMoney(amount) || undefined, 'Enter an amount, for example 500.00.');
      check(amountMinor <= left, `At most ${money(left)} can be refunded.`);
      await post(`/orders/${order.id}/refunds`, { idempotencyKey: once.key(), paymentId: payment.id, amountMinor, reason: check(reason.trim(), 'Say why, so it can be checked later.'), offBill: canTakeOff && offBill });
      once.done();
      await onDone(); toast(`${money(amountMinor)} refunded`);
    }}>
      <Field label="Amount" hint={`Up to ${money(left)}`}><input data-autofocus inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></Field>
      <Field label="Reason"><input value={reason} maxLength={100} onChange={e => setReason(e.target.value)} placeholder="e.g. wrong dish" /></Field>
      {canTakeOff && <label className="check"><input type="checkbox" checked={offBill} onChange={e => setOffBill(e.target.checked)} /> <span>Take it off the bill too, so the customer does not owe it again</span></label>}
      <p className="muted">{payment.method === 'cash' ? 'Give this back from the cash drawer.' : payment.method === 'room' ? 'This comes off the guest\'s room bill.' : 'This records the refund. Send the money back on your card terminal.'}</p>
    </FormDialog>
  );
}

// Hidden on screen; the print stylesheet shows only this.
export function Receipt({ o, outlet }: { o: Order; outlet: string }) {
  const { outlets } = useOutlets(), taxNumber = o.taxes?.length ? outlets.find(x => x.id === o.outletId)?.taxNumber : null;
  return createPortal(
    <article className="receipt">
      <h1>{getSession()?.tenantName}</h1>
      <p>{outlet}<br />Order {o.number ? `#${o.number}` : o.tillRef} · {orderType(o.type)}{o.tableLabel && ` · Table ${o.tableLabel}`}{o.guestName && ` · ${o.guestName}`}<br />{dateTime(o.createdAt)}</p>
      <table><tbody>
        {nest(o.lines).map(l => <tr key={l.id}><td>{l.qty} × {l.name}<Sold line={l} /></td><td>{money(l.totalMinor)}</td></tr>)}
        <PrintedTotals bill={o} />
        {o.payments.filter(p => p.status === 'captured').map(p => <tr key={p.id}><td>{p.method === 'room' ? 'Signed to room' : `Paid, ${p.method}`}</td><td>{money(p.amountMinor)}</td></tr>)}
        {o.payments.some(p => p.refundedMinor > 0) && <tr><td>Refunded</td><td>−{money(o.payments.reduce((s, p) => s + p.refundedMinor, 0))}</td></tr>}
        {owed(o) > 0 && <tr><td>To pay</td><td>{money(owed(o))}</td></tr>}
      </tbody></table>
      {taxNumber && <p>Tax no. {taxNumber}</p>}
      <p>{o.status === 'cancelled' ? 'CANCELLED' : 'Thank you'}</p>
      {o.code && o.status !== 'cancelled' && <><Qr text={guestLink(o.code)} label="" /><p>Scan to follow your order</p></>}
    </article>, document.body);
}
