import { useState } from 'react';
import { BellRing, Smartphone } from 'lucide-react';
import { can, post } from '../lib/api';
import { ago, money, plural } from '../lib/format';
import { ASK_NAMES, loadAsks, loadGuests, useAsks, useGuests, type GuestOrder } from '../lib/guests';
import { useNow, useOutlets } from '../lib/hooks';
import type { Order } from '../lib/types';
import { Asks } from './dish';
import { Badge, Field, FormDialog, Notice, toast, useAct } from './ui';

const from = (g: GuestOrder) => (g.tableLabel ? `Table ${g.tableLabel}` : g.room ? `${g.guestName}, to the room` : `Counter: ${g.guestName}`);

// On every screen but Orders, which shows them in full.
export function GuestNotice() {
  const n = useGuests().length;
  return <div role="status">{n > 0 && <a className="guest-notice" href="#/orders/open"><Smartphone aria-hidden /><span><strong>{plural(n, 'guest order')}</strong> waiting for you to accept</span><span className="go">Open</span></a>}</div>;
}

export function RoomNotice() {
  const n = useAsks().length;
  return <div role="status">{n > 0 && <a className="guest-notice" href="#/rooms/cleaning"><BellRing aria-hidden /><span><strong>{plural(n, 'request')}</strong> from guests in their rooms</span><span className="go">Open</span></a>}</div>;
}

export function RoomAsks({ hotel }: { hotel: string }) {
  const asks = useAsks().filter(a => a.outletId === hotel);
  const now = useNow(30_000);
  const { busy, act } = useAct();
  const may = can('hotel.housekeeping.update') || can('hotel.booking.manage');
  if (!asks.length) return null;
  return (
    <section className="group" aria-label="What guests are asking for">
      <h2>Guests are asking</h2>
      <ul className="pays box asks">{asks.map(a => (
        <li key={a.id}>
          <div><span>Room {a.room}: {a.kind === 'other' ? a.note : ASK_NAMES[a.kind]}</span><small>{a.guestName}, {ago(a.createdAt, now)}{a.kind !== 'other' && a.note ? `. “${a.note}”` : ''}</small></div>
          {may && <button className="small" disabled={busy} onClick={() => act(async () => { try { await post(`/qr/requests/${a.id}/done`); } finally { await loadAsks(true).catch(() => { /* the next poll does it */ }); } }, `Room ${a.room}: done`)}>Done</button>}
        </li>))}</ul>
    </section>
  );
}

export function GuestOrders({ onAccepted }: { onAccepted: () => Promise<void> }) {
  const waiting = useGuests();
  const { outletId, outlets, nameOf } = useOutlets();
  const now = useNow(15_000);
  const { busy, act } = useAct();
  const [declining, setDeclining] = useState<GuestOrder | null>(null);
  if (!waiting.length && !declining) return null;
  const answered = () => loadGuests(true).catch(() => { /* the next poll does it */ });
  return (
    <section className="group" aria-label="Orders from guests">
      <h2>From guests’ phones</h2>
      <div className="tickets">
        {waiting.map(g => (
          <article key={g.id} className="ticket asked">
            <header><h3>{from(g)}</h3><Badge tone={now - g.createdAt > 5 * 60_000 ? 'bad' : 'warn'}>{ago(g.createdAt, now)}</Badge></header>
            {!outletId && outlets.length > 1 && <p className="muted">{nameOf(g.outletId)}</p>}
            <Asks lines={g.lines} />
            {g.note && <Notice tone="info">{g.note}</Notice>}
            <dl className="totals">{g.totalMinor !== g.subtotalMinor && <><dt>Service charge and tax</dt><dd>{money(g.totalMinor - g.subtotalMinor)}</dd></>}<dt className="big">Total</dt><dd className="big">{money(g.totalMinor)}</dd></dl>
            <div className="row-buttons">
              <button disabled={busy} onClick={() => act(async () => {
                try {
                  const o = await post<Order>(`/qr/orders/${g.id}/accept`);
                  toast(`${from(g)} is order #${o.number}, sent to the kitchen`);
                  await onAccepted();
                } finally { await answered(); }
              })}>Accept</button>
              <button className="ghost" disabled={busy} onClick={() => setDeclining(g)}>Decline</button>
            </div>
          </article>
        ))}
      </div>
      {declining && <Decline order={declining} onClose={() => setDeclining(null)} onDone={answered} />}
    </section>
  );
}

const REASONS = ['Something you chose is sold out. Please order again.', 'The kitchen is closed now.', 'Please order with our staff.'];
function Decline({ order, onClose, onDone }: { order: GuestOrder; onClose: () => void; onDone: () => Promise<unknown> }) {
  const [reason, setReason] = useState(REASONS[0]!);
  return (
    <FormDialog danger title={`Decline the order from ${from(order)}?`} submit="Decline" onClose={onClose} onSubmit={async () => { try { await post(`/qr/orders/${order.id}/decline`, { reason: reason.trim() }); } finally { await onDone(); } }}>
      <fieldset className="question"><legend>What the guest reads</legend><div className="answers one">{REASONS.map(r => <label key={r} className="answer"><input type="radio" name="reason" checked={reason === r} onChange={() => setReason(r)} /><span>{r}</span></label>)}</div></fieldset>
      <Field label="Or in your own words"><input value={REASONS.includes(reason) ? '' : reason} maxLength={100} onChange={e => setReason(e.target.value)} /></Field>
    </FormDialog>
  );
}
