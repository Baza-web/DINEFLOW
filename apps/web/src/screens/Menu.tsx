import { useState } from 'react';
import { BookOpen, Layers, Plus, Trash2, UtensilsCrossed } from 'lucide-react';
import { api, can, hasModule, post } from '../lib/api';
import { errorText, money, moneyInput, parseMoney, parseWhole, percent, words } from '../lib/format';
import { useLoad } from '../lib/hooks';
import { loadMenu, type MenuCard } from '../lib/menu';
import type { Ingredient, MenuItem, RecipeVersion, Stock } from '../lib/types';
import { readUses, Uses, type UseLine } from '../ui/dish';
import { check, Empty, Field, FormDialog, Loading, Notice, Page, SearchBox, Table, Tabs, toast } from '../ui/ui';
import { Options } from './MenuOptions';
import { QrCodes } from './QrCodes';

export const showsRecipes = () => hasModule('inventory') && can('inv.ingredient.view');
const Sections = ({ at }: { at: string }) => <Tabs base="menu" current={at} items={[['items', 'Items'], ['options', 'Options'], ...(can('org.outlet.view') ? [['codes', 'QR codes'] as [string, string]] : [])]} />;

export function Menu({ parts }: { parts: string[] }) {
  if (parts[0] === 'codes') return <QrCodes tabs={<Sections at="codes" />} />;
  return <Dishes parts={parts} />;
}

function Dishes({ parts }: { parts: string[] }) {
  const { data: card, error, reload } = useLoad(loadMenu, []);
  if (!card) return <Page title="Menu"><Loading error={error} retry={reload} /></Page>;
  return parts[0] === 'options' ? <Options card={card} reload={reload} tabs={<Sections at="options" />} /> : <Items card={card} reload={reload} />;
}

function Items({ card, reload }: { card: MenuCard; reload: () => Promise<void> }) {
  const data = card.items;
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<MenuItem | 'item' | 'combo' | null>(null);
  const [recipe, setRecipe] = useState<MenuItem | null>(null);
  const [switching, setSwitching] = useState('');
  const canAdd = can('menu.item.create');
  const addButton = canAdd && <button onClick={() => setEditing('item')}><Plus aria-hidden /> Add item</button>;

  const rows = data.filter(i => `${i.name} ${i.category}`.toLowerCase().includes(search.trim().toLowerCase()));
  const canEdit = can('menu.item.update');
  const recipes = showsRecipes();
  async function toggle(i: MenuItem) {
    setSwitching(i.id);
    try { await post(`/menu/items/${i.id}`, { available: !i.available }); await reload(); toast(`${i.name} is ${i.available ? 'off sale' : 'back on sale'}`); } catch (e) { toast(errorText(e), true); } finally { setSwitching(''); }
  }
  const about = (i: MenuItem) => {
    const asked = card.groups.filter(g => g.itemIds.includes(i.id)).map(g => g.name).join(', ');
    const blocked = i.available && card.blocked(i.id);
    return <>
      {i.parts.length > 0 && <small>{i.parts.map(p => p.name).join(' + ')}</small>}
      {asked && <small>Asks for {asked}</small>}
      {blocked && <small className="bad">Not on the till: {blocked}</small>}
    </>;
  };
  return (
    <Page title="Menu" sub="What you sell, and where each item is made" actions={data.length > 0 && canAdd && <><button className="ghost" onClick={() => setEditing('combo')}><Layers aria-hidden /> Add combo</button>{addButton}</>}>
      <Sections at="items" />
      {data.length === 0 ? <Empty icon={UtensilsCrossed} title="Your menu is empty" action={addButton}>Add the items you sell and they appear on the till straight away.</Empty> : <>
        <div className="toolbar"><SearchBox label="Search the menu" value={search} onChange={setSearch} /></div>
        {rows.length === 0 && <p className="muted">Nothing matches “{search}”.</p>}
        {[...new Set(rows.map(r => r.category))].map(cat => (
          <section key={cat} className="group">
            <h2>{cat}</h2>
            <Table caption={cat} rows={rows.filter(r => r.category === cat)} rowKey={i => i.id} onOpen={canEdit || can('menu.item.price') ? setEditing : undefined} cols={[
              { head: 'Item', cell: i => i.name, under: about },
              { head: 'Made at', cell: i => (i.parts.length ? 'Combo' : words(i.station)) },
              { head: 'Price', num: true, cell: i => money(i.priceMinor) },
              { head: 'On sale', cell: i => <label className="switch"><input type="checkbox" role="switch" aria-label={`${i.name} on sale`} checked={i.available} disabled={!canEdit || switching === i.id} onChange={() => toggle(i)} /><i /></label> },
              ...(recipes ? [{ head: '', cell: (i: MenuItem) => i.parts.length === 0 && <button className="ghost small" onClick={() => setRecipe(i)}><BookOpen aria-hidden /> Recipe</button> }] : []),
            ]} />
          </section>
        ))}
      </>}
      {editing && (editing === 'combo' || (editing !== 'item' && editing.parts.length > 0)
        ? <ComboDialog combo={editing === 'combo' ? null : editing as MenuItem} card={card} onClose={() => setEditing(null)} onDone={reload} />
        : <ItemDialog item={editing === 'item' ? null : editing as MenuItem} menu={data} onClose={() => setEditing(null)} onDone={reload} />)}
      {recipe && <RecipeDialog item={recipe} onClose={() => setRecipe(null)} />}
    </Page>
  );
}

