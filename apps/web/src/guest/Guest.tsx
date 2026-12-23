// What a guest sees after scanning a code: the menu, their order, and how far along it is.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Check, ShoppingBasket, UtensilsCrossed } from 'lucide-react';
import { api, ApiError, post, useCutOff } from '../lib/api';
import { chargesOn, type Rates } from '../lib/charges';
import { errorText, money, plural, setCurrency } from '../lib/format';
import { useLoad } from '../lib/hooks';
import { MenuCard, putLine, type CartLine } from '../lib/menu';
import type { MenuItem, OptionGroup } from '../lib/types';
import { Totals, type Bill } from '../ui/bill';
import { Asks, DishDialog, Stepper, type AskedLine } from '../ui/dish';
import { Empty, Field, Loading, Notice, SearchBox, toast, useAct } from '../ui/ui';

interface Place { business: string; outlet: string; table: string | null; currency: string; mode: 'menu' | 'order'; items: MenuItem[]; groups: OptionGroup[]; rates: Rates }
interface Asked {
  id: string; status: 'waiting' | 'accepted' | 'declined' | 'cancelled' | 'expired'; reason: string | null; atTable: boolean; subtotalMinor: number; totalMinor: number; lines: AskedLine[]; createdAt: number;
  order: { number: number; status: 'new' | 'preparing' | 'ready' | 'completed' | 'cancelled'; paid: boolean } & Bill | null;
}
type Draft = Omit<CartLine, 'id'>;

// Kept on the phone for one visit, so locking it or closing the page loses nothing. `sending` is an
// order on its way: it is sent again, word for word, until the server answers, so it cannot double.
const VISIT_MS = 6 * 3_600_000, GIVE_UP_MS = 10 * 60_000;
interface Visit { at: number; currency: string; cart: CartLine[]; names: Record<string, string>; note: string; name: string; orders: string[]; sending: { at: number; body: object } | null }
const FRESH: Visit = { at: 0, currency: '', cart: [], names: {}, note: '', name: '', orders: [], sending: null };
const keyOf = (code: string) => `dineflow.guest.${code}`;
function lastVisit(code: string): Visit {
  try {
    const v = JSON.parse(localStorage.getItem(keyOf(code)) ?? 'null') as Visit | null;
    if (v && Date.now() - v.at < VISIT_MS) return { ...FRESH, ...v, cart: v.cart.reduce<CartLine[]>((c, { id: _, ...l }) => putLine(c, l), []) };
  } catch { /* start afresh */ }
  return FRESH;
}

export function Guest({ code }: { code: string }) {
  const [visit, setVisit] = useState(() => lastVisit(code));
  const change = useCallback((v: Partial<Visit>) => setVisit(old => ({ ...old, ...v, at: Date.now() })), []);
  useEffect(() => { try { if (visit.at) localStorage.setItem(keyOf(code), JSON.stringify(visit)); } catch { /* kept while the page is open */ } }, [code, visit]);
  const { data: place, error, reload } = useLoad(async () => {
    const p = await api<Place>('GET', `/guest/${encodeURIComponent(code || '-')}`).catch(e => { if (e instanceof ApiError && e.status === 404) return null; throw e; });
    if (p) setCurrency(p.currency);
    return p;
  }, [code], 60_000);
  useEffect(() => { if (place) document.title = place.business; }, [place?.business]);
  if (place === null) {
    if (visit.currency) setCurrency(visit.currency);
    return <main className="guest"><Yours visit={visit} onChange={change} /><Empty icon={UtensilsCrossed} title="This code is not in use">Ask the staff for the menu.</Empty></main>;
  }
  if (!place) return <main className="guest"><Loading error={error} retry={reload} /></main>;
  return <Menu {...{ code, place, reload, visit }} onChange={change} />;
}

const Yours = ({ visit, onChange }: { visit: Visit; onChange: (v: Partial<Visit>) => void }) =>
  <>{visit.orders.map(id => <Progress key={id} id={id} onGone={() => onChange({ orders: visit.orders.filter(x => x !== id) })} />)}</>;

