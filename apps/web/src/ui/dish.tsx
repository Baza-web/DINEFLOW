import { useState } from 'react';
import { Minus, Plus, Trash2 } from 'lucide-react';
import { money, parseWhole } from '../lib/format';
import { offered, type CartLine, type MenuCard, type nest, type Pick } from '../lib/menu';
import type { Ingredient, OptionGroup, OrderLine } from '../lib/types';
import { check, Field, FormDialog } from './ui';

const plus = (minor: number) => (minor > 0 ? ` +${money(minor)}` : '');

// The choices and note under a dish. In the kitchen each one gets a line of its own and no price.
export function Details({ choices, note, each }: { choices: { name: string; priceMinor: number }[]; note?: string | null; each?: boolean }) {
  return <>
    {each ? choices.map((c, i) => <small key={i}>{c.name}</small>) : choices.length > 0 && <small>{choices.map(c => c.name + plus(c.priceMinor)).join(', ')}</small>}
    {note && <small className="line-note">{note}</small>}
  </>;
}
const partPrice = (p: OrderLine) => p.unitPriceMinor - p.choices.reduce((s, c) => s + c.priceMinor, 0);
export const Sold = ({ line }: { line: ReturnType<typeof nest>[number] }) => <>
  {line.parts.map(p => <small key={p.id}>{[p.name + plus(partPrice(p)), ...p.choices.map(c => c.name + plus(c.priceMinor))].join(', ')}</small>)}
  <Details choices={line.choices} note={line.note} />
</>;

// What a guest asked for, as they and whoever accepts it see it.
export interface AskedLine { name: string; qty: number; unitPriceMinor: number; note: string | null; choices: { name: string; priceMinor: number }[]; parts: AskedLine[] }
export function Asks({ lines }: { lines: AskedLine[] }) {
  return <ul className="lines plain">{lines.map((l, i) => {
    const each = l.unitPriceMinor + l.parts.reduce((s, p) => s + p.unitPriceMinor, 0);
    const named = (x: AskedLine, id: string): ReturnType<typeof nest>[number] => ({ ...x, id, itemId: '', station: '', partOf: null, totalMinor: 0, choices: x.choices.map(c => ({ ...c, group: '' })), parts: x.parts.map((p, n) => named(p, `${n}`)) });
    return <li key={i}><div><span>{l.qty} × {l.name}</span><Sold line={named(l, `${i}`)} /></div><strong>{money(each * l.qty)}</strong></li>;
  })}</ul>;
}

export function Stepper({ name, qty, min = 0, disabled, onChange }: { name: string; qty: number; min?: number; disabled?: boolean; onChange: (qty: number) => void }) {
  return (
    <div className="stepper">
      <button type="button" disabled={disabled || qty <= min} aria-label={`One less ${name}`} onClick={() => onChange(qty - 1)}><Minus aria-hidden /></button>
      <output>{qty}</output>
      <button type="button" disabled={disabled || qty >= 99} aria-label={`One more ${name}`} onClick={() => onChange(qty + 1)}><Plus aria-hidden /></button>
    </div>
  );
}

export const howMany = (g: { min: number; max: number }) =>
  g.max === 1 ? (g.min ? 'Choose one' : 'Choose one or none') : g.min === 0 ? `Choose up to ${g.max}` : g.min === g.max ? `Choose ${g.min}` : `Choose ${g.min} to ${g.max}`;

