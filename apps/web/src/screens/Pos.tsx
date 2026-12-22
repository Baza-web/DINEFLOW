import { useEffect, useMemo, useRef, useState } from 'react';
import { Minus, Plus, ShoppingBasket, Tag, UtensilsCrossed, X } from 'lucide-react';
import { api, can, getSession, post } from '../lib/api';
import { errorText, money, moneyInput, orderType, parseMoney, plural } from '../lib/format';
import { chooseOutlet, go, useLoad, useOnceKey, useOutlets } from '../lib/hooks';
import type { MenuItem, Order } from '../lib/types';
import { check, Empty, Field, FormDialog, Loading, Notice, Page, SearchBox, Segmented, toast } from '../ui/ui';
import { PayDialog } from './Orders';

const TYPES: [string, string][] = ['dine_in', 'takeaway', 'pickup', 'delivery'].map(t => [t, orderType(t)]);

// An order being built survives a look at another screen.
type Discount = { minor: number; reason: string } | null;
let draft = { owner: '', cart: {} as Record<string, number>, type: 'dine_in', table: '', note: '', discount: null as Discount };

export function Pos() {
  const me = getSession()?.userId ?? '';
  if (draft.owner !== me) draft = { owner: me, cart: {}, type: 'dine_in', table: '', note: '', discount: null };
  const { data: menu, error, reload } = useLoad(() => api<MenuItem[]>('GET', '/menu/items'), [], 60_000);
  const { outlets, outletId } = useOutlets();
  const outlet = outletId || outlets[0]?.id || '';
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [cart, setCart] = useState(draft.cart);
  const [type, setType] = useState(draft.type);
  const [table, setTable] = useState(draft.table);
  const [note, setNote] = useState(draft.note);
  const [discount, setDiscount] = useState(draft.discount);
  useEffect(() => { draft = { owner: me, cart, type, table, note, discount }; }, [me, cart, type, table, note, discount]);
  const paid = useRef(false);
  const [discounting, setDiscounting] = useState(false);
  const [open, setOpen] = useState(false); // the cart covers the screen on a phone
  const [paying, setPaying] = useState<Order | null>(null);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);

  const onSale = useMemo(() => (menu ?? []).filter(i => i.available), [menu]);
  const categories = [...new Set(onSale.map(i => i.category))];
  const shown = onSale.filter(i => (!category || i.category === category) && i.name.toLowerCase().includes(search.trim().toLowerCase()));
  // Items taken off sale while the cart was open drop out of it.
  const lines = onSale.filter(i => cart[i.id]);
  const subtotal = lines.reduce((s, i) => s + i.priceMinor * cart[i.id]!, 0);
  const off = Math.min(discount?.minor ?? 0, subtotal);
  const pieces = lines.reduce((s, i) => s + cart[i.id]!, 0);
  const body = {
    outletId: outlet, type, items: lines.map(i => ({ itemId: i.id, qty: cart[i.id] })),
    tableLabel: type === 'dine_in' ? table.trim() || undefined : undefined, note: note.trim() || undefined,
    ...(off > 0 ? { discountMinor: off, discountReason: discount!.reason } : {}),
  };
  const once = useOnceKey(JSON.stringify(body));

  const add = (id: string, by: number) => { setProblem(''); setCart(c => { const q = (c[id] ?? 0) + by; const { [id]: _, ...rest } = c; return q > 0 ? { ...rest, [id]: q } : rest; }); };
  const clear = () => { setCart({}); setTable(''); setNote(''); setDiscount(null); setProblem(''); setOpen(false); };

  async function place(thenPay: boolean) {
    if (busy) return;
    setBusy(true); setProblem('');
    try {
      const order = await post<Order>('/orders', { ...body, idempotencyKey: once.key() });
      once.done(); clear();
      if (thenPay && order.totalMinor > 0) { paid.current = false; setPaying(order); } else toast(`Order #${order.number} sent to the kitchen`);
    } catch (e) { setProblem(errorText(e)); void reload(); } finally { setBusy(false); }
  }

  if (!menu) return <Page title="New order"><Loading error={error} retry={reload} /></Page>;
  if (!outlet) return <Page title="New order"><Empty icon={UtensilsCrossed} title="No outlet yet" action={can('org.outlet.create') && <a className="button" href="#/organisation">Add an outlet</a>}>Orders are taken at an outlet, so add one first.</Empty></Page>;
  if (onSale.length === 0) return <Page title="New order"><Empty icon={UtensilsCrossed} title="Nothing on sale" action={can('menu.item.create') && <a className="button" href="#/menu">Go to the menu</a>}>Add menu items, or put existing ones back on sale.</Empty></Page>;

  return (
    <Page title="New order">
      <div className="pos">
        <div>
          <div className="pos-tools">
            <SearchBox label="Search the menu" value={search} onChange={setSearch} />
            {categories.length > 1 && <div className="chips" role="group" aria-label="Category">{['', ...categories].map(c => <button key={c} aria-pressed={c === category} onClick={() => setCategory(c)}>{c || 'All'}</button>)}</div>}
          </div>
          {shown.length === 0 && <p className="muted">Nothing matches “{search}”.</p>}
          <div className="tiles">
            {shown.map(i => (
              <button key={i.id} className={cart[i.id] ? 'tile picked' : 'tile'} onClick={() => add(i.id, 1)}>
                <span>{i.name}</span><small>{money(i.priceMinor)}</small>{cart[i.id] && <b aria-label={`${cart[i.id]} in this order`}>{cart[i.id]}</b>}
              </button>
            ))}
          </div>
        </div>

        <aside className={open ? 'cart open' : 'cart'} aria-label="This order">
          <header><h2>This order</h2>{lines.length > 0 && <button className="link" onClick={clear}>Clear</button>}<button className="icon only-phone" aria-label="Back to the menu" onClick={() => setOpen(false)}><X aria-hidden /></button></header>
          <div className="cart-scroll">
            {outlets.length > 1 && <Field label="Outlet"><select value={outlet} onChange={e => chooseOutlet(e.target.value)}>{outlets.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select></Field>}
            <Segmented label="Order type" value={type} options={TYPES} onChange={setType} />
            {lines.length === 0 ? <p className="cart-empty"><ShoppingBasket aria-hidden />Tap items to add them</p> : (
              <ul className="lines">
                {lines.map(i => (
                  <li key={i.id}>
                    <div><span>{i.name}</span><small>{money(i.priceMinor)} each</small></div>
                    <div className="stepper"><button aria-label={`One less ${i.name}`} onClick={() => add(i.id, -1)}><Minus aria-hidden /></button><output>{cart[i.id]}</output><button aria-label={`One more ${i.name}`} onClick={() => add(i.id, 1)}><Plus aria-hidden /></button></div>
                    <strong>{money(i.priceMinor * cart[i.id]!)}</strong>
                  </li>
                ))}
              </ul>
            )}
            {lines.length > 0 && <div className="pair">
              {type === 'dine_in' && <Field label="Table"><input value={table} maxLength={20} onChange={e => setTable(e.target.value)} placeholder="e.g. 4" /></Field>}
              <Field label="Kitchen note"><input value={note} maxLength={200} onChange={e => setNote(e.target.value)} placeholder="e.g. no onions" /></Field>
            </div>}
          </div>
          <footer>
            {lines.length > 0 && <dl className="totals">
              {off > 0 && <><dt>Subtotal</dt><dd>{money(subtotal)}</dd><dt>Discount ({discount!.reason}) <button className="link" onClick={() => setDiscount(null)}>Remove</button></dt><dd>−{money(off)}</dd></>}
              <dt className="big">Total</dt><dd className="big">{money(subtotal - off)}</dd>
            </dl>}
            {problem && <Notice>{problem}</Notice>}
            {lines.length > 0 && !off && can('pos.order.discount') && <button className="link" onClick={() => setDiscounting(true)}><Tag aria-hidden /> Add a discount</button>}
            {can('pos.payment.create') && <button className="big" disabled={!lines.length || busy} onClick={() => place(true)}>{subtotal - off > 0 || !lines.length ? 'Take payment' : 'Place free order'}</button>}
            <button className="ghost" disabled={!lines.length || busy} onClick={() => place(false)}>Send to kitchen, pay later</button>
          </footer>
        </aside>
      </div>
      {pieces > 0 && !open && <button className="cart-bar only-phone" onClick={() => setOpen(true)}><span>{plural(pieces, 'item')}</span><span>View order · {money(subtotal - off)}</span></button>}
      {discounting && <DiscountDialog subtotalMinor={subtotal} onClose={() => setDiscounting(false)} onApply={async d => setDiscount(d)} />}
      {paying && <PayDialog order={paying} onClose={() => { if (!paid.current) toast(`Order #${paying.number} sent to the kitchen`); setPaying(null); }} onPaid={o => { paid.current = true; setPaying(null); go(`orders/open/${o.id}`); }} />}
    </Page>
  );
}

export function DiscountDialog({ subtotalMinor, onClose, onApply }: { subtotalMinor: number; onClose: () => void; onApply: (d: { minor: number; reason: string }) => Promise<void> }) {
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
      await onApply({ minor: m, reason: check(reason.trim(), 'Say why, so it can be checked later.') });
    }}>
      <Segmented label="Discount by" value={by} options={[['percent', 'Percent'], ['amount', 'Amount']]} onChange={b => { setBy(b); setValue(b === 'percent' ? '10' : moneyInput(minor ?? 0)); }} />
      <Field label={by === 'percent' ? 'Percent off' : 'Amount off'} hint={minor !== undefined && `Takes ${money(minor)} off ${money(subtotalMinor)}`}><input autoFocus inputMode="decimal" value={value} onChange={e => setValue(e.target.value)} /></Field>
      <Field label="Reason"><input value={reason} maxLength={100} onChange={e => setReason(e.target.value)} placeholder="e.g. regular customer" /></Field>
    </FormDialog>
  );
}
