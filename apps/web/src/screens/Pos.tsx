import { DishIcon } from '../ui/dishicon';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ShoppingBasket, Tag, UtensilsCrossed, X } from 'lucide-react';
import { can, getSession, isCutOff, lostConnection, post } from '../lib/api';
import { errorText, money, moneyInput, orderType, parseMoney, plural } from '../lib/format';
import { chooseOutlet, go, useLoad, useOnceKey, useOutlets } from '../lib/hooks';
import { loadTillMenu, putLine, type CartLine } from '../lib/menu';
import { changeSale, keepSale, sentOrder, useSent, type Sale, type TakenPayment } from '../lib/offline';
import type { Order } from '../lib/types';
import { Totals } from '../ui/bill';
import { DishDialog, Stepper } from '../ui/dish';
import { check, Empty, Field, FormDialog, Loading, Notice, Page, SearchBox, Segmented, toast, useAct } from '../ui/ui';
import { PrintSale } from '../ui/unsent';
import { PayDialog, TILL_WAIT_MS } from './Orders';

const TYPES: [string, string][] = ['dine_in', 'takeaway', 'pickup', 'delivery'].map(t => [t, orderType(t)]);

// The order being built lives outside the screen, so it survives a look at another one, and a reply
// that arrives while the cashier is elsewhere still clears it.
export interface Seated { reservationId: string; outletId: string; table: string; name: string }
type Discount = { percent?: number; minor: number; reason: string } | null;
const EMPTY = { cart: [] as CartLine[], type: 'dine_in', table: '', note: '', discount: null as Discount, seated: null as Seated | null };
type Draft = typeof EMPTY;
let draft: Draft = EMPTY;
let draftOwner = '';
const listeners = new Set<() => void>();
function setDraft(patch: Partial<Draft>) { draft = { ...draft, ...patch }; listeners.forEach(l => l()); }
const useDraft = () => useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l); }, () => draft);
// Starts an order for a table or a seated party. An unsent order for the same one is carried on with;
// any other is only thrown away once the person says so. `ask` has to be shown by the caller.
type Target = { outletId: string; table: string; seated?: Seated };
export function useStartOrder() {
  const [next, setNext] = useState<Target | null>(null);
  const me = getSession()?.userId ?? '';
  const unsent = draftOwner === me ? draft.cart.reduce((s, l) => s + l.qty, 0) : 0;
  const begin = (t: Target) => { draftOwner = me; chooseOutlet(t.outletId); setDraft({ ...EMPTY, ...(t.seated ? { seated: t.seated } : { table: t.table }) }); go('pos'); };
  const start = (t: Target) => {
    if (!unsent) begin(t);
    else if (t.seated ? draft.seated?.reservationId === t.seated.reservationId : !draft.seated && draft.type === 'dine_in' && draft.table.trim() === t.table) go('pos');
    else setNext(t);
  };
  const from = draft.seated?.table ?? draft.table;
  const ask = next && (
    <FormDialog danger title="Discard the unsent order?" submit="Discard and start new" dismiss="Keep it" onClose={() => setNext(null)} onSubmit={async () => begin(next)}>
      <p>An order of {plural(unsent, 'item')}{from && ` for table ${from}`} has not been sent to the kitchen. Starting one for table {next.table} deletes it.</p>
    </FormDialog>
  );
  return { start, ask };
}