function Question({ group, pick, part, onChange }: { group: OptionGroup; pick: Pick; part?: string; onChange: (choices: string[]) => void }) {
  const list = offered(group), ids = list.map(c => c.id);
  const mine = pick.choices.filter(id => ids.includes(id)), rest = pick.choices.filter(id => !ids.includes(id));
  const one = group.max === 1, name = `${part ?? ''}${group.id}`;
  return (
    <fieldset className="question">
      <legend>{group.name} <small>{howMany(group)}</small></legend>
      <div className="answers">
        {one && group.min === 0 && <label className="answer"><input type="radio" name={name} data-autofocus checked={mine.length === 0} onChange={() => onChange(rest)} /><span>None</span></label>}
        {list.map(c => {
          const on = mine.includes(c.id);
          return (
            <label key={c.id} className="answer">
              <input type={one ? 'radio' : 'checkbox'} name={name} data-autofocus checked={on} disabled={!one && !on && mine.length >= group.max} onChange={() => onChange([...rest, ...(one ? [c.id] : on ? mine.filter(x => x !== c.id) : [...mine, c.id])])} />
              <span>{c.name}</span>{c.priceMinor > 0 && <b>+{money(c.priceMinor)}</b>}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

// Everything there is to say about one dish on an order: its choices, the parts of a combo, a note.
export function DishDialog({ card, start, editing, onClose, onDone }: { card: MenuCard; start: Omit<CartLine, 'id'>; editing: boolean; onClose: () => void; onDone: (line: Omit<CartLine, 'id'>) => void }) {
  const [typed, setLine] = useState(start);
  const line = card.fit(typed);
  const item = card.item(line.itemId)!;
  const setPart = (partId: string, pick: Pick) => setLine({ ...line, parts: line.parts.map(p => (p.partId === partId ? { partId, ...pick } : p)) });
  return (
    <FormDialog title={item.name} submit={`${editing ? 'Save' : 'Add'}, ${money(card.each(line) * line.qty)}`} onClose={onClose} onSubmit={async () => {
      check(card.canSell(line.itemId), `${item.name} is no longer on sale.`);
      const open = card.unanswered(line);
      check(!open, `Choose ${open} first.`);
      onDone({ ...line, note: line.note.trim() });
    }}>
      {item.parts.map(p => {
        const pick = line.parts.find(x => x.partId === p.id), items = card.partItems(p);
        return (
          <div className="part" key={p.id}>
            <fieldset className="question">
              <legend>{p.name}{items.length > 1 && <> <small>Choose one</small></>}</legend>
              {items.length === 1 ? <p>{card.item(items[0]!.itemId)!.name}</p> : <div className="answers">
                {items.map(i => <label key={i.itemId} className="answer"><input type="radio" name={p.id} data-autofocus checked={pick?.itemId === i.itemId} onChange={() => setPart(p.id, card.start(i.itemId))} /><span>{card.item(i.itemId)!.name}</span>{i.extraMinor > 0 && <b>+{money(i.extraMinor)}</b>}</label>)}
              </div>}
            </fieldset>
            {pick && card.questions(pick.itemId).map(g => <Question key={g.id} group={g} pick={pick} part={p.id} onChange={choices => setPart(p.id, { itemId: pick.itemId, choices })} />)}
          </div>
        );
      })}
      {card.questions(line.itemId).map(g => <Question key={g.id} group={g} pick={line} onChange={choices => setLine(l => ({ ...l, choices }))} />)}
      <div className="how-many"><span>How many</span><Stepper name={item.name} qty={line.qty} min={1} onChange={qty => setLine(l => ({ ...l, qty }))} /></div>
      <Field label="Note for the kitchen"><input value={line.note} maxLength={100} data-autofocus onChange={e => setLine(l => ({ ...l, note: e.target.value }))} placeholder="e.g. no onions" /></Field>
    </FormDialog>
  );
}

// ---------- Ingredients of a recipe, or of a choice ----------
export type UseLine = { ingredientId: string; qty: string };
export function readUses(lines: UseLine[], signed = false) {
  const body = lines.map(l => {
    const less = signed && /^\s*[-−]/.test(l.qty);
    const qty = parseWhole(less ? l.qty.trim().slice(1) : l.qty);
    return { ingredientId: check(l.ingredientId, 'Choose an ingredient on every line.'), qty: check(qty && (less ? -qty : qty), 'Enter each quantity as a whole number.') };
  });
  check(new Set(body.map(l => l.ingredientId)).size === body.length, 'An ingredient is listed twice. Combine the two lines.');
  return body;
}
export function Uses({ lines, ingredients, edit = true, signed, onChange }: { lines: UseLine[]; ingredients: Ingredient[]; edit?: boolean; signed?: boolean; onChange: (lines: UseLine[]) => void }) {
  const set = (i: number, patch: Partial<UseLine>) => onChange(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  return <>
    {lines.map((l, i) => (
      <div className="recipe-line" key={i}>
        <select aria-label="Ingredient" value={l.ingredientId} disabled={!edit} onChange={e => set(i, { ingredientId: e.target.value })}><option value="">Choose…</option>{ingredients.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}</select>
        <input aria-label="Quantity for one portion" inputMode={signed ? undefined : 'numeric'} value={l.qty} disabled={!edit} onChange={e => set(i, { qty: e.target.value })} />
        <span>{ingredients.find(g => g.id === l.ingredientId)?.unit}</span>
        {edit && <button type="button" className="icon" aria-label="Remove this ingredient" onClick={() => onChange(lines.filter((_, j) => j !== i))}><Trash2 aria-hidden /></button>}
      </div>
    ))}
    {edit && <button type="button" className="link" onClick={() => onChange([...lines, { ingredientId: '', qty: '' }])}><Plus aria-hidden /> Add ingredient</button>}
  </>;
}
