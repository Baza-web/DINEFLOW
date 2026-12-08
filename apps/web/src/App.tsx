import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, api, can, getSession, hasModule, money, setSession } from './api';

type Tab = 'pos' | 'kitchen' | 'menu' | 'inventory' | 'org' | 'franchise';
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
      <div className="actions"><button disabled={busy} style={{ width: '100%' }}>{busy ? 'Signing in…' : 'Sign in'}</button></div>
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
      <div className="toolbar">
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
        <div className="table-wrap">
          <table className="data">
            <thead><tr><th>Name</th><th>Station</th><th className="num">Price</th><th></th></tr></thead>
            <tbody>
              {items.map(i => (
                <tr key={i.id}>
                  <td>{i.name}</td>
                  <td className="cell-muted">{i.station}</td>
                  <td className="num">{money(i.priceMinor)}</td>
                  <td>{can('menu.item.price') && <button className="ghost" onClick={() => reprice(i)}>Change price</button>}</td>
                </tr>
              ))}
              {items.length === 0 && <tr><td colSpan={4} className="cell-muted">No menu items yet.</td></tr>}
            </tbody>
          </table>
        </div>
        <p className="muted" style={{ marginTop: 12 }}>Price changes never alter existing orders.</p>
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

interface Ingredient { id: string; name: string; unit: string; reorderLevel: number }
interface StockRow { outletId: string; ingredientId: string; name: string; unit: string; qty: number; valueMinor: number; low: boolean; negative: boolean }
interface FoodCost { orders: number; revenueMinor: number; costMinor: number; grossProfitMinor: number; foodCostBp: number | null; itemsWithoutRecipe: string[] }

