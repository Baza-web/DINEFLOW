import { Fragment, useState } from 'react';
import { ArrowRightLeft, ClipboardList, History, PackageOpen, PackagePlus, Plus, Printer, Trash } from 'lucide-react';
import { api, can, hasModule, post } from '../lib/api';
import { count, dateTime, money, parseMoney, parseWhole, percent, plural, words } from '../lib/format';
import { goBackTo, useLoad, useOnceKey, useOutlets, useRoute } from '../lib/hooks';
import type { FoodCost, Ingredient, Movement, Stock } from '../lib/types';
import { PrintSheet, Qr, staffLink } from '../ui/qr';
import { Badge, check, Dialog, Empty, Field, FormDialog, Loading, Notice, Page, SearchBox, Stat, Table, Tabs, toast, UndoDialog } from '../ui/ui';

type Kind = 'receive' | 'waste' | 'count' | 'transfer';
const UNITS: [string, string][] = [['g', 'grams'], ['ml', 'millilitres'], ['each', 'pieces']];
const amount = (qty: number, unit: string) => (unit === 'each' ? count(qty) : `${count(qty)} ${unit}`);

export function Inventory({ parts }: { parts: string[] }) {
  const tabs: [string, string][] = [['stock', 'Stock'], ['ingredients', 'Ingredients'], ['movements', 'Movements'], ...(can('report.food_cost.view') ? [['food-cost', 'Food cost'] as [string, string]] : [])];
  const tab = tabs.find(t => t[0] === parts[0])?.[0] ?? 'stock';
  const [adding, setAdding] = useState(false);
  const [version, setVersion] = useState(0);
  return (
    <Page title="Inventory" actions={tab === 'ingredients' && can('inv.ingredient.create') && <button onClick={() => setAdding(true)}><Plus aria-hidden /> Add ingredient</button>}>
      <Tabs base="inventory" current={tab} items={tabs} />
      {tab === 'stock' && <StockTab scanned={parts[1]} />}
      {tab === 'ingredients' && <Ingredients key={version} onAdd={() => setAdding(true)} />}
      {tab === 'movements' && <Movements />}
      {tab === 'food-cost' && <FoodCostTab />}
      {adding && <IngredientDialog onClose={() => setAdding(false)} onDone={() => setVersion(v => v + 1)} />}
    </Page>
  );
}