export function Pos() {
  const me = getSession()?.userId ?? '';
  if (draftOwner !== me) { draftOwner = me; draft = EMPTY; }
  const { cart, type, table, note, discount, seated } = useDraft();
  const { data: menu, error, reload } = useLoad(loadTillMenu, [], 60_000);
  const { outlets, outletId } = useOutlets();
  const outlet = outletId || (outlets.length === 1 ? outlets[0]!.id : '');
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [discounting, setDiscounting] = useState(false);
  const [open, setOpen] = useState(false); // the cart covers the screen on a phone
  const [paying, setPaying] = useState(false);
  const [placed, setPlaced] = useState<{ order?: Order; sale?: Sale; change?: number; paid: boolean } | null>(null);
  const arrived = useSent(placed?.sale?.key);
  const done = placed?.order ?? arrived; // an order taken without internet, once the server has it
  const [problem, setProblem] = useState('');
  const [asking, setAsking] = useState<{ line: Omit<CartLine, 'id'>; id?: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const { busy: handing, act } = useAct();

  const onSale = useMemo(() => (menu?.items ?? []).filter(i => menu!.canSell(i.id)), [menu]);
  const categories = [...new Set(onSale.map(i => i.category))];
  const shown = onSale.filter(i => (!category || i.category === category) && i.name.toLowerCase().includes(search.trim().toLowerCase()));
  const lines = menu ? cart : [];
  const subtotal = lines.reduce((s, l) => s + menu!.each(l) * l.qty, 0);
  const off = !discount ? 0 : discount.percent !== undefined ? Math.round((subtotal * discount.percent) / 100) : Math.min(discount.minor, subtotal);
  const bill = menu?.bill(outlet, seated ? 'dine_in' : type, subtotal, off, off > 0 ? discount!.reason : null), total = bill?.totalMinor ?? 0;
  const pieces = lines.reduce((s, l) => s + l.qty, 0);
  const inCart = (itemId: string) => cart.reduce((s, l) => (l.itemId === itemId ? s + l.qty : s), 0);
  const body = {
    outletId: outlet, type: seated ? 'dine_in' : type, items: lines.map(({ id: _, note: own, ...l }) => ({ ...l, note: own || undefined })),
    tableLabel: !seated && type === 'dine_in' ? table.trim() || undefined : undefined, note: note.trim() || undefined, reservationId: seated?.reservationId,
    ...(off > 0 ? { discountMinor: off, discountReason: discount!.reason } : {}),
  };
  const once = useOnceKey(JSON.stringify(body));

  // The price already quoted has changed, so an item going off sale has to be said out loud.
  useEffect(() => {
    if (!menu) return;
    const gone = cart.filter(l => menu.unanswered(l));
    if (!gone.length) return;
    setDraft({ cart: cart.filter(l => !gone.includes(l)) });
    const names = [...new Set(gone.map(l => menu.item(l.itemId)?.name ?? 'An item'))].join(', ');
    setProblem(`No longer sold the way it was ordered, and removed from this order: ${names}. Add it again if you can, and check the new total with the customer.`);
    toast(`Removed from the order: ${names}`, true);
  }, [menu, cart]);

  const clear = () => { setDraft(EMPTY); setProblem(''); setOpen(false); };
  const setCart = (next: CartLine[]) => {
    setProblem(''); setPlaced(null);
    // An emptied cart is a finished customer: their discount, table and note must not reach the next.
    if (next.length) setDraft({ cart: next }); else setDraft({ ...EMPTY, type: draft.type, seated: draft.seated });
  };
  const tap = (itemId: string) => {
    const line = menu!.line(itemId);
    if (menu!.asks(itemId)) setAsking({ line }); else setCart(putLine(draft.cart, line));
  };
  const place = () => post<Order>('/orders', { ...body, totalMinor: total, idempotencyKey: once.key() }, TILL_WAIT_MS).catch(e => { if (!lostConnection(e)) void reload(); throw e; });
  // The same key as the try that got no answer, in case it did arrive.
  const keep = (payment?: TakenPayment, change?: number) => {
    const sale = keepSale({
      key: once.key(), menuId: menu!.id, body: { ...body, tableLabel: body.tableLabel ?? seated?.table }, payment,
      view: { outletId: outlet, type: body.type, tableLabel: body.tableLabel ?? seated?.table ?? null, note: body.note ?? null, lines: menu!.lines(lines), ...bill! },
    });
    once.done(); clear(); setPaying(false); setPlaced({ sale, change, paid: (payment?.amountMinor ?? 0) >= total });
  };

  async function send() {
    if (busy) return;
    setBusy(true); setProblem('');
    try {
      if (isCutOff()) return keep();
      const order = await place();
      once.done(); clear(); setPlaced({ order, paid: order.totalMinor === 0 });
      toast(`Order #${order.number} sent to the kitchen`);
    } catch (e) {
      if (!lostConnection(e)) { setProblem(errorText(e)); return; }
      try { keep(); } catch (full) { setProblem(errorText(full)); }
    } finally { setBusy(false); }
  }

  if (!menu) return <Page title="New order"><Loading error={error} retry={reload} /></Page>;
  if (!outlets.length && !can('org.outlet.view')) return <Page title="New order"><Empty icon={UtensilsCrossed} title="Your role cannot see outlets">Ask the account owner to add “See outlets” to your role. Orders are taken at an outlet.</Empty></Page>;
  if (outlets.length > 1 && !outlet) return (
    <Page title="Which outlet are you at?" sub="Orders, cash and stock are kept per outlet. This is remembered on this device.">
      <div className="tiles">{outlets.map(o => <button key={o.id} className="tile" onClick={() => chooseOutlet(o.id)}><span>{o.name}</span></button>)}</div>
    </Page>
  );
  if (!outlet) return <Page title="New order"><Empty icon={UtensilsCrossed} title="No outlet yet" action={can('org.outlet.create') && <a className="button" href="#/organisation">Add an outlet</a>}>Orders are taken at an outlet, so add one first.</Empty></Page>;
  if (onSale.length === 0) return <Page title="New order"><Empty icon={UtensilsCrossed} title="Nothing on sale" action={can('menu.item.create') && <a className="button" href="#/menu">Go to the menu</a>}>Add menu items, or put existing ones back on sale.</Empty></Page>;

  return (
    <Page title="New order" sub={seated && <>For {seated.name}, table {seated.table}. <button className="link" onClick={() => setDraft({ seated: null })}>Not for them</button></> || (type === 'dine_in' && table.trim() && !lines.length ? `For table ${table.trim()}` : undefined)}>
      <div className="pos">
        <div>
          {placed && <div className="placed" role="status">
            <div>
              <strong>Order {done ? `#${done.number}` : placed.sale!.ref} {placed.paid ? 'paid' : done ? 'sent, not paid yet' : 'saved, not paid yet'}</strong>{placed.change ? <span className="change">Change {money(placed.change)}</span> : null}
              {!done && <small>Saved on this device. The kitchen screen does not have it yet, so print it or tell the kitchen.</small>}
            </div>
            <div className="row-buttons">
              {placed.paid && can('pos.order.status') && <button disabled={handing} onClick={() => act(async () => {
                // It can have been sent a moment ago, also by another tab.
                const there = done ?? (changeSale(placed.sale!.key, { handedOver: true }) ? undefined : sentOrder(placed.sale!.key));
                if (there) await post(`/orders/${there.id}/status`, { status: 'completed' });
                setPlaced(null);
              }, `Order ${done ? `#${done.number}` : placed.sale!.ref} handed over`)}>Handed over</button>}
              {done ? can('pos.order.view') && <a className="button ghost" href={`#/orders/open/${done.id}`}>View order</a> : <PrintSale sale={placed.sale!} />}
            </div>
          </div>}
          <div className="pos-tools">
            <SearchBox label="Search the menu" value={search} onChange={setSearch} />
            {categories.length > 1 && <div className="chips" role="group" aria-label="Category">{['', ...categories].map(c => <button key={c} aria-pressed={c === category} onClick={() => setCategory(c)}>{c || 'All'}</button>)}</div>}
          </div>
          {shown.length === 0 && <p className="muted">Nothing matches “{search}”.</p>}
          <div className="tiles">
            {shown.map(i => (
              <button key={i.id} className={inCart(i.id) ? 'tile picked' : 'tile'} disabled={busy} onClick={() => tap(i.id)}>
                <DishIcon name={i.name} category={i.category} /><span>{i.name}</span><small>{money(i.priceMinor)}</small>{inCart(i.id) > 0 && <b aria-label={`${inCart(i.id)} in this order`}>{inCart(i.id)}</b>}
              </button>
            ))}
          </div>
        </div>

        <aside className={open ? 'cart open' : 'cart'} aria-label="This order">
          <header><h2>This order</h2>{lines.length > 0 && <button className="link" disabled={busy} onClick={clear}>Clear</button>}<button className="icon only-phone" aria-label="Back to the menu" onClick={() => setOpen(false)}><X aria-hidden /></button></header>
          <div className="cart-scroll">
            {outlets.length > 1 && !seated && <Field label="Outlet"><select value={outlet} onChange={e => chooseOutlet(e.target.value)}>{outlets.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select></Field>}
            {!seated && <Segmented label="Order type" value={type} options={TYPES} onChange={t => setDraft({ type: t })} />}
            {lines.length === 0 ? <p className="cart-empty"><ShoppingBasket aria-hidden />Tap items to add them</p> : (
              <ul className="lines">
                {lines.map(l => {
                  const name = menu.item(l.itemId)!.name;
                  const chosen = (p: { itemId: string; choices: string[] }) => menu.chosen(p).map(c => c.name);
                  return (
                    <li key={l.id}>
                      <div>
                        <span>{name}</span>
                        {l.parts.map(p => <small key={p.partId}>{[menu.item(p.itemId)!.name, ...chosen(p)].join(', ')}</small>)}
                        {chosen(l).length > 0 && <small>{chosen(l).join(', ')}</small>}
                        {l.note && <small className="line-note">{l.note}</small>}
                        <small>{money(menu.each(l))} each</small>
                        <button className="link" disabled={busy} aria-label={menu.asks(l.itemId) || l.note ? `Change ${name}` : `Add a note to ${name}`} onClick={() => setAsking({ line: l, id: l.id })}>{menu.asks(l.itemId) || l.note ? 'Change' : 'Add note'}</button>
                      </div>
                      <Stepper name={name} qty={l.qty} disabled={busy} onChange={qty => setCart(qty ? cart.map(x => (x.id === l.id ? { ...x, qty } : x)) : cart.filter(x => x.id !== l.id))} />
                      <strong>{money(menu.each(l) * l.qty)}</strong>
                    </li>
                  );
                })}
              </ul>
            )}
            {lines.length > 0 && <div className="pair">
              {type === 'dine_in' && !seated && <Field label="Table"><input value={table} maxLength={20} onChange={e => setDraft({ table: e.target.value })} placeholder="e.g. 4" /></Field>}
              <Field label="Order note"><input value={note} maxLength={200} onChange={e => setDraft({ note: e.target.value })} placeholder="e.g. serve together" /></Field>
            </div>}
          </div>
          <footer>
            {lines.length > 0 && <Totals bill={bill!} discount={off > 0 && <>Discount{discount!.percent !== undefined && ` ${discount!.percent}%`} ({discount!.reason}) <button className="link" onClick={() => setDraft({ discount: null })}>Remove</button></>} />}
            {problem && <Notice>{problem}</Notice>}
            {lines.length > 0 && !off && can('pos.order.discount') && <button className="link" onClick={() => setDiscounting(true)}><Tag aria-hidden /> Add a discount</button>}
            {can('pos.payment.create') && <button className="big" disabled={!lines.length || busy} onClick={() => (total > 0 ? setPaying(true) : void send())}>{total > 0 || !lines.length ? 'Take payment' : 'Place free order'}</button>}
            <button className="ghost" disabled={!lines.length || busy} onClick={() => void send()}>Send to kitchen, pay later</button>
          </footer>
        </aside>
      </div>
      {pieces > 0 && !open && <button className="cart-bar only-phone" onClick={() => setOpen(true)}><span>{plural(pieces, 'item')}</span><span>View order · {money(total)}</span></button>}
      {asking && <DishDialog card={menu} start={asking.line} editing={asking.id !== undefined} onClose={() => setAsking(null)} onDone={line => setCart(putLine(draft.cart, line, asking.id))} />}
      {discounting && <DiscountDialog subtotalMinor={subtotal} onClose={() => setDiscounting(false)} onApply={async d => setDraft({ discount: d })} />}
      {paying && <PayDialog title="Take payment" due={total} order={place} keep={keep} onClose={sent => {
        setPaying(false);
        if (sent) { once.done(); clear(); setPlaced({ order: sent, paid: false }); toast(`Order #${sent.number} was sent to the kitchen, but is not paid`, true); }
      }} onPaid={(order, paid, change) => { once.done(); clear(); setPaying(false); setPlaced({ order, change, paid }); }} />}
    </Page>
  );
}

export function DiscountDialog({ subtotalMinor, onClose, onApply }: { subtotalMinor: number; onClose: () => void; onApply: (d: { percent?: number; minor: number; reason: string }) => Promise<void> }) {
  const [by, setBy] = useState<'percent' | 'amount'>('percent');
  const [value, setValue] = useState('10');
  const [reason, setReason] = useState('');
  const pct = /^\d{1,3}(\.\d{1,2})?$/.test(value.trim()) && Number(value) <= 100 ? Number(value) : undefined;
  const minor = by === 'percent' ? pct === undefined ? undefined : Math.round((subtotalMinor * pct) / 100) : parseMoney(value);
  return (
    <FormDialog title="Discount" submit="Apply discount" onClose={onClose} onSubmit={async () => {
      const m = check(minor, by === 'percent' ? 'Enter a percentage from 0 to 100.' : 'Enter an amount, for example 250.00.');
      check(m > 0, 'The discount must be more than zero.');
      check(m <= subtotalMinor, 'The discount is larger than the order.');
      await onApply({ percent: by === 'percent' ? pct : undefined, minor: m, reason: check(reason.trim(), 'Say why, so it can be checked later.') });
    }}>
      <Segmented label="Discount by" value={by} options={[['percent', 'Percent'], ['amount', 'Amount']]} onChange={b => { setBy(b); setValue(b === 'percent' ? '10' : moneyInput(minor ?? 0)); }} />
      <Field label={by === 'percent' ? 'Percent off' : 'Amount off'} hint={minor !== undefined && `Takes ${money(minor)} off ${money(subtotalMinor)}`}><input data-autofocus inputMode="decimal" value={value} onChange={e => setValue(e.target.value)} /></Field>
      <Field label="Reason"><input value={reason} maxLength={100} onChange={e => setReason(e.target.value)} placeholder="e.g. regular customer" /></Field>
    </FormDialog>
  );
}
