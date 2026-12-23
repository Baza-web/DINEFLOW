import { useState, type ReactNode } from 'react';
import { ArrowUp, ListChecks, Plus, Trash2 } from 'lucide-react';
import { api, can, hasModule, post } from '../lib/api';
import { errorText, money, moneyInput, parseMoney, parseWhole } from '../lib/format';
import { useLoad } from '../lib/hooks';
import type { MenuCard } from '../lib/menu';
import type { Choice, Ingredient, OptionGroup } from '../lib/types';
import { howMany, readUses, Uses, type UseLine } from '../ui/dish';
import { check, Empty, Field, FormDialog, Page, Segmented, Table, toast } from '../ui/ui';

export function Options({ card, reload, tabs }: { card: MenuCard; reload: () => Promise<void>; tabs: ReactNode }) {
  const [editing, setEditing] = useState<OptionGroup | 'new' | null>(null);
  const [removing, setRemoving] = useState<OptionGroup | null>(null);
  const [switching, setSwitching] = useState('');
  const canEdit = can('menu.item.update');
  const add = canEdit && <button onClick={() => setEditing('new')}><Plus aria-hidden /> Add options</button>;
  async function toggle(c: Choice) {
    setSwitching(c.id);
    try { await post(`/menu/choices/${c.id}`, { available: !c.available }); await reload(); toast(`${c.name} is ${c.available ? 'off sale' : 'back on sale'}`); } catch (e) { toast(errorText(e), true); } finally { setSwitching(''); }
  }
  return (
    <Page title="Menu" sub="What the till asks when someone orders, such as size, spice or extras" actions={card.groups.length > 0 && add}>
      {tabs}
      {card.groups.length === 0 ? <Empty icon={ListChecks} title="No options yet" action={add}>Add a question like “Size” or “Extras” and choose which items ask it. Each choice can cost more.</Empty>
        : card.groups.map(g => {
          const names = g.itemIds.map(id => card.item(id)?.name).filter(Boolean).sort();
          return (
            <section key={g.id} className="group">
              <header className="group-head">
                <div><h2>{g.name}</h2><p className="muted">{howMany(g)}. {names.length ? `For ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}` : 'No item asks this yet'}</p></div>
                {canEdit && <div className="row-buttons"><button className="ghost small" onClick={() => setEditing(g)}>Edit<span className="sr-only"> {g.name}</span></button><button className="ghost small bad" onClick={() => setRemoving(g)}>Remove<span className="sr-only"> {g.name}</span></button></div>}
              </header>
              <Table caption={g.name} rows={g.choices} rowKey={c => c.id} cols={[
                { head: 'Choice', cell: c => c.name },
                { head: 'Extra price', num: true, cell: c => (c.priceMinor ? money(c.priceMinor) : 'None') },
                { head: 'On sale', cell: c => <label className="switch"><input type="checkbox" role="switch" aria-label={`${c.name} on sale`} checked={c.available} disabled={!canEdit || switching === c.id} onChange={() => toggle(c)} /><i /></label> },
              ]} />
            </section>
          );
        })}
      {editing && <OptionsDialog group={editing === 'new' ? null : editing} card={card} onClose={() => setEditing(null)} onDone={reload} />}
      {removing && <FormDialog danger title={`Remove ${removing.name}?`} submit="Remove" onClose={() => setRemoving(null)} onSubmit={async () => { await post(`/menu/options/${removing.id}/remove`); await reload(); toast(`${removing.name} removed`); }}>
        <p>The till stops asking for it. Past orders keep what was chosen.</p>
      </FormDialog>}
    </Page>
  );
}