function Menu({ code, place, reload, visit, onChange }: { code: string; place: Place; reload: () => Promise<void>; visit: Visit; onChange: (v: Partial<Visit>) => void }) {
  const card = useMemo(() => new MenuCard(place.items, place.groups), [place]);
  const [view, setView] = useState<'menu' | 'cart' | 'orders'>(visit.sending ? 'cart' : visit.orders.length ? 'orders' : 'menu');
  const [asking, setAsking] = useState<{ line: Draft; id?: number } | null>(null);
  const [problem, setProblem] = useState('');
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const cutOff = useCutOff();
  const { cart, sending } = visit;
  const main = useRef<HTMLElement>(null), seen = useRef(view);
  const setCart = (next: CartLine[]) => { setProblem(''); onChange({ cart: next, currency: place.currency, names: Object.fromEntries(next.map(l => [l.itemId, card.item(l.itemId)?.name ?? 'An item'])) }); };
  useEffect(() => {
    if (seen.current === view) return;
    seen.current = view;
    window.scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [view]);

  const ordering = place.mode === 'order';
  // The menu can change while someone is choosing. What is no longer offered goes, but not silently.
  useEffect(() => {
    if (asking && !card.canSell(asking.line.itemId)) { setAsking(null); toast('That has just sold out.', true); }
    if (!ordering || sending) return;
    const gone = cart.filter(l => card.unanswered(l));
    if (!gone.length) return;
    onChange({ cart: cart.filter(l => !gone.includes(l)) });
    const names = [...new Set(gone.map(l => visit.names[l.itemId] ?? 'An item'))].join(', ');
    setProblem(`No longer on the menu the way you chose it, so we took it off your order: ${names}. Check your order and the new total.`);
  }, [card, cart, ordering, sending]);

  useEffect(() => {
    if (!sending) return;
    let stop = false, timer: ReturnType<typeof setTimeout>;
    const attempt = async () => {
      try {
        const { id } = await post<Asked>(`/guest/${code}/orders`, sending.body);
        if (stop) return;
        onChange({ cart: [], note: '', sending: null, orders: [id, ...visit.orders.filter(x => x !== id)] });
        setProblem('');
        setView('orders');
      } catch (e) {
        if (stop) return;
        const unsure = !(e instanceof ApiError) || e.status >= 500 || e.status === 429;
        if (unsure && Date.now() - sending.at < GIVE_UP_MS) { timer = setTimeout(attempt, 4000); return; }
        onChange({ sending: null });
        setProblem(unsure ? 'We could not send your order. Ask our staff whether they have it before you send it again.' : errorText(e));
        if (!unsure) await reload();
      }
    };
    void attempt();
    return () => { stop = true; clearTimeout(timer); };
  }, [sending]);

  const onSale = card.items.filter(i => card.canSell(i.id));
  const pieces = cart.reduce((s, l) => s + l.qty, 0), subtotal = cart.reduce((s, l) => s + l.qty * card.each(l), 0);
  const bill: Bill = { subtotalMinor: subtotal, discountMinor: 0, discountReason: null, serviceBp: place.rates.serviceBp, taxIncluded: place.rates.taxIncluded, ...chargesOn(subtotal, place.rates) }, total = bill.totalMinor;
  const q = search.trim().toLowerCase();
  const categories = [...new Set(onSale.map(i => i.category))];
  const shown = onSale.filter(i => (q ? `${i.name} ${i.category}`.toLowerCase().includes(q) : !category || i.category === category));
  const tap = (id: string) => (card.asks(id) ? setAsking({ line: card.line(id) }) : setCart(putLine(cart, card.line(id))));
  const send = () => {
    if (!place.table && !visit.name.trim()) { setProblem('Enter your name, so we can call you when it is ready.'); return; }
    setProblem('');
    onChange({ sending: { at: Date.now(), body: {
      idempotencyKey: crypto.randomUUID(), totalMinor: total, note: visit.note.trim() || undefined, guestName: place.table ? undefined : visit.name.trim(),
      items: cart.map(l => ({ itemId: l.itemId, qty: l.qty, choices: l.choices, note: l.note || undefined, parts: l.parts.map(({ partId, itemId, choices }) => ({ partId, itemId, choices })) })),
    } } });
  };

  return (
    <main className="guest" ref={main} tabIndex={-1} aria-label={view === 'cart' ? 'Your order' : view === 'orders' ? 'Orders you sent' : 'Menu'}>
      <header className="guest-head">
        <div><h1>{place.business}</h1><p className="muted">{[place.outlet !== place.business && place.outlet, place.table && `Table ${place.table}`].filter(Boolean).join(' · ')}</p></div>
        {view !== 'orders' && !sending && visit.orders.length > 0 && <button className="ghost" onClick={() => setView('orders')}>Your {visit.orders.length === 1 ? 'order' : 'orders'}</button>}
      </header>
      {cutOff && !sending && <Notice tone="info">No connection. Check your internet. This page carries on by itself when it is back.</Notice>}
      {problem && view !== 'cart' && <Notice>{problem}</Notice>}
      {view === 'orders' ? <>
        <Yours visit={visit} onChange={onChange} />
        <button className={ordering ? 'big' : 'ghost big'} onClick={() => setView('menu')}>{ordering ? 'Order something else' : 'See the menu'}</button>
      </> : view === 'cart' ? (
        <Cart {...{ place, card, visit, bill, problem, setCart, onChange }} onEdit={l => setAsking({ line: l, id: l.id })} onBack={() => setView('menu')} onSend={send} />
      ) : <>
        {!ordering && <p className="muted lead">Ask our staff when you are ready to order.</p>}
        {onSale.length === 0 ? <Empty icon={UtensilsCrossed} title="Nothing on sale right now">Ask the staff what they can make for you.</Empty> : (
          <div className="guest-tools">
            {onSale.length > 12 && <SearchBox label="Search the menu" value={search} onChange={setSearch} />}
            {categories.length > 1 && !q && <div className="chips" role="group" aria-label="Category">{['', ...categories].map(c => <button key={c} aria-pressed={c === category} onClick={() => setCategory(c)}>{c || 'All'}</button>)}</div>}
          </div>
        )}
        {q && shown.length === 0 && <p className="muted">Nothing matches “{search}”.</p>}
        {categories.filter(c => shown.some(i => i.category === c)).map(c => (
          <section key={c} className="group">
            <h2>{c}</h2>
            <ul className="dishes">{shown.filter(i => i.category === c).map(i => {
              const n = ordering ? cart.filter(l => l.itemId === i.id).reduce((s, l) => s + l.qty, 0) : 0;
              const about = <><span><strong>{i.name}</strong>{i.parts.length > 0 && <small>{i.parts.map(p => p.name).join(' + ')}</small>}</span><span className="price">{money(i.priceMinor)}</span></>;
              return <li key={i.id}>{ordering ? <button className={n ? 'picked' : ''} onClick={() => tap(i.id)}>{about}{n > 0 && <b aria-label={`${n} in your order`}>{n}</b>}</button> : <div>{about}</div>}</li>;
            })}</ul>
          </section>
        ))}
        {ordering && pieces > 0 && <button className="cart-bar" onClick={() => setView('cart')}><span>{plural(pieces, 'item')}</span><span>See your order · {money(total)}</span></button>}
      </>}
      {asking && card.canSell(asking.line.itemId) && <DishDialog card={card} start={asking.line} editing={asking.id !== undefined} onClose={() => setAsking(null)} onDone={line => setCart(putLine(cart, line, asking.id))} />}
    </main>
  );
}

function Cart({ place, card, visit, bill, problem, setCart, onChange, onEdit, onBack, onSend }: {
  place: Place; card: MenuCard; visit: Visit; bill: Bill; problem: string; setCart: (cart: CartLine[]) => void;
  onChange: (v: Partial<Visit>) => void; onEdit: (l: CartLine) => void; onBack: () => void; onSend: () => void;
}) {
  const { cart, sending } = visit, busy = !!sending, cutOff = useCutOff();
  const said = problem && <Notice>{problem}</Notice>;
  const back = <button type="button" className="ghost" disabled={busy} onClick={onBack}><ArrowLeft aria-hidden /> Menu</button>;
  if (!cart.length || place.mode !== 'order') return <div className="guest-cart"><div>{back}</div>{said}{place.mode !== 'order' ? <Empty icon={ShoppingBasket} title="Orders from phones are switched off">Please order with our staff.</Empty> : <Empty icon={ShoppingBasket} title="Your order is empty">Choose something from the menu.</Empty>}</div>;
  return (
    <form className="guest-cart" onSubmit={e => { e.preventDefault(); if (!busy) onSend(); }}>
      <div className="group-head">{back}<h2>Your order</h2></div>
      <ul className="lines box">
        {cart.map(l => {
          const name = card.item(l.itemId)?.name ?? visit.names[l.itemId] ?? 'An item', chosen = (p: { itemId: string; choices: string[] }) => card.chosen(p).map(c => c.name);
          return (
            <li key={l.id}>
              <div>
                <span>{name}</span>
                {l.parts.map(p => <small key={p.partId}>{[card.item(p.itemId)?.name, ...chosen(p)].filter(Boolean).join(', ')}</small>)}
                {chosen(l).length > 0 && <small>{chosen(l).join(', ')}</small>}
                {l.note && <small className="line-note">{l.note}</small>}
                <small>{money(card.each(l) * l.qty)}</small>
                <button type="button" className="link" disabled={busy} aria-label={`Change ${name}`} onClick={() => onEdit(l)}>{(card.canSell(l.itemId) && card.asks(l.itemId)) || l.note ? 'Change' : 'Add note'}</button>
              </div>
              <Stepper name={name} qty={l.qty} disabled={busy} onChange={qty => setCart(qty ? cart.map(x => (x.id === l.id ? { ...x, qty } : x)) : cart.filter(x => x.id !== l.id))} />
            </li>
          );
        })}
      </ul>
      {!place.table && <Field label="Your name" hint="We call it when your order is ready."><input value={visit.name} maxLength={40} disabled={busy} autoComplete="given-name" onChange={e => onChange({ name: e.target.value })} /></Field>}
      <Field label="Note (optional)"><input value={visit.note} maxLength={200} disabled={busy} onChange={e => onChange({ note: e.target.value })} placeholder="e.g. serve together" /></Field>
      <Totals bill={bill} />
      {said}
      {busy && cutOff && <Notice tone="info">No connection. We keep trying to send your order, and it will only be sent once.</Notice>}
      <button className="big" disabled={busy}>{busy ? 'Sending…' : 'Send order'}</button>
      <p className="muted center">You pay our staff as usual.</p>
    </form>
  );
}

const STEPS = ['new', 'preparing', 'ready', 'completed'] as const;
function Progress({ id, onGone }: { id: string; onGone: () => void }) {
  const [over, setOver] = useState(false);
  const { data: o, error, reload } = useLoad(async () => {
    const r = await api<Asked>('GET', `/guest/orders/${id}`);
    setOver(r.status !== 'waiting' && (!r.order || r.order.status === 'cancelled' || (r.order.status === 'completed' && r.order.paid)));
    return r;
  }, [id], over ? undefined : 5000);
  const { busy, act } = useAct();
  if (!o) return <Loading error={error} retry={reload} />;
  const s = o.order?.status, { atTable } = o;
  const [title, text] = o.status === 'waiting' ? ['Sent', 'Waiting for our staff to accept it. Keep this page open.']
    : o.status === 'declined' ? ['We could not take this order', o.reason ?? 'Please ask our staff.']
      : o.status === 'expired' ? ['Nobody has answered yet', 'This order was not taken. Please ask our staff.']
        : o.status === 'cancelled' ? ['You took this order back', 'Nothing was ordered.']
          : s === 'cancelled' ? ['Order cancelled', 'Please ask our staff.']
            : s === 'new' ? ['Accepted', 'The kitchen has it.']
              : s === 'preparing' ? ['Being prepared', 'It will not be long.']
                : s === 'ready' ? ['Ready', atTable ? 'We are bringing it to you.' : 'Come and collect it.'] : ['Done', 'Enjoy!'];
  const bad = !['waiting', 'accepted'].includes(o.status) || s === 'cancelled';
  const step = s && s !== 'cancelled' ? STEPS.indexOf(s) : -1;
  return (
    <section className="box progress" aria-label={o.order ? `Order ${o.order.number}` : 'Your order'}>
      <div role="status"><h2>{title}{o.order && ` · #${o.order.number}`}</h2><p className={bad ? 'bad' : 'muted'}>{text}</p></div>
      {!bad && <ol className="steps">{['Accepted', 'Being prepared', 'Ready', 'Done'].map((t, i) => <li key={t} className={i <= step ? 'done' : ''} aria-current={i === step ? 'step' : undefined}><i>{i <= step && <Check aria-hidden />}</i>{t}</li>)}</ol>}
      <Asks lines={o.lines} />
      {o.order ? <Totals bill={o.order} /> : <dl className="totals">{o.totalMinor !== o.subtotalMinor && <><dt>Service charge and tax</dt><dd>{money(o.totalMinor - o.subtotalMinor)}</dd></>}<dt className="big">Total</dt><dd className="big">{money(o.totalMinor)}</dd></dl>}
      {!bad && o.order && <p className="muted">{o.order.paid ? 'Paid. Thank you!' : atTable ? 'Not paid yet. Pay our staff when you are ready.' : 'Not paid yet. Pay at the counter.'}</p>}
      {o.status === 'waiting' && <button className="ghost" disabled={busy} onClick={() => act(async () => { try { await post(`/guest/orders/${id}/cancel`); } finally { await reload(); } })}>Take it back</button>}
      {over && <button className="link" onClick={onGone}>Remove from this list</button>}
    </section>
  );
}
