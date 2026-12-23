// Orders taken without internet: what the cashier sees until the server has them.
import { useEffect, useState } from 'react';
import { Printer } from 'lucide-react';
import { ApiError, can, useCutOff } from '../lib/api';
import { dateTime, errorText, money, orderType, plural } from '../lib/format';
import { useOutlets } from '../lib/hooks';
import { nest } from '../lib/menu';
import { changeSale, dropSale, maySend, sendSales, useSales, type Sale } from '../lib/offline';
import type { Order } from '../lib/types';
import { PayDialog, Receipt } from '../screens/Orders';
import { Sold } from './dish';
import { Badge, Dialog, FormDialog, Notice, toast } from './ui';

const asOrder = (s: Sale): Order => ({
  ...s.view, id: s.key, number: 0, tillRef: s.ref, guestName: null, status: 'new', createdAt: s.soldAt, history: [],
  payments: s.payment ? [{ id: s.payment.key, method: s.payment.method, amountMinor: s.payment.amountMinor, refundedMinor: 0, status: 'captured', createdAt: s.soldAt }] : [],
  paidMinor: s.payment?.amountMinor ?? 0, pendingMinor: 0,
});

export function PrintSale({ sale }: { sale: Sale }) {
  const { nameOf } = useOutlets();
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!on) return;
    const off = () => setOn(false);
    window.addEventListener('afterprint', off, { once: true });
    window.print();
    return () => window.removeEventListener('afterprint', off);
  }, [on]);
  return <><button type="button" className="ghost" onClick={() => setOn(true)}><Printer aria-hidden /> Print</button>{on && <Receipt o={asOrder(sale)} outlet={nameOf(sale.view.outletId)} />}</>;
}

// Sends what is waiting, now and every few seconds, wherever in the app the person is.
export function useSender() {
  useEffect(() => {
    const tick = () => void sendSales().then(n => { if (n) toast(`${plural(n, 'order')} taken without internet sent`); });
    tick();
    const t = setInterval(tick, 10_000);
    window.addEventListener('online', tick);
    return () => { clearInterval(t); window.removeEventListener('online', tick); };
  }, []);
}

export function ConnectionNotice() {
  const cutOff = useCutOff();
  const sales = useSales();
  const [open, setOpen] = useState(false);
  const stuck = sales.filter(s => s.problem).length, waiting = sales.length - stuck;
  const mine = sales.some(maySend);
  const see = sales.length > 0 && <button className="link" onClick={() => setOpen(true)}>See them</button>;
  return <>
    {cutOff ? <Notice tone="info">{can('pos.order.create')
      ? <>No connection. You can keep selling: orders are saved on this device and sent when it is back. {waiting > 0 && <strong>{plural(waiting, 'order')} waiting. </strong>}{see}</>
      : 'No connection to the server. What you see may be out of date, and nothing new is saved until it is back.'}</Notice>
      : waiting > 0 && <Notice tone="info">{plural(waiting, 'order')} taken without internet {waiting === 1 ? 'is' : 'are'} {mine ? 'being sent.' : 'waiting on this device. Someone who can take orders and payments has to sign in here to send them.'} {see}</Notice>}
    {stuck > 0 && !cutOff && <Notice>{plural(stuck, 'order')} taken without internet could not be saved. {see}</Notice>}
    {open && <Unsent sales={sales} onClose={() => setOpen(false)} />}
  </>;
}

function Unsent({ sales, onClose }: { sales: Sale[]; onClose: () => void }) {
  const [paying, setPaying] = useState<Sale | null>(null);
  const [removing, setRemoving] = useState<Sale | null>(null);
  return (
    <Dialog side title="Orders not sent yet" onClose={onClose}>
      <div className="form-body">
        {sales.length === 0 ? <p>All orders have been sent. You will find them under Orders.</p> : <p className="muted">These are saved on this device only. Do not clear this browser's data until they are sent.</p>}
        {sales.map(s => (
          <section className="box" key={s.key} aria-label={`Order ${s.ref}`}>
            <header className="group-head"><div><h3>{s.ref}</h3><p className="muted">{dateTime(s.soldAt)} · {orderType(s.view.type)}{s.view.tableLabel && `, table ${s.view.tableLabel}`}{s.handedOver && ' · handed over'}</p></div><Badge tone={s.payment ? 'ok' : 'neutral'}>{s.payment ? `${s.payment.method === 'cash' ? 'Cash' : 'Card'} ${money(s.payment.amountMinor)}` : 'Not paid'}</Badge></header>
            <ul className="lines plain">{nest(s.view.lines).map(l => <li key={l.id}><div><span>{l.qty} × {l.name}</span><Sold line={l} /></div><strong>{money(l.totalMinor)}</strong></li>)}</ul>
            <dl className="totals"><dt className="big">Total</dt><dd className="big">{money(s.view.totalMinor)}</dd></dl>
            {s.problem && <Notice>{s.order && `Order #${s.order.number} is saved, but its payment is not: `}{errorText(new ApiError(400, s.problem))}</Notice>}
            <div className="row-buttons">
              {!s.payment && !s.problem && s.view.totalMinor > 0 && can('pos.payment.create') && <button onClick={() => setPaying(s)}>Take payment</button>}
              {!s.handedOver && !s.problem && (s.payment?.amountMinor ?? 0) >= s.view.totalMinor && can('pos.order.status') && <button className="ghost" onClick={() => { if (!changeSale(s.key, { handedOver: true })) toast('This order has just been sent. Finish it under Orders.', true); }}>Handed over</button>}
              <PrintSale sale={s} />
              {s.problem && <button className="ghost" onClick={() => { changeSale(s.key, { problem: undefined }); void sendSales(); }}>Try again</button>}
              {s.problem && can(s.payment ? 'pos.payment.refund' : 'pos.order.create') && <button className="ghost bad" onClick={() => setRemoving(s)}>Remove</button>}
            </div>
          </section>
        ))}
      </div>
      {paying && <PayDialog title={`Payment for order ${paying.ref}`} due={paying.view.totalMinor} onClose={() => setPaying(null)} keep={payment => {
        if (!changeSale(paying.key, { payment })) throw new Error('This order has just been sent. Take the payment under Orders.');
        setPaying(null);
      }} />}
      {removing && <FormDialog danger title={`Remove order ${removing.ref}?`} submit="Remove" onClose={() => setRemoving(null)} onSubmit={async () => dropSale(removing.key)}>
        <p>{removing.payment ? `${money(removing.payment.amountMinor)} was taken for it. ` : ''}{removing.order
          ? `Order #${removing.order.number} stays, but this payment is not in your figures. First open that order under Orders and take the payment there, or cancel it.`
          : 'Once removed, this sale is not in your figures. Do this only after entering it again as a new order.'}</p>
      </FormDialog>}
    </Dialog>
  );
}
