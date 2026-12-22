import { useState } from 'react';
import { BookOpen, Plus, Trash2, UtensilsCrossed } from 'lucide-react';
import { api, can, hasModule, post } from '../lib/api';
import { errorText, money, moneyInput, parseMoney, parseWhole, percent, words } from '../lib/format';
import { useLoad } from '../lib/hooks';
import type { Ingredient, MenuItem, RecipeVersion, Stock } from '../lib/types';
import { check, Empty, Field, FormDialog, Loading, Notice, Page, SearchBox, Table, toast } from '../ui/ui';

export function Menu() {
  const { data, error, reload } = useLoad(() => api<MenuItem[]>('GET', '/menu/items'), []);
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<MenuItem | 'new' | null>(null);
  const [recipe, setRecipe] = useState<MenuItem | null>(null);
  const [switching, setSwitching] = useState('');
  const addButton = can('menu.item.create') && <button onClick={() => setEditing('new')}><Plus aria-hidden /> Add item</button>;
  if (!data) return <Page title="Menu"><Loading error={error} retry={reload} /></Page>;

  const rows = data.filter(i => `${i.name} ${i.category}`.toLowerCase().includes(search.trim().toLowerCase()));
  const canEdit = can('menu.item.update');
  const recipes = hasModule('inventory') && can('inv.ingredient.view');
  async function toggle(i: MenuItem) {
    setSwitching(i.id);
    try { await post(`/menu/items/${i.id}`, { available: !i.available }); await reload(); toast(`${i.name} is ${i.available ? 'off sale' : 'back on sale'}`); } catch (e) { toast(errorText(e), true); } finally { setSwitching(''); }
  }
  return (
    <Page title="Menu" sub="What you sell, and where each item is made" actions={addButton}>
      {data.length === 0 ? <Empty icon={UtensilsCrossed} title="Your menu is empty" action={addButton}>Add the items you sell and they appear on the till straight away.</Empty> : <>
        <div className="toolbar"><SearchBox label="Search the menu" value={search} onChange={setSearch} /></div>
        {rows.length === 0 && <p className="muted">Nothing matches “{search}”.</p>}
        {[...new Set(rows.map(r => r.category))].map(cat => (
          <section key={cat} className="group">
            <h2>{cat}</h2>
            <Table caption={cat} rows={rows.filter(r => r.category === cat)} rowKey={i => i.id} onOpen={canEdit || can('menu.item.price') ? setEditing : undefined} cols={[
              { head: 'Item', cell: i => i.name },
              { head: 'Made at', cell: i => words(i.station) },
              { head: 'Price', num: true, cell: i => money(i.priceMinor) },
              { head: 'On sale', cell: i => <label className="switch"><input type="checkbox" role="switch" aria-label={`${i.name} on sale`} checked={i.available} disabled={!canEdit || switching === i.id} onChange={() => toggle(i)} /><i /></label> },
              ...(recipes ? [{ head: '', cell: (i: MenuItem) => <button className="ghost small" onClick={() => setRecipe(i)}><BookOpen aria-hidden /> Recipe</button> }] : []),
            ]} />
          </section>
        ))}
      </>}
      {editing && <ItemDialog item={editing === 'new' ? null : editing} menu={data} onClose={() => setEditing(null)} onDone={reload} />}
      {recipe && <RecipeDialog item={recipe} onClose={() => setRecipe(null)} />}
    </Page>
  );
}

function ItemDialog({ item, menu, onClose, onDone }: { item: MenuItem | null; menu: MenuItem[]; onClose: () => void; onDone: () => Promise<void> }) {
  const [name, setName] = useState(item?.name ?? '');
  const [category, setCategory] = useState(item?.category ?? '');
  const [station, setStation] = useState(item?.station ?? 'kitchen');
  const [price, setPrice] = useState(item ? moneyInput(item.priceMinor) : '');
  const canEdit = !item || can('menu.item.update'), canPrice = !item || can('menu.item.price');
  return (
    <FormDialog title={item ? item.name : 'Add a menu item'} submit={item ? 'Save changes' : 'Add item'} onClose={onClose} onSubmit={async () => {
      const details = { name: check(name.trim(), 'Enter a name.'), category: category.trim() || 'General', station: check(station.trim(), 'Enter where it is made.').toLowerCase() };
      const priceMinor = check(parseMoney(price), 'Enter a price, for example 950.00.');
      if (!item) await post('/menu/items', { ...details, priceMinor });
      else {
        if (canEdit && (details.name !== item.name || details.category !== item.category || details.station !== item.station)) await post(`/menu/items/${item.id}`, details);
        if (canPrice && priceMinor !== item.priceMinor) await post(`/menu/items/${item.id}/price`, { priceMinor });
      }
      await onDone(); toast(item ? 'Changes saved' : `${details.name} added`);
    }}>
      <Field label="Name"><input data-autofocus value={name} disabled={!canEdit} onChange={e => setName(e.target.value)} /></Field>
      <div className="pair">
        <Field label="Category" hint="Groups items on the till"><input list="categories" value={category} maxLength={40} disabled={!canEdit} onChange={e => setCategory(e.target.value)} placeholder="e.g. Mains" /></Field>
        <Field label="Price" hint={item && 'Past orders keep their old price'}><input inputMode="decimal" value={price} disabled={!canPrice} onChange={e => setPrice(e.target.value)} /></Field>
      </div>
      <Field label="Made at" hint="Orders split into one kitchen ticket for each place"><input list="stations" value={station} disabled={!canEdit} onChange={e => setStation(e.target.value)} /></Field>
      <datalist id="categories">{[...new Set(menu.map(i => i.category))].map(c => <option key={c} value={c} />)}</datalist>
      <datalist id="stations">{[...new Set(['kitchen', 'grill', 'bar', ...menu.map(i => i.station)])].map(c => <option key={c} value={c} />)}</datalist>
    </FormDialog>
  );
}