function Inventory() {
  const [ings, setIngs] = useState<Ingredient[]>([]);
  const [stock, setStock] = useState<StockRow[]>([]);
  const [outlets, setOutlets] = useState<{ id: string; name: string }[]>([]);
  const [menu, setMenu] = useState<MenuItem[]>([]);
  const [report, setReport] = useState<FoodCost | null>(null);
  const [msg, setMsg] = useState('');
  const [name, setName] = useState(''); const [unit, setUnit] = useState('g'); const [reorder, setReorder] = useState('');
  const [rIng, setRIng] = useState(''); const [rQty, setRQty] = useState(''); const [rCost, setRCost] = useState(''); const [rOutlet, setROutlet] = useState('');
  const [recItem, setRecItem] = useState(''); const [recIng, setRecIng] = useState(''); const [recQty, setRecQty] = useState('');
  const [recLines, setRecLines] = useState<{ ingredientId: string; qty: number }[]>([]);

  const load = useCallback(async () => {
    try {
      const [i, s, o, m] = await Promise.all([api<Ingredient[]>('GET', '/ingredients'), api<StockRow[]>('GET', '/stock'), api<{ id: string; name: string }[]>('GET', '/outlets'), api<MenuItem[]>('GET', '/menu/items')]);
      setIngs(i); setStock(s); setOutlets(o); setMenu(m); setROutlet(c => c || o[0]?.id || '');
      if (can('report.food_cost.view')) setReport(await api<FoodCost>('GET', '/reports/food-cost'));
    } catch (e) { setMsg(errText(e)); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const run = async (fn: () => Promise<unknown>) => { setMsg(''); try { await fn(); await load(); } catch (e) { setMsg(errText(e)); } };
  const wholeNumber = (v: string) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };
  const nameOf = (id: string) => ings.find(i => i.id === id)?.name ?? id;

  return (
    <div>
      {msg && <div className="err" role="alert">{msg}</div>}
      {report && <div className="card" style={{ marginBottom: 14 }}>
        <h2>Food cost</h2>
        <div className="row"><span>Revenue (kitchen-started orders)</span><span>{money(report.revenueMinor)}</span></div>
        <div className="row"><span>Ingredient cost</span><span>{money(report.costMinor)}</span></div>
        <div className="row"><span>Gross profit</span><span>{money(report.grossProfitMinor)}</span></div>
        <div className="row"><span>Food cost %</span><strong>{report.foodCostBp === null ? '—' : (report.foodCostBp / 100).toFixed(2) + '%'}</strong></div>
        {report.itemsWithoutRecipe.length > 0 && <p className="err">No recipe for: {report.itemsWithoutRecipe.join(', ')}</p>}
      </div>}
      <div className="two">
        <div>
          <h2>Stock</h2>
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Ingredient</th><th className="num">Qty</th><th className="num">Value</th><th></th></tr></thead>
              <tbody>
                {stock.map(r => (
                  <tr key={r.outletId + r.ingredientId}>
                    <td>{r.name}</td>
                    <td className="num">{r.qty} {r.unit}</td>
                    <td className="num">{money(r.valueMinor)}</td>
                    <td>{r.negative && <span className="badge cancelled">negative</span>}{!r.negative && r.low && <span className="badge new">low</span>}</td>
                  </tr>
                ))}
                {stock.length === 0 && <tr><td colSpan={4} className="cell-muted">No stock received yet.</td></tr>}
              </tbody>
            </table>
          </div>
          <h2 style={{ marginTop: 24 }}>Ingredients</h2>
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Name</th><th>Unit</th><th className="num">Reorder at</th></tr></thead>
              <tbody>
                {ings.map(i => <tr key={i.id}><td>{i.name}</td><td className="cell-muted">{i.unit}</td><td className="num">{i.reorderLevel}</td></tr>)}
                {ings.length === 0 && <tr><td colSpan={3} className="cell-muted">No ingredients yet.</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
        <div>
          {can('inv.ingredient.create') && <form className="card" style={{ marginBottom: 14 }} onSubmit={e => { e.preventDefault(); run(async () => { await api('POST', '/ingredients', { name, unit, reorderLevel: reorder ? Number(reorder) : 0 }); setName(''); setReorder(''); }); }}>
            <h3>New ingredient</h3>
            <label htmlFor="in">Name</label><input id="in" value={name} onChange={e => setName(e.target.value)} required />
            <label htmlFor="iu">Unit</label><select id="iu" value={unit} onChange={e => setUnit(e.target.value)}><option value="g">grams</option><option value="ml">millilitres</option><option value="each">each</option></select>
            <label htmlFor="ir">Reorder level</label><input id="ir" inputMode="numeric" value={reorder} onChange={e => setReorder(e.target.value)} />
            <div className="actions"><button>Add</button></div>
          </form>}
          {can('inv.stock.receive') && <form className="card" style={{ marginBottom: 14 }} onSubmit={e => { e.preventDefault(); const qty = wholeNumber(rQty); const cost = Math.round(parseFloat(rCost) * 100);
            if (!qty || !Number.isFinite(cost) || cost < 0) return setMsg('enter a whole quantity and a valid cost');
            run(async () => { await api('POST', '/stock/receipts', { idempotencyKey: crypto.randomUUID(), outletId: rOutlet, ingredientId: rIng, qty, totalCostMinor: cost }); setRQty(''); setRCost(''); }); }}>
            <h3>Receive stock</h3>
            <label htmlFor="ro">Outlet</label><select id="ro" value={rOutlet} onChange={e => setROutlet(e.target.value)}>{outlets.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
            <label htmlFor="ri">Ingredient</label><select id="ri" value={rIng} onChange={e => setRIng(e.target.value)} required><option value="">—</option>{ings.map(i => <option key={i.id} value={i.id}>{i.name} ({i.unit})</option>)}</select>
            <label htmlFor="rq">Quantity (base units)</label><input id="rq" inputMode="numeric" value={rQty} onChange={e => setRQty(e.target.value)} required />
            <label htmlFor="rc">Total cost</label><input id="rc" inputMode="decimal" value={rCost} onChange={e => setRCost(e.target.value)} required />
            <div className="actions"><button>Receive</button></div>
          </form>}
          {can('inv.recipe.set') && <form className="card" onSubmit={e => { e.preventDefault(); run(async () => { await api('POST', `/menu/items/${recItem}/recipe`, { lines: recLines }); setRecLines([]); }); }}>
            <h3>Recipe</h3>
            <label htmlFor="rm">Menu item</label><select id="rm" value={recItem} onChange={e => setRecItem(e.target.value)} required><option value="">—</option>{menu.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select>
            <label htmlFor="rg">Ingredient</label><select id="rg" value={recIng} onChange={e => setRecIng(e.target.value)}><option value="">—</option>{ings.map(i => <option key={i.id} value={i.id}>{i.name} ({i.unit})</option>)}</select>
            <label htmlFor="rn">Quantity per portion</label><input id="rn" inputMode="numeric" value={recQty} onChange={e => setRecQty(e.target.value)} />
            <div className="actions"><button type="button" className="ghost" onClick={() => { const q = wholeNumber(recQty); if (recIng && q) { setRecLines(l => [...l.filter(x => x.ingredientId !== recIng), { ingredientId: recIng, qty: q }]); setRecQty(''); } }}>Add line</button></div>
            {recLines.map(l => <div className="row" key={l.ingredientId}><span>{nameOf(l.ingredientId)}</span><span>{l.qty}</span></div>)}
            <div className="actions"><button disabled={!recItem || recLines.length === 0}>Save recipe (new version)</button></div>
          </form>}
        </div>
      </div>
    </div>
  );
}

interface Tier { tierOrder: number; salesFromMinor: number; salesToMinor: number | null; rateBp: number }
interface Agreement {
  id: string; franchisorTenantId: string; franchiseeTenantId: string; status: 'active' | 'terminated';
  royaltyModel: 'flat' | 'tiered'; flatRateBp: number | null; minimumGuaranteedMinor: number | null;
  tiers: Tier[]; role: 'franchisor' | 'franchisee';
}
interface Statement {
  id: string; agreementId: string; periodStart: string; periodEnd: string; grossSalesMinor: number;
  computedRoyaltyMinor: number; royaltyDueMinor: number; status: 'computed' | 'invoiced' | 'paid'; role: 'franchisor' | 'franchisee';
}
const bp = (n: number) => (n / 100).toFixed(2) + '%';
// Agreements only ever carry the counterpart's tenant id, not its name - the API has no
// cross-tenant name lookup today (a known, documented gap, not something this screen invents a
// new endpoint for). Shortened so the table stays readable rather than overflowing with a UUID.
const shortId = (id: string) => id.slice(0, 8);
const STATEMENT_BADGE: Record<Statement['status'], string> = { computed: 'preparing', invoiced: 'new', paid: 'completed' };

type RoleFilter = 'all' | 'franchisor' | 'franchisee';
type StatusFilter = 'all' | 'active' | 'terminated';

function Franchise() {
  const [agreements, setAgreements] = useState<Agreement[]>([]);
  const [statements, setStatements] = useState<Statement[]>([]);
  const [periods, setPeriods] = useState<Record<string, { start: string; end: string }>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [roleFilter, setRoleFilter] = useState<RoleFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');
  const [msg, setMsg] = useState('');

  const load = useCallback(async () => {
    try {
      const [a, s] = await Promise.all([api<Agreement[]>('GET', '/franchise/agreements'), api<Statement[]>('GET', '/franchise/royalty-statements')]);
      setAgreements(a); setStatements(s);
    } catch (e) { setMsg(errText(e)); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const setPeriod = (id: string, field: 'start' | 'end', v: string) => setPeriods(p => ({ ...p, [id]: { ...p[id], [field]: v } }));
  async function compute(a: Agreement) {
    const p = periods[a.id];
    if (!p?.start || !p?.end) return setMsg('enter a period start and end');
    setMsg('');
    try { await api('POST', `/franchise/agreements/${a.id}/royalty-statements`, { periodStart: p.start, periodEnd: p.end }); await load(); }
    catch (e) { setMsg(errText(e)); }
  }
  const modelLabel = (a: Agreement) => a.royaltyModel === 'flat' ? `Flat ${bp(a.flatRateBp!)}` : `Tiered (${a.tiers.length} brackets)`;
  const counterpart = (a: Agreement) => a.role === 'franchisor' ? a.franchiseeTenantId : a.franchisorTenantId;

  // Simple client-side filtering - the dataset per tenant is small (a franchisor's own
  // franchisees, or a franchisee's single agreement), so no server-side filtering endpoint is
  // justified yet; this keeps the screen usable as it grows without that extra round trip.
  const visibleAgreements = agreements.filter(a =>
    (roleFilter === 'all' || a.role === roleFilter) &&
    (statusFilter === 'all' || a.status === statusFilter) &&
    (!search || counterpart(a).toLowerCase().includes(search.toLowerCase())));
  const visibleStatements = statements.filter(s => roleFilter === 'all' || s.role === roleFilter);

  const royaltyTotalDue = statements.reduce((sum, s) => sum + s.royaltyDueMinor, 0);
  const toggle = (id: string) => setExpanded(e => ({ ...e, [id]: !e[id] }));

  return (
    <div>
      {msg && <div className="err" role="alert">{msg}</div>}

      <div className="kpi-grid">
        <div className="kpi"><div className="kpi-label">Agreements</div><div className="kpi-value">{agreements.length}</div></div>
        <div className="kpi"><div className="kpi-label">Active</div><div className="kpi-value">{agreements.filter(a => a.status === 'active').length}</div></div>
        <div className="kpi"><div className="kpi-label">Statements</div><div className="kpi-value">{statements.length}</div></div>
        <div className="kpi"><div className="kpi-label">Royalty total (all statements)</div><div className="kpi-value">{money(royaltyTotalDue)}</div></div>
      </div>

      <div className="section-title">
        <h2>Agreements</h2>
        <div className="toolbar" style={{ marginBottom: 0 }}>
          <input aria-label="Search by counterpart" placeholder="Search counterpart…" value={search} onChange={e => setSearch(e.target.value)} style={{ width: 160 }} />
          <select aria-label="Filter by role" value={roleFilter} onChange={e => setRoleFilter(e.target.value as RoleFilter)}>
            <option value="all">All roles</option><option value="franchisor">Franchisor</option><option value="franchisee">Franchisee</option>
          </select>
          <select aria-label="Filter by status" value={statusFilter} onChange={e => setStatusFilter(e.target.value as StatusFilter)}>
            <option value="all">All statuses</option><option value="active">Active</option><option value="terminated">Terminated</option>
          </select>
        </div>
      </div>
      <div className="table-wrap">
        <table className="data">
          <thead><tr><th>Counterpart</th><th>Your role</th><th>Model</th><th className="num">Minimum</th><th>Status</th><th>Compute royalty</th></tr></thead>
          <tbody>
            {visibleAgreements.map(a => ([
                <tr key={a.id}>
                  <td className="cell-muted">
                    {a.royaltyModel === 'tiered' ? (
                      <button type="button" className="ghost" style={{ padding: '2px 8px' }} aria-expanded={!!expanded[a.id]} onClick={() => toggle(a.id)}>
                        {expanded[a.id] ? '▾' : '▸'} {shortId(counterpart(a))}
                      </button>
                    ) : shortId(counterpart(a))}
                  </td>
                  <td><span className={`badge ${a.role === 'franchisor' ? 'new' : 'ready'}`}>{a.role}</span></td>
                  <td>{modelLabel(a)}</td>
                  <td className="num">{a.minimumGuaranteedMinor != null ? money(a.minimumGuaranteedMinor) : '—'}</td>
                  <td><span className={`badge ${a.status === 'active' ? 'ready' : 'cancelled'}`}>{a.status}</span></td>
                  <td>
                    {a.role === 'franchisor' && a.status === 'active' && can('franchise.royalty.compute') && (
                      <div className="row" style={{ border: 0, gap: 6, flexWrap: 'wrap', justifyContent: 'flex-start' }}>
                        <input type="date" aria-label="Period start" value={periods[a.id]?.start ?? ''} onChange={e => setPeriod(a.id, 'start', e.target.value)} style={{ flex: '1 1 130px', minWidth: 130 }} />
                        <input type="date" aria-label="Period end" value={periods[a.id]?.end ?? ''} onChange={e => setPeriod(a.id, 'end', e.target.value)} style={{ flex: '1 1 130px', minWidth: 130 }} />
                        <button className="ghost" onClick={() => compute(a)}>Compute</button>
                      </div>
                    )}
                  </td>
                </tr>,
                expanded[a.id] && a.royaltyModel === 'tiered' && (
                  <tr key={`${a.id}-tiers`}>
                    <td colSpan={6} style={{ background: 'var(--surface-2)' }}>
                      <div className="muted" style={{ fontSize: 12.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: 6 }}>Rate brackets</div>
                      {a.tiers.map(t => (
                        <div className="row" key={t.tierOrder} style={{ border: 0, padding: '4px 0' }}>
                          <span>{money(t.salesFromMinor)} – {t.salesToMinor != null ? money(t.salesToMinor) : 'and above'}</span>
                          <strong>{bp(t.rateBp)}</strong>
                        </div>
                      ))}
                    </td>
                  </tr>
                ),
            ]))}
            {visibleAgreements.length === 0 && agreements.length > 0 && <tr><td colSpan={6} className="cell-muted">No agreements match these filters.</td></tr>}
            {agreements.length === 0 && <tr><td colSpan={6} className="cell-muted">No franchise agreements yet. Ask your platform administrator to set one up.</td></tr>}
          </tbody>
        </table>
      </div>

      <h2 style={{ marginTop: 24 }}>Royalty statements</h2>
      <div className="table-wrap">
        <table className="data">
          <thead><tr><th>Period</th><th>Your role</th><th className="num">Gross sales</th><th className="num">Computed</th><th className="num">Due</th><th>Status</th></tr></thead>
          <tbody>
            {visibleStatements.map(s => (
              <tr key={s.id}>
                <td>{s.periodStart} → {s.periodEnd}</td>
                <td><span className={`badge ${s.role === 'franchisor' ? 'new' : 'ready'}`}>{s.role}</span></td>
                <td className="num">{money(s.grossSalesMinor)}</td>
                <td className="num">{money(s.computedRoyaltyMinor)}</td>
                <td className="num">{money(s.royaltyDueMinor)}</td>
                <td><span className={`badge ${STATEMENT_BADGE[s.status]}`}>{s.status}</span></td>
              </tr>
            ))}
            {visibleStatements.length === 0 && statements.length > 0 && <tr><td colSpan={6} className="cell-muted">No statements match these filters.</td></tr>}
            {statements.length === 0 && <tr><td colSpan={6} className="cell-muted">No royalty statements computed yet.</td></tr>}
          </tbody>
        </table>
      </div>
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
  if (!session) return <div className="login-screen"><Login onDone={() => force(n => n + 1)} /></div>;
  if (!session.tenantId) return (
    <div className="login-screen">
      <div className="card login">
        <h1>Platform admin</h1>
        <p className="muted">Tenant management UI is not built yet. Use the API.</p>
        <div className="actions"><button className="ghost" style={{ width: '100%' }} onClick={() => { setSession(null); force(n => n + 1); }}>Sign out</button></div>
      </div>
    </div>
  );

  // A tab needs BOTH the role permission AND the tenant's plan to include that module -
  // permission alone isn't enough (a role can hold a permission for a module the tenant's
  // plan doesn't include, e.g. a Street-tier owner's default role), and showing a tab the
  // backend will then 402 on is a worse experience than not showing it at all.
  const tabs: [Tab, string, boolean][] = [
    ['pos', 'POS & Orders', can('pos.order.view') && hasModule('pos')],
    ['kitchen', 'Kitchen', can('kds.ticket.view') && hasModule('pos')],
    ['menu', 'Menu', can('menu.item.view') && hasModule('pos')],
    ['inventory', 'Inventory', can('inv.stock.view') && hasModule('inventory')],
    ['org', 'Organisation', can('org.outlet.view') && hasModule('organisation')],
    ['franchise', 'Franchise', can('franchise.agreement.view') && hasModule('franchise')],
  ];
  // If the active tab isn't visible (e.g. a plan/role change removed it), fall back to the
  // first tab that is, rather than rendering a blank page.
  const visibleTabs = tabs.filter(t => t[2]);
  const activeTab = visibleTabs.some(t => t[0] === tab) ? tab : visibleTabs[0]?.[0];
  const activeLabel = visibleTabs.find(t => t[0] === activeTab)?.[1] ?? '';

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-brand">
          <div className="brand">DINE<span>FLOW</span> OS</div>
          <div className="brand-tag">Restaurant operations</div>
        </div>
        <nav aria-label="Main">
          {visibleTabs.map(([id, label]) => (
            <button key={id} className={`nav-item${activeTab === id ? ' on' : ''}`} onClick={() => setTab(id)}>{label}</button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <button className="ghost" onClick={() => { setSession(null); force(n => n + 1); }}>Sign out</button>
        </div>
      </aside>

      {/* Mobile: a slim top bar (brand + sign out) replaces the sidebar's header/footer... */}
      <div className="mobile-topbar">
        <div className="brand">DINE<span>FLOW</span> OS</div>
        <button className="ghost" onClick={() => { setSession(null); force(n => n + 1); }}>Sign out</button>
      </div>

      <main className="main">
        <div className="page-head"><h1>{activeLabel}</h1></div>
        {visibleTabs.length === 0 && <p className="muted">No modules available on your current plan. Contact your administrator.</p>}
        {activeTab === 'pos' && <Pos />}{activeTab === 'kitchen' && <Kitchen />}{activeTab === 'menu' && <MenuAdmin />}{activeTab === 'inventory' && <Inventory />}{activeTab === 'org' && <Org />}{activeTab === 'franchise' && <Franchise />}
      </main>

      {/* ...and its nav moves to a fixed bottom tab bar - built for tapping on a phone. */}
      <nav className="bottom-nav" aria-label="Main">
        {visibleTabs.map(([id, label]) => (
          <button key={id} className={activeTab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>
        ))}
      </nav>
    </div>
  );
}