type ChoiceForm = { id?: string; name: string; extra: string; uses: UseLine[]; open: boolean };
const EMPTY_CHOICE: ChoiceForm = { name: '', extra: '', uses: [], open: false };
function OptionsDialog({ group, card, onClose, onDone }: { group: OptionGroup | null; card: MenuCard; onClose: () => void; onDone: () => Promise<void> }) {
  const stock = hasModule('inventory') && can('inv.ingredient.view') && can('inv.recipe.set');
  const { data: ingredients = [] } = useLoad(() => (stock ? api<Ingredient[]>('GET', '/ingredients') : Promise.resolve([])), []);
  const [name, setName] = useState(group?.name ?? '');
  const [kind, setKind] = useState<'one' | 'more'>(!group || (group.min === 1 && group.max === 1) ? 'one' : 'more');
  const [min, setMin] = useState(String(group?.min ?? 0));
  const [max, setMax] = useState(String(group?.max ?? 3));
  const [choices, setChoices] = useState<ChoiceForm[]>(group?.choices.map(c => ({ id: c.id, name: c.name, extra: c.priceMinor ? moneyInput(c.priceMinor) : '', uses: (c.uses ?? []).map(u => ({ ingredientId: u.ingredientId, qty: String(u.qty) })), open: !!c.uses?.length })) ?? [EMPTY_CHOICE, EMPTY_CHOICE]);
  const [itemIds, setItemIds] = useState(group?.itemIds ?? []);
  const mayPrice = can('menu.item.price');
  const set = (n: number, patch: Partial<ChoiceForm>) => setChoices(cs => cs.map((c, i) => (i === n ? { ...c, ...patch } : c)));
  return (
    <FormDialog title={group ? group.name : 'Add options'} submit={group ? 'Save changes' : 'Add options'} onClose={onClose} onSubmit={async () => {
      const [least, most] = kind === 'one' ? [1, 1] : [check(parseWhole(min) !== undefined && min, 'Enter how few they may choose, or 0.'), check(parseWhole(max) || undefined, 'Enter how many they may choose.')].map(Number) as [number, number];
      check(least <= most, 'The smallest number cannot be more than the largest.');
      const body = {
        name: check(name.trim(), 'Enter a name, for example Size.'), min: least, max: most, itemIds,
        choices: check(choices.length > 0 && choices, 'Add at least one choice.').map(c => ({
          id: c.id, name: check(c.name.trim(), 'Give every choice a name.'), priceMinor: c.extra.trim() ? check(parseMoney(c.extra), `Check the extra price of ${c.name}.`) : 0,
          ...(stock ? { uses: readUses(c.uses, true) } : {}),
        })),
      };
      check(least <= body.choices.length, `There are only ${body.choices.length} choices, so nobody can choose ${least}.`);
      await post(group ? `/menu/options/${group.id}` : '/menu/options', body);
      await onDone(); toast(group ? 'Changes saved' : `${body.name} added`);
    }}>
      <Field label="Name"><input data-autofocus value={name} maxLength={40} onChange={e => setName(e.target.value)} placeholder="e.g. Size, Spice or Extras" /></Field>
      <div className="field"><span>How many can they choose?</span><Segmented label="How many can they choose?" value={kind} options={[['one', 'Exactly one'], ['more', 'None or several']]} onChange={setKind} /></div>
      {kind === 'more' && <div className="pair">
        <Field label="At least" hint="0 if they can skip it"><input inputMode="numeric" value={min} onChange={e => setMin(e.target.value)} /></Field>
        <Field label="At most"><input inputMode="numeric" value={max} onChange={e => setMax(e.target.value)} /></Field>
      </div>}
      <section className="stack-lines">
        <h3>Choices</h3>
        {kind === 'one' && <p className="muted">The first one is ticked on the till until someone changes it.</p>}
        {choices.map((c, n) => {
          const called = c.name || `choice ${n + 1}`;
          return (
            <div className="box" key={n}>
              <div className="priced-line movable">
                <input aria-label={`Choice ${n + 1}`} value={c.name} maxLength={40} onChange={e => set(n, { name: e.target.value })} placeholder="e.g. Large" />
                <input aria-label={`Extra price of ${called}`} inputMode="decimal" value={c.extra} disabled={!mayPrice} onChange={e => set(n, { extra: e.target.value })} placeholder="Extra price" />
                <button type="button" className="icon" aria-label={`Move ${called} up`} disabled={n === 0} onClick={() => setChoices(cs => cs.map((x, i) => (i === n - 1 ? cs[n]! : i === n ? cs[n - 1]! : x)))}><ArrowUp aria-hidden /></button>
                <button type="button" className="icon" aria-label={`Remove ${called}`} disabled={choices.length === 1} onClick={() => setChoices(cs => cs.filter((_, i) => i !== n))}><Trash2 aria-hidden /></button>
              </div>
              {stock && ingredients.length > 0 && (c.open
                ? <><p className="muted">Taken from stock on top of the recipe. Use a minus to leave some out, for example −20.</p><Uses signed lines={c.uses} ingredients={ingredients} onChange={uses => set(n, { uses })} /></>
                : <button type="button" className="link" onClick={() => set(n, { open: true, uses: [{ ingredientId: '', qty: '' }] })}>Uses stock<span className="sr-only"> for {called}</span></button>)}
            </div>
          );
        })}
        {choices.length < 50 && <button type="button" className="link" onClick={() => setChoices(cs => [...cs, EMPTY_CHOICE])}><Plus aria-hidden /> Add a choice</button>}
      </section>
      <fieldset className="stack-lines">
        <legend><h3>Which items ask this?</h3></legend>
        {[...new Set(card.items.map(i => i.category))].map(cat => (
          <div key={cat}>
            <h4>{cat}</h4>
            <div className="checks">{card.items.filter(i => i.category === cat).map(i => <label className="check" key={i.id}><input type="checkbox" checked={itemIds.includes(i.id)} onChange={e => setItemIds(ids => (e.target.checked ? [...ids, i.id] : ids.filter(x => x !== i.id)))} /> <span>{i.name}</span></label>)}</div>
          </div>
        ))}
      </fieldset>
    </FormDialog>
  );
}