function RecipeDialog({ item, onClose }: { item: MenuItem; onClose: () => void }) {
  const { data, error, reload } = useLoad(async () => {
    const [ingredients, versions, stock] = await Promise.all([
      api<Ingredient[]>('GET', '/ingredients'), api<RecipeVersion[]>('GET', `/menu/items/${item.id}/recipe`),
      can('inv.stock.view') ? api<Stock[]>('GET', '/stock') : Promise.resolve([]),
    ]);
    setLines((versions.at(-1)?.lines ?? []).map(l => ({ ingredientId: l.ingredientId, qty: String(l.qty) })));
    return { ingredients, version: versions.at(-1)?.version, stock };
  }, [item.id]);
  const [lines, setLines] = useState<{ ingredientId: string; qty: string }[]>([]);
  const edit = can('inv.recipe.set');
  const set = (i: number, patch: Partial<{ ingredientId: string; qty: string }>) => setLines(ls => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  const unitCost = (id: string) => {
    const held = data?.stock.filter(s => s.ingredientId === id) ?? [];
    const qty = held.reduce((s, h) => s + Math.max(0, h.qty), 0);
    return qty > 0 ? held.reduce((s, h) => s + (h.qty > 0 ? h.valueMinor : 0), 0) / qty : held.find(h => h.lastUnitCostMinor)?.lastUnitCostMinor;
  };
  const costs = lines.map(l => { const u = unitCost(l.ingredientId), q = parseWhole(l.qty); return u !== undefined && q ? u * q : undefined; });
  const cost = lines.length > 0 && costs.every(c => c !== undefined) ? Math.round(costs.reduce<number>((s, c) => s + c!, 0)) : undefined;

  return (
    <FormDialog title={`Recipe for ${item.name}`} submit="Save recipe" disabled={!data || !edit} onClose={onClose} onSubmit={async () => {
      check(lines.length > 0, 'Add at least one ingredient.');
      const body = lines.map(l => ({ ingredientId: check(l.ingredientId, 'Choose an ingredient on every line.'), qty: check(parseWhole(l.qty) || undefined, 'Enter each quantity as a whole number.') }));
      check(new Set(body.map(l => l.ingredientId)).size === body.length, 'An ingredient is listed twice. Combine the two lines.');
      await post(`/menu/items/${item.id}/recipe`, { lines: body });
      toast('Recipe saved. New orders use it from now on');
    }}>
      {!data ? <Loading error={error} retry={reload} /> : data.ingredients.length === 0 ? <Notice tone="info">Add ingredients in <a href="#/inventory/ingredients">Inventory</a> first.</Notice> : <>
        <p className="muted">What one portion uses. It is taken from stock when the kitchen starts an order.</p>
        {lines.map((l, i) => (
          <div className="recipe-line" key={i}>
            <select aria-label="Ingredient" value={l.ingredientId} disabled={!edit} onChange={e => set(i, { ingredientId: e.target.value })}><option value="">Choose…</option>{data.ingredients.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}</select>
            <input aria-label="Quantity for one portion" inputMode="numeric" value={l.qty} disabled={!edit} onChange={e => set(i, { qty: e.target.value })} />
            <span>{data.ingredients.find(g => g.id === l.ingredientId)?.unit}</span>
            {edit && <button type="button" className="icon" aria-label="Remove this ingredient" onClick={() => setLines(ls => ls.filter((_, j) => j !== i))}><Trash2 aria-hidden /></button>}
          </div>
        ))}
        {edit && <button type="button" className="link" onClick={() => setLines(ls => [...ls, { ingredientId: '', qty: '' }])}><Plus aria-hidden /> Add ingredient</button>}
        {lines.length > 0 && <dl className="totals">
          <dt>Ingredient cost</dt><dd>{cost === undefined ? 'Needs stock prices' : money(cost)}</dd>
          <dt>Selling price</dt><dd>{money(item.priceMinor)}</dd>
          {cost !== undefined && item.priceMinor > 0 && <><dt>Food cost</dt><dd>{percent(Math.round((cost * 1000) / item.priceMinor) * 10)}</dd></>}
        </dl>}
      </>}
    </FormDialog>
  );
}
