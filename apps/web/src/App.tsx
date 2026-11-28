import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, api, can, getSession, money, setSession } from './api';

type Tab = 'pos' | 'kitchen' | 'menu' | 'org';
const errText = (e: unknown) => (e instanceof ApiError ? e.message.replaceAll('_', ' ') : 'Could not reach the server');

function Login({ onDone }: { onDone: () => void }) {
  const [tenant, setTenant] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      setSession(await api('POST', '/auth/login', { tenantId: tenant, email, password }));
      onDone();
    } catch (err) { setError(errText(err)); } finally { setBusy(false); }
  }

  return (
    <form className="card login" onSubmit={submit}>
      <h1 className="brand">DINE<span>FLOW</span> OS</h1>
      <p className="muted">One Platform. Every Restaurant. Complete Control.</p>
      <label htmlFor="t">Restaurant group</label>
      <input id="t" value={tenant} onChange={e => setTenant(e.target.value)} autoComplete="organization" required />
      <label htmlFor="e">Email</label>
      <input id="e" type="email" value={email} onChange={e => setEmail(e.target.value)} autoComplete="username" required />
      <label htmlFor="p">Password</label>
      <input id="p" type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" required />
      <div className="actions"><button disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button></div>
      {error && <div className="err" role="alert">{error}</div>}
    </form>
  );
}

interface MenuItem { id: string; name: string; station: string; priceMinor: number }
interface Order { id: string; number: number; type: string; status: string; totalMinor: number; paidMinor: number; lines: { name: string; qty: number }[] }