function StockTab({ scanned }: { scanned?: string }) {
  const { query } = useRoute();
  const { outletId, outlets, nameOf } = useOutlets();
  const [search, setSearch] = useState('');
  const [lowOnly, setLowOnly] = useState(query.has('low'));
  const [doing, setDoing] = useState<{ kind: Kind; row?: Stock; ingredientId?: string } | null>(null);
  const { data, error, reload } = useLoad(async () => {
    const [stock, ingredients] = await Promise.all([api<Stock[]>('GET', '/stock'), api<Ingredient[]>('GET', '/ingredients')]);
    return { stock, ingredients };
  }, []);
  if (!data) return <Loading error={error} retry={reload} />;
  const here = data.stock.filter(s => !outletId || s.outletId === outletId);
  const rows = here.filter(s => (!lowOnly || s.low) && s.name.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => Number(b.negative) - Number(a.negative) || Number(b.low) - Number(a.low));
  const item = scanned ? data.ingredients.find(i => i.id === scanned) : undefined;
  const actions: [Kind, string, typeof Plus, string][] = [['receive', 'Receive', PackagePlus, 'inv.stock.receive'], ['count', 'Count', ClipboardList, 'inv.stock.count'], ['waste', 'Waste', Trash, 'inv.stock.adjust'], ...(outlets.length > 1 ? [['transfer', 'Transfer', ArrowRightLeft, 'inv.stock.transfer'] as [Kind, string, typeof Plus, string]] : [])];
  return (
    <>
      <div className="stats">
        <Stat label="Stock value" value={money(here.reduce((s, r) => s + r.valueMinor, 0))} />
        <Stat label="Running low" value={count(here.filter(r => r.low).length)} />
        <Stat label="Below zero" value={count(here.filter(r => r.negative).length)} note="Sold before it was received" />
      </div>
      <div className="toolbar">
        <SearchBox label="Search stock" value={search} onChange={setSearch} />
        <label className="check"><input type="checkbox" checked={lowOnly} onChange={e => setLowOnly(e.target.checked)} /> Low only</label>
        <span className="spacer" />
        {data.ingredients.length > 0 && actions.filter(a => can(a[3])).map(([kind, label, Icon], i) => <button key={kind} className={i ? 'ghost' : undefined} onClick={() => setDoing({ kind })}><Icon aria-hidden /> {label}</button>)}
      </div>
      {data.ingredients.length === 0 ? <Empty icon={PackageOpen} title="No ingredients yet" action={<a className="button" href="#/inventory/ingredients">Add ingredients</a>}>List what you buy, then receive stock against it.</Empty>
        : rows.length === 0 ? <Empty icon={PackageOpen} title={here.length ? 'Nothing matches' : 'No stock received yet'}>{!here.length && 'Receive a delivery to start tracking quantity and cost.'}</Empty> : (
          <Table caption="Stock" rows={rows} rowKey={s => s.outletId + s.ingredientId} cols={[
            { head: 'Ingredient', cell: s => s.name },
            ...(!outletId && outlets.length > 1 ? [{ head: 'Outlet', cell: (s: Stock) => nameOf(s.outletId) }] : []),
            { head: 'Level', cell: s => (s.negative ? <Badge tone="bad">Below zero</Badge> : s.low ? <Badge tone="warn">Low</Badge> : <Badge tone="ok">Good</Badge>) },
            { head: 'On hand', num: true, cell: s => amount(s.qty, s.unit) }, { head: 'Value', num: true, cell: s => money(s.valueMinor) },
            { head: '', cell: s => can('inv.stock.count') && <button className="ghost small" onClick={() => setDoing({ kind: 'count', row: s })}>Count</button> },
          ]} />
        )}
      {item && !doing && (
        <Dialog title={item.name} onClose={() => goBackTo('inventory/stock')}>
          <div className="form-body">
            <dl className="totals">{data.stock.filter(s => s.ingredientId === item.id && (!outletId || s.outletId === outletId)).map(s => <Fragment key={s.outletId}><dt>{outlets.length > 1 ? nameOf(s.outletId) : 'On hand'}</dt><dd>{amount(s.qty, s.unit)}</dd></Fragment>)}</dl>
            {!data.stock.some(s => s.ingredientId === item.id) && <p className="muted">None received yet.</p>}
          </div>
          <footer className="stack">{actions.filter(a => can(a[3]) && a[0] !== 'transfer').map(([kind, label, Icon], i) => <button key={kind} className={i ? 'ghost' : 'big'} onClick={() => { setDoing({ kind, ingredientId: item.id, row: kind === 'count' ? data.stock.find(s => s.ingredientId === item.id && (!outletId || s.outletId === outletId)) : undefined }); goBackTo('inventory/stock'); }}><Icon aria-hidden /> {label === 'Waste' ? 'Record waste' : label}</button>)}</footer>
        </Dialog>
      )}
      {doing && <StockDialog {...doing} ingredients={data.ingredients} stock={data.stock} onClose={() => setDoing(null)} onDone={reload} />}
    </>
  );
}