const Categories = ({ menu }: { menu: MenuItem[] }) => <datalist id="categories">{[...new Set(menu.map(i => i.category))].map(c => <option key={c} value={c} />)}</datalist>;

type PartForm = { id?: string; name: string; items: { itemId: string; extra: string }[] };
const EMPTY_PART: PartForm = { name: '', items: [{ itemId: '', extra: '' }] };
function ComboDialog({ combo, card, onClose, onDone }: { combo: MenuItem | null; card: MenuCard; onClose: () => void; onDone: () => Promise<void> }) {
  const [name, setName] = useState(combo?.name ?? '');
  const [category, setCategory] = useState(combo?.category ?? 'Combos');
  const [price, setPrice] = useState(combo ? moneyInput(combo.priceMinor) : '');
  const [parts, setParts] = useState<PartForm[]>(combo?.parts.map(p => ({ id: p.id, name: p.name, items: p.items.map(i => ({ itemId: i.itemId, extra: i.extraMinor ? moneyInput(i.extraMinor) : '' })) })) ?? [EMPTY_PART, EMPTY_PART]);
  const canEdit = !combo || can('menu.item.update'), canPrice = !combo || can('menu.item.price');
  const setPart = (n: number, patch: Partial<PartForm>) => setParts(ps => ps.map((p, i) => (i === n ? { ...p, ...patch } : p)));
  const single = card.items.filter(i => i.parts.length === 0);
  const cheapest = parts.map(p => Math.min(...p.items.map(i => card.item(i.itemId)?.priceMinor ?? Infinity)));
  const separately = cheapest.reduce((s, n) => s + n, 0);
  return (
    <FormDialog title={combo ? combo.name : 'Add a combo'} submit={combo ? 'Save changes' : 'Add combo'} onClose={onClose} onSubmit={async () => {
      const priceMinor = check(parseMoney(price), 'Enter a price, for example 950.00.');
      const details = {
        name: check(name.trim(), 'Enter a name.'), category: category.trim() || 'Combos',
        parts: check(parts.length > 0 && parts, 'Add at least one part.').map(p => {
          const part = check(p.name.trim(), 'Give every part a name, for example Drink.');
          const items = p.items.map(i => ({ itemId: check(i.itemId, `Choose an item for ${part}.`), extraMinor: i.extra.trim() ? check(parseMoney(i.extra), `Check the extra prices for ${part}.`) : 0 }));
          check(new Set(items.map(i => i.itemId)).size === items.length, `${part} has the same item twice.`);
          return { id: p.id, name: part, items: check(items.length > 0 && items, `Choose an item for ${part}.`) };
        }),
      };
      if (!combo) await post('/menu/items', { ...details, priceMinor });
      else {
        if (canEdit) await post(`/menu/items/${combo.id}`, details);
        if (canPrice && priceMinor !== combo.priceMinor) await post(`/menu/items/${combo.id}/price`, { priceMinor });
      }
      await onDone(); toast(combo ? 'Changes saved' : `${details.name} added`);
    }}>
      <Field label="Name"><input data-autofocus value={name} disabled={!canEdit} onChange={e => setName(e.target.value)} placeholder="e.g. Burger meal" /></Field>
      <div className="pair">
        <Field label="Category" hint="Groups items on the till"><input list="categories" value={category} maxLength={40} disabled={!canEdit} onChange={e => setCategory(e.target.value)} /></Field>
        <Field label="Price for the whole combo" hint={Number.isFinite(separately) && separately > 0 && `Bought separately, from ${money(separately)}`}><input inputMode="decimal" value={price} disabled={!canPrice} onChange={e => setPrice(e.target.value)} /></Field>
      </div>
      <Categories menu={card.items} />
      <p className="muted">The customer gets one item from each part. The kitchen, stock and recipes treat them like items sold on their own.</p>
      {parts.map((p, n) => (
        <fieldset className="box" key={n} disabled={!canEdit}>
          <legend className="sr-only">Part {n + 1}</legend>
          <div className="box-head">
            <Field label={`Part ${n + 1}`}><input value={p.name} maxLength={40} onChange={e => setPart(n, { name: e.target.value })} placeholder={n ? 'e.g. Drink' : 'e.g. Main'} /></Field>
            {parts.length > 1 && <button type="button" className="icon" aria-label={`Remove ${p.name || `part ${n + 1}`}`} onClick={() => setParts(ps => ps.filter((_, i) => i !== n))}><Trash2 aria-hidden /></button>}
          </div>
          {p.items.map((i, k) => {
            const set = (patch: Partial<typeof i>) => setPart(n, { items: p.items.map((x, j) => (j === k ? { ...x, ...patch } : x)) });
            return (
              <div className="priced-line" key={k}>
                <select aria-label={`Item ${k + 1} for ${p.name || `part ${n + 1}`}`} value={i.itemId} onChange={e => set({ itemId: e.target.value })}>
                  <option value="">Choose an item…</option>
                  {[...new Set(single.map(x => x.category))].map(c => <optgroup key={c} label={c}>{single.filter(x => x.category === c).map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</optgroup>)}
                </select>
                <input aria-label="Extra price" inputMode="decimal" value={i.extra} disabled={!canPrice} onChange={e => set({ extra: e.target.value })} placeholder="Extra price" />
                <button type="button" className="icon" aria-label="Remove this item" disabled={p.items.length === 1} onClick={() => setPart(n, { items: p.items.filter((_, j) => j !== k) })}><Trash2 aria-hidden /></button>
              </div>
            );
          })}
          <button type="button" className="link" onClick={() => setPart(n, { items: [...p.items, { itemId: '', extra: '' }] })}><Plus aria-hidden /> Let them choose something else</button>
        </fieldset>
      ))}
      {canEdit && parts.length < 10 && <button type="button" className="link" onClick={() => setParts(ps => [...ps, EMPTY_PART])}><Plus aria-hidden /> Add a part</button>}
    </FormDialog>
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
      <Categories menu={menu} />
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
  const [lines, setLines] = useState<UseLine[]>([]);
  const edit = can('inv.recipe.set');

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
      await post(`/menu/items/${item.id}/recipe`, { lines: readUses(lines) });
      toast('Recipe saved. New orders use it from now on');
    }}>
      {!data ? <Loading error={error} retry={reload} /> : data.ingredients.length === 0 ? <Notice tone="info">Add ingredients in <a href="#/inventory/ingredients">Inventory</a> first.</Notice> : <>
        <p className="muted">What one portion uses. It is taken from stock when the kitchen starts an order.</p>
        <Uses lines={lines} ingredients={data.ingredients} edit={edit} onChange={setLines} />
        {lines.length > 0 && <dl className="totals">
          <dt>Ingredient cost</dt><dd>{cost === undefined ? 'Needs stock prices' : money(cost)}</dd>
          <dt>Selling price</dt><dd>{money(item.priceMinor)}</dd>
          {cost !== undefined && item.priceMinor > 0 && <><dt>Food cost</dt><dd>{percent(Math.round((cost * 1000) / item.priceMinor) * 10)}</dd></>}
        </dl>}
      </>}
    </FormDialog>
  );
}