function Pos() {
  const [items, setItems] = useState<MenuItem[]>([]);
  const [outlets, setOutlets] = useState<{ id: string; name: string }[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [cart, setCart] = useState<Record<string, number>>({});
  const [outlet, setOutlet] = useState('');
  const [type, setType] = useState('dine_in');
  const [msg, setMsg] = useState('');

  const load = useCallback(async () => {
    try {
      const [i, o, ord] = await Promise.all([api<MenuItem[]>('GET', '/menu/items'), api<{ id: string; name: string }[]>('GET', '/outlets'), api<Order[]>('GET', '/orders')]);
      setItems(i); setOutlets(o); setOrders(ord.reverse());
      setOutlet(cur => cur || o[0]?.id || '');
    } catch (e) { setMsg(errText(e)); }
  }, []);
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, [load]);

  const lines = items.filter(i => cart[i.id]);
  const total = lines.reduce((s, i) => s + i.priceMinor * cart[i.id], 0);
  const add = (id: string, d: number) => setCart(c => { const q = (c[id] ?? 0) + d; const n = { ...c }; if (q > 0) n[id] = q; else delete n[id]; return n; });

  async function place() {
    setMsg('');
    try {
      await api('POST', '/orders', { idempotencyKey: crypto.randomUUID(), outletId: outlet, type, items: lines.map(i => ({ itemId: i.id, qty: cart[i.id] })) });
      setCart({}); await load();
    } catch (e) { setMsg(errText(e)); }
  }

  async function act(fn: () => Promise<unknown>) { setMsg(''); try { await fn(); await load(); } catch (e) { setMsg(errText(e)); } }
  const payRest = (o: Order, method: string) => act(() => api('POST', `/orders/${o.id}/payments`, { idempotencyKey: crypto.randomUUID(), method, amountMinor: o.totalMinor - o.paidMinor }));

  return (
    <div className="two">
      <div>
        <h2>Menu</h2>
        {items.length === 0 && <p className="muted">No menu items yet. Add some in the Menu tab.</p>}
        <div className="grid">
          {items.map(i => <button key={i.id} className="item" onClick={() => add(i.id, 1)}>{i.name}<small>{money(i.priceMinor)} · {i.station}</small></button>)}
        </div>
        <h2 style={{ marginTop: 24 }}>Orders</h2>
        {orders.map(o => (
          <div className="card" key={o.id} style={{ marginBottom: 10 }}>
            <div className="row" style={{ border: 0 }}>
              <strong>#{o.number} · {o.type.replace('_', ' ')}</strong><span className={`badge ${o.status}`}>{o.status}</span>
            </div>
            <div className="muted">{o.lines.map(l => `${l.qty}× ${l.name}`).join(', ')}</div>
            <div className="row" style={{ border: 0 }}><span>Total {money(o.totalMinor)}</span><span className={o.paidMinor >= o.totalMinor ? 'ok' : 'muted'}>Paid {money(o.paidMinor)}</span></div>
            <div className="actions">
              {o.paidMinor < o.totalMinor && o.status !== 'cancelled' && can('pos.payment.create') && <>
                <button onClick={() => payRest(o, 'cash')}>Pay cash</button>
                <button className="ghost" onClick={() => payRest(o, 'card')}>Card (pending)</button>
              </>}
              {o.status === 'ready' && o.paidMinor >= o.totalMinor && <button onClick={() => act(() => api('POST', `/orders/${o.id}/status`, { status: 'completed' }))}>Complete</button>}
              {['new', 'preparing'].includes(o.status) && <button className="ghost" onClick={() => act(() => api('POST', `/orders/${o.id}/status`, { status: 'cancelled' }))}>Cancel</button>}
            </div>
          </div>
        ))}
      </div>
      <div className="card" style={{ alignSelf: 'start' }}>
        <h2>New order</h2>
        <label htmlFor="o">Outlet</label>
        <select id="o" value={outlet} onChange={e => setOutlet(e.target.value)}>{outlets.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
        <label htmlFor="ty">Type</label>
        <select id="ty" value={type} onChange={e => setType(e.target.value)}>
          <option value="dine_in">Dine-in</option><option value="takeaway">Takeaway</option><option value="pickup">Pickup</option><option value="delivery">Delivery</option>
        </select>
        {lines.map(i => (
          <div className="row" key={i.id}>
            <span>{i.name}</span>
            <span><button className="ghost" onClick={() => add(i.id, -1)} aria-label={`Remove one ${i.name}`}>−</button> {cart[i.id]} <button className="ghost" onClick={() => add(i.id, 1)} aria-label={`Add one ${i.name}`}>+</button></span>
          </div>
        ))}
        <div className="row"><strong>Total</strong><strong>{money(total)}</strong></div>
        <div className="actions"><button disabled={!lines.length || !outlet || !can('pos.order.create')} onClick={place}>Place order</button></div>
        {msg && <div className="err" role="alert">{msg}</div>}
      </div>
    </div>
  );
}

interface Ticket { id: string; station: string; status: string; orderId: string; lines: { name: string; qty: number }[] }

function Kitchen() {
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [station, setStation] = useState('');
  const [msg, setMsg] = useState('');
  const load = useCallback(async () => {
    try { setTickets(await api<Ticket[]>('GET', '/kds/tickets' + (station ? `?station=${encodeURIComponent(station)}` : ''))); } catch (e) { setMsg(errText(e)); }
  }, [station]);
  useEffect(() => { load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, [load]);

  const move = async (t: Ticket) => {
    try { await api('POST', `/kds/tickets/${t.id}/status`, { status: t.status === 'new' ? 'preparing' : 'ready' }); await load(); } catch (e) { setMsg(errText(e)); }
  };
  return (
    <div>
      <div className="top"><h2>Kitchen display</h2>
        <select value={station} onChange={e => setStation(e.target.value)} aria-label="Station" style={{ width: 200 }}>
          <option value="">All stations</option><option value="kitchen">Kitchen</option><option value="grill">Grill</option><option value="bar">Bar</option>
        </select>
      </div>
      {tickets.length === 0 && <p className="muted">No active tickets.</p>}
      <div className="grid">
        {tickets.map(t => (
          <div className="card" key={t.id}>
            <div className="row" style={{ border: 0 }}><strong>{t.station}</strong><span className={`badge ${t.status}`}>{t.status}</span></div>
            {t.lines.map((l, i) => <div key={i}>{l.qty}× {l.name}</div>)}
            <div className="actions"><button onClick={() => move(t)}>{t.status === 'new' ? 'Start' : 'Mark ready'}</button></div>
          </div>
        ))}
      </div>
      {msg && <div className="err" role="alert">{msg}</div>}
    </div>
  );
}

function MenuAdmin() {
  const [items, setItems] = useState<MenuItem[]>([]);
  const [name, setName] = useState('');
  const [price, setPrice] = useState('');
  const [station, setStation] = useState('kitchen');
  const [msg, setMsg] = useState('');
  const load = useCallback(() => api<MenuItem[]>('GET', '/menu/items').then(setItems).catch(e => setMsg(errText(e))), []);
  useEffect(() => { load(); }, [load]);

  async function add(e: FormEvent) {
    e.preventDefault(); setMsg('');
    const priceMinor = Math.round(parseFloat(price) * 100);
    if (!Number.isFinite(priceMinor) || priceMinor < 0) return setMsg('enter a valid price');
    try { await api('POST', '/menu/items', { name, priceMinor, station }); setName(''); setPrice(''); await load(); } catch (e) { setMsg(errText(e)); }
  }
  async function reprice(i: MenuItem) {
    const v = prompt(`New price for ${i.name}`, String(i.priceMinor / 100));
    const priceMinor = v === null ? NaN : Math.round(parseFloat(v) * 100);
    if (!Number.isFinite(priceMinor) || priceMinor < 0) return;
    try { await api('POST', `/menu/items/${i.id}/price`, { priceMinor }); await load(); } catch (e) { setMsg(errText(e)); }
  }
  return (
    <div className="two">
      <div>
        <h2>Menu items</h2>
        {items.map(i => <div className="row" key={i.id}><span>{i.name} <span className="muted">· {i.station}</span></span><span>{money(i.priceMinor)} {can('menu.item.price') && <button className="ghost" onClick={() => reprice(i)}>Change price</button>}</span></div>)}
        <p className="muted">Price changes never alter existing orders.</p>
      </div>
      {can('menu.item.create') && <form className="card" onSubmit={add} style={{ alignSelf: 'start' }}>
        <h2>Add item</h2>
        <label htmlFor="n">Name</label><input id="n" value={name} onChange={e => setName(e.target.value)} required />
        <label htmlFor="pr">Price</label><input id="pr" inputMode="decimal" value={price} onChange={e => setPrice(e.target.value)} required />
        <label htmlFor="st">Station</label>
        <select id="st" value={station} onChange={e => setStation(e.target.value)}><option value="kitchen">Kitchen</option><option value="grill">Grill</option><option value="bar">Bar</option></select>
        <div className="actions"><button>Add</button></div>
        {msg && <div className="err" role="alert">{msg}</div>}
      </form>}
    </div>
  );
}

function Org() {
  const [data, setData] = useState<{ companies: any[]; brands: any[]; outlets: any[] }>({ companies: [], brands: [], outlets: [] });
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'companies' | 'brands' | 'outlets'>('outlets');
  const [parent, setParent] = useState('');
  const [msg, setMsg] = useState('');
  const load = useCallback(async () => {
    try {
      const [companies, brands, outlets] = await Promise.all(['companies', 'brands', 'outlets'].map(k => api<any[]>('GET', `/${k}`)));
      setData({ companies, brands, outlets });
    } catch (e) { setMsg(errText(e)); }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function add(e: FormEvent) {
    e.preventDefault(); setMsg('');
    const body: Record<string, string> = { name };
    if (kind === 'brands') body.companyId = parent;
    if (kind === 'outlets' && parent) body.brandId = parent;
    try { await api('POST', `/${kind}`, body); setName(''); await load(); } catch (e) { setMsg(errText(e)); }
  }
  return (
    <div className="two">
      <div>
        {(['companies', 'brands', 'outlets'] as const).map(k => (
          <div key={k} style={{ marginBottom: 18 }}>
            <h2 style={{ textTransform: 'capitalize' }}>{k}</h2>
            {data[k].length === 0 && <p className="muted">None yet.</p>}
            {data[k].map(x => <div className="row" key={x.id}>{x.name}</div>)}
          </div>
        ))}
      </div>
      <form className="card" onSubmit={add} style={{ alignSelf: 'start' }}>
        <h2>Add</h2>
        <label htmlFor="k">Type</label>
        <select id="k" value={kind} onChange={e => { setKind(e.target.value as typeof kind); setParent(''); }}><option value="companies">Company</option><option value="brands">Brand</option><option value="outlets">Outlet</option></select>
        <label htmlFor="on">Name</label><input id="on" value={name} onChange={e => setName(e.target.value)} required />
        {kind !== 'companies' && <>
          <label htmlFor="par">{kind === 'brands' ? 'Company' : 'Brand (optional)'}</label>
          <select id="par" value={parent} onChange={e => setParent(e.target.value)} required={kind === 'brands'}>
            <option value="">—</option>
            {(kind === 'brands' ? data.companies : data.brands).map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </>}
        <div className="actions"><button>Add</button></div>
        {msg && <div className="err" role="alert">{msg}</div>}
      </form>
    </div>
  );
}

export default function App() {
  const [, force] = useState(0);
  const [tab, setTab] = useState<Tab>('pos');
  const session = getSession();
  if (!session) return <div className="shell"><Login onDone={() => force(n => n + 1)} /></div>;
  if (!session.tenantId) return <div className="shell"><div className="card login"><h1>Platform admin</h1><p className="muted">Tenant management UI is not built yet. Use the API.</p><button onClick={() => { setSession(null); force(n => n + 1); }}>Sign out</button></div></div>;

  const tabs: [Tab, string, boolean][] = [['pos', 'POS & Orders', can('pos.order.view')], ['kitchen', 'Kitchen', can('kds.ticket.view')], ['menu', 'Menu', can('menu.item.view')], ['org', 'Organisation', can('org.outlet.view')]];
  return (
    <div className="shell">
      <div className="top">
        <div className="brand">DINE<span>FLOW</span> OS</div>
        <button className="ghost" onClick={() => { setSession(null); force(n => n + 1); }}>Sign out</button>
      </div>
      <nav className="tabs" aria-label="Main">
        {tabs.filter(t => t[2]).map(([id, label]) => <button key={id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>)}
      </nav>
      {tab === 'pos' && <Pos />}{tab === 'kitchen' && <Kitchen />}{tab === 'menu' && <MenuAdmin />}{tab === 'org' && <Org />}
    </div>
  );
}