function StockDialog({ kind, row, ingredientId: scanned, ingredients, stock, onClose, onDone }: { kind: Kind; row?: Stock; ingredientId?: string; ingredients: Ingredient[]; stock: Stock[]; onClose: () => void; onDone: () => Promise<void> }) {
  const { outlets, outletId } = useOutlets();
  const [outlet, setOutlet] = useState(row?.outletId ?? (outletId || outlets[0]?.id || ''));
  const [to, setTo] = useState('');
  const [ingredientId, setIngredient] = useState(row?.ingredientId ?? scanned ?? '');
  const [qty, setQty] = useState('');
  const [cost, setCost] = useState('');
  const [paidFrom, setPaidFrom] = useState('bank');
  const [reason, setReason] = useState('waste');
  const once = useOnceKey(JSON.stringify([outlet, to, ingredientId, qty, cost, paidFrom, reason]));
  const ing = ingredients.find(i => i.id === ingredientId);
  const held = stock.find(s => s.outletId === outlet && s.ingredientId === ingredientId);
  const words_ = {
    receive: ['Receive stock', 'Receive', 'Quantity received'], waste: ['Record waste', 'Record', 'Quantity lost'],
    count: ['Count stock', 'Save count', 'Quantity counted'], transfer: ['Transfer stock', 'Transfer', 'Quantity to move'],
  }[kind];
  return (
    <FormDialog title={words_[0]!} submit={words_[1]!} onClose={onClose} onSubmit={async () => {
      check(ing, 'Choose an ingredient.');
      const n = check(parseWhole(qty), 'Enter the quantity as a whole number.');
      check(kind === 'count' || n > 0, 'The quantity must be more than zero.');
      const base = { idempotencyKey: once.key(), outletId: outlet, ingredientId };
      if (kind === 'receive') await post('/stock/receipts', { ...base, qty: n, totalCostMinor: check(parseMoney(cost), 'Enter what you paid in total, for example 4500.00.'), ...(paidFrom === 'bank' ? { paidFrom } : paidFrom ? { paidFrom: 'cash', fromDrawer: paidFrom === 'drawer' } : {}) });
      if (kind === 'waste') await post('/stock/adjustments', { ...base, qtyDelta: -n, reason });
      if (kind === 'count') await post('/stock/counts', { ...base, countedQty: n });
      if (kind === 'transfer') await post('/stock/transfers', { idempotencyKey: base.idempotencyKey, ingredientId, qty: n, fromOutletId: outlet, toOutletId: check(to, 'Choose where it is going.') });
      once.done(); await onDone(); toast('Stock updated');
    }}>
      {outlets.length > 1 && <Field label={kind === 'transfer' ? 'From' : 'Outlet'}><select value={outlet} onChange={e => setOutlet(e.target.value)}>{outlets.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select></Field>}
      {kind === 'transfer' && <Field label="To"><select value={to} onChange={e => setTo(e.target.value)}><option value="">Choose…</option>{outlets.filter(o => o.id !== outlet).map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select></Field>}
      <Field label="Ingredient" hint={ing && `${amount(held?.qty ?? 0, ing.unit)} on hand now`}><select value={ingredientId} onChange={e => setIngredient(e.target.value)}><option value="">Choose…</option>{ingredients.map(i => <option key={i.id} value={i.id}>{i.name}</option>)}</select></Field>
      <Field label={`${words_[2]}${ing ? ` (${UNITS.find(u => u[0] === ing.unit)?.[1] ?? ing.unit})` : ''}`}><input inputMode="numeric" value={qty} onChange={e => setQty(e.target.value)} /></Field>
      {kind === 'receive' && <div className="pair">
        <Field label="Total cost"><input inputMode="decimal" value={cost} onChange={e => setCost(e.target.value)} /></Field>
        <Field label="Paid from"><select value={paidFrom} onChange={e => setPaidFrom(e.target.value)}><option value="bank">Bank</option><option value="drawer">Cash drawer</option><option value="cash">Other cash</option><option value="">Not paid yet</option></select></Field>
      </div>}
      {kind === 'receive' && hasModule('procurement') && <p className="muted">For a delivery you ordered, receive it from the purchase order instead.</p>}
      {kind === 'waste' && <Field label="Reason"><select value={reason} onChange={e => setReason(e.target.value)}>{['waste', 'damage', 'staff_meal', 'returned'].map(r => <option key={r} value={r}>{REASONS[r] ?? words(r)}</option>)}</select></Field>}
      {kind === 'count' && <p className="muted">Any difference is recorded as a stock variance.</p>}
    </FormDialog>
  );
}

function Ingredients({ onAdd }: { onAdd: () => void }) {
  const { data, error, reload } = useLoad(() => api<Ingredient[]>('GET', '/ingredients'), []);
  const [printing, setPrinting] = useState(false);
  if (!data) return <Loading error={error} retry={reload} />;
  if (!data.length) return <Empty icon={PackageOpen} title="No ingredients yet" action={can('inv.ingredient.create') && <button onClick={onAdd}>Add ingredient</button>}>Add what you buy, in the smallest unit you measure it in.</Empty>;
  return <>
    <div className="toolbar"><span className="muted">Stick a label on each shelf or bin. Scanning it opens that item, ready to count, receive or record waste.</span><span className="spacer" /><button className="ghost" onClick={() => setPrinting(true)}><Printer aria-hidden /> Print shelf labels</button></div>
    <Table caption="Ingredients" rows={data} rowKey={i => i.id} cols={[{ head: 'Ingredient', cell: i => i.name }, { head: 'Measured in', cell: i => UNITS.find(u => u[0] === i.unit)?.[1] ?? i.unit }, { head: 'Low at', num: true, cell: i => amount(i.reorderLevel, i.unit) }]} />
    {printing && <PrintSheet onDone={() => setPrinting(false)}>{data.map(i => <article key={i.id} className="label"><Qr text={staffLink(`inventory/stock/${i.id}`)} label="" /><h2>{i.name}</h2><p>Counted in {UNITS.find(u => u[0] === i.unit)?.[1] ?? i.unit}</p></article>)}</PrintSheet>}
  </>;
}

function IngredientDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState('');
  const [unit, setUnit] = useState('g');
  const [level, setLevel] = useState('');
  return (
    <FormDialog title="Add an ingredient" submit="Add ingredient" onClose={onClose} onSubmit={async () => {
      await post('/ingredients', { name: check(name.trim(), 'Enter a name.'), unit, reorderLevel: level.trim() ? check(parseWhole(level), 'Enter the low level as a whole number.') : 0 });
      onDone(); toast(`${name.trim()} added`);
    }}>
      <Field label="Name"><input data-autofocus value={name} onChange={e => setName(e.target.value)} /></Field>
      <div className="pair">
        <Field label="Measured in"><select value={unit} onChange={e => setUnit(e.target.value)}>{UNITS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        <Field label="Warn when down to" hint="Leave empty for no warning"><input inputMode="numeric" value={level} onChange={e => setLevel(e.target.value)} /></Field>
      </div>
    </FormDialog>
  );
}

const REASONS: Record<string, string> = { returned: 'Returned to supplier' };
const MOVES: Record<string, string> = { receipt: 'Received', consumption: 'Used in orders', adjustment: 'Adjusted', transfer_out: 'Sent out', transfer_in: 'Transferred in', revaluation: 'Cost corrected' };
function Movements() {
  const { outletId, outlets, nameOf } = useOutlets();
  const [undoing, setUndoing] = useState<Movement | null>(null);
  const { data, error, reload } = useLoad(async () => {
    const [moves, ingredients] = await Promise.all([api<Movement[]>('GET', '/stock/movements'), api<Ingredient[]>('GET', '/ingredients')]);
    return { moves: moves.reverse(), ingredients: new Map(ingredients.map(i => [i.id, i])) };
  }, []);
  if (!data) return <Loading error={error} retry={reload} />;
  const rows = data.moves.filter(m => !outletId || m.outletId === outletId);
  if (!rows.length) return <Empty icon={History} title="No stock movements yet">Every receipt, sale, count and transfer is listed here.</Empty>;
  return <>
    {data.moves.length === 500 && <p className="muted">Latest 500 movements</p>}
    <Table caption="Stock movements" rows={rows} rowKey={m => m.id} cols={[
      { head: 'When', cell: m => dateTime(m.at) }, { head: 'Ingredient', cell: m => data.ingredients.get(m.ingredientId)?.name ?? '–' },
      ...(!outletId && outlets.length > 1 ? [{ head: 'Outlet', cell: (m: Movement) => nameOf(m.outletId) }] : []),
      { head: 'What happened', cell: m => (m.undoes ? 'Receipt taken back' : (MOVES[m.type] ?? words(m.type)) + (m.reason ? `: ${(REASONS[m.reason] ?? words(m.reason)).toLowerCase()}` : '')) },
      { head: 'Quantity', num: true, cell: m => m.qty === 0 ? '–' : `${m.qty > 0 ? '+' : '−'}${amount(Math.abs(m.qty), data.ingredients.get(m.ingredientId)?.unit ?? '')}` },
      { head: 'Value', num: true, cell: m => money(m.valueMinor) },
      { head: '', cell: m => m.undone ? <Badge>Undone</Badge> : m.type === 'receipt' && !m.ref && !m.undoes && can('inv.stock.receive') && <button className="ghost small" onClick={() => setUndoing(m)}>Undo</button> },
    ]} />
    {undoing && <UndoDialog title="Undo this receipt?" done="Receipt taken back" onClose={() => setUndoing(null)} run={async reason => { await post(`/stock/receipts/${undoing.id}/undo`, { reason }); await reload(); }}>
      <p><strong>{data.ingredients.get(undoing.ingredientId)?.name}, {amount(undoing.qty, data.ingredients.get(undoing.ingredientId)?.unit ?? '')} for {money(undoing.valueMinor)}</strong></p>
      <p>The goods come out of stock, the payment is taken back, and what was cooked since is costed again without them. If you have counted this item since, count it again afterwards.</p>
    </UndoDialog>}
  </>;
}

function FoodCostTab() {
  const { data: r, error, reload } = useLoad(() => api<FoodCost>('GET', '/reports/food-cost'), []);
  if (!r) return <Loading error={error} retry={reload} />;
  return <>
    <div className="stats">
      <Stat label="Food cost" value={r.foodCostBp === null ? '–' : percent(r.foodCostBp)} note={`Across ${plural(r.orders, 'order')}`} />
      <Stat label="Order value" value={money(r.revenueMinor)} /><Stat label="Ingredient cost" value={money(r.costMinor)} /><Stat label="Left after ingredients" value={money(r.grossProfitMinor)} />
    </div>
    {r.itemsWithoutRecipe.length > 0 && <Notice tone="info">These items have no recipe, so their cost is missing here: {r.itemsWithoutRecipe.join(', ')}. <a href="#/menu">Add recipes in Menu</a></Notice>}
    <p className="muted">All outlets together. Orders the kitchen has started and nobody cancelled, less refunds, at the average cost of the ingredients when they were used.</p>
  </>;
}
