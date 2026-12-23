// What can be ordered right now and what it costs, worked out the same way as the server does it.
import { api } from './api';
import { chargesOn, NO_CHARGES, ratesFor, type Rates } from './charges';
import { withCopy } from './offline';
import type { ComboPart, MenuItem, OptionGroup, OrderLine } from './types';

export interface Pick { itemId: string; choices: string[] }
export interface CartLine extends Pick { id: number; qty: number; note: string; parts: (Pick & { partId: string })[] }

export const offered = (g: OptionGroup) => g.choices.filter(c => c.available);
const only = <T,>(list: T[]) => (list.length === 1 ? list[0] : undefined);

export class MenuCard {
  items: MenuItem[];
  groups: OptionGroup[];
  id: string; // of the copy that the server keeps, see loadTillMenu
  rates: Record<string, Rates>; // of each outlet
  constructor(items: MenuItem[], groups: OptionGroup[], id = '', rates: Record<string, Rates> = {}) { this.items = items; this.groups = groups; this.id = id; this.rates = rates; }

  bill(outletId: string, orderType: string, subtotalMinor: number, discountMinor: number, discountReason: string | null) {
    const { taxMinor: _, netMinor: __, ...c } = chargesOn(subtotalMinor - discountMinor, ratesFor(this.rates[outletId] ?? NO_CHARGES, orderType));
    const { serviceBp, taxIncluded } = ratesFor(this.rates[outletId] ?? NO_CHARGES, orderType);
    return { subtotalMinor, discountMinor, discountReason, serviceBp, taxIncluded, ...c };
  }

  item = (id: string) => this.items.find(i => i.id === id);
  questions = (itemId: string) => this.groups.filter(g => g.itemIds.includes(itemId) && offered(g).length > 0);
  // Why an item that is on sale still cannot be ordered.
  blocked(itemId: string): string | undefined {
    const short = this.groups.find(g => g.itemIds.includes(itemId) && offered(g).length < g.min);
    if (short) return `${short.name} has too few choices on sale`;
    const empty = this.item(itemId)?.parts.find(p => !this.partItems(p).length);
    return empty && `${empty.name} has nothing on sale`;
  }
  canSell = (itemId: string): boolean => !!this.item(itemId)?.available && !this.blocked(itemId);
  partItems = (p: ComboPart) => p.items.filter(i => this.canSell(i.itemId));

  // What is ticked before anyone chooses: the first answer to a question that needs exactly one.
  start = (itemId: string): Pick => ({ itemId, choices: this.questions(itemId).flatMap(g => (g.min === offered(g).length ? offered(g) : g.min === 1 && g.max === 1 ? offered(g).slice(0, 1) : [])).map(c => c.id) });
  line = (itemId: string): Omit<CartLine, 'id'> => ({ ...this.start(itemId), qty: 1, note: '', parts: this.item(itemId)!.parts.map(p => ({ partId: p.id, ...this.start(this.partItems(p)[0]!.itemId) })) });
  asks = (itemId: string): boolean => this.questions(itemId).length > 0 || this.item(itemId)!.parts.some(p => { const one = only(this.partItems(p)); return !one || this.asks(one.itemId); });

  // The first question without a proper answer, or undefined when the line can be ordered.
  private open = (pick: Pick): string | undefined => {
    if (!this.canSell(pick.itemId)) return this.item(pick.itemId)?.name ?? 'An item';
    const groups = this.groups.filter(g => g.itemIds.includes(pick.itemId));
    const wrong = groups.find(g => { const n = offered(g).filter(c => pick.choices.includes(c.id)).length; return n < g.min || n > g.max; });
    if (wrong) return wrong.name;
    return pick.choices.every(id => groups.some(g => offered(g).some(c => c.id === id))) ? undefined : this.item(pick.itemId)!.name;
  };
  unanswered(l: Omit<CartLine, 'id'>): string | undefined {
    const parts = this.item(l.itemId)?.parts ?? [];
    const bad = parts.find(p => !this.partItems(p).some(i => i.itemId === l.parts.find(x => x.partId === p.id)?.itemId));
    return this.open(l) ?? bad?.name ?? (l.parts.length !== parts.length ? this.item(l.itemId)!.name : undefined) ?? l.parts.map(this.open).find(x => x);
  }

  // The menu can change while someone is choosing: lets go of what is no longer offered.
  fit(l: Omit<CartLine, 'id'>): Omit<CartLine, 'id'> {
    const keep = (p: Pick) => p.choices.filter(id => this.questions(p.itemId).some(g => offered(g).some(c => c.id === id)));
    return { ...l, choices: keep(l), parts: (this.item(l.itemId)?.parts ?? []).map(p => {
      const items = this.partItems(p), pick = l.parts.find(x => x.partId === p.id), one = only(items);
      if (pick && items.some(i => i.itemId === pick.itemId)) return { ...pick, choices: keep(pick) };
      return { partId: p.id, ...(one ? this.start(one.itemId) : { itemId: '', choices: [] }) };
    }) };
  }

  chosen = (pick: Pick) => this.groups.filter(g => g.itemIds.includes(pick.itemId)).flatMap(g => g.choices.filter(c => pick.choices.includes(c.id)));
  extra = (itemId: string, part: CartLine['parts'][number]) => this.item(itemId)?.parts.find(p => p.id === part.partId)?.items.find(i => i.itemId === part.itemId)?.extraMinor ?? 0;
  each(l: Omit<CartLine, 'id'>): number {
    const added = (p: Pick) => this.chosen(p).reduce((s, c) => s + c.priceMinor, 0);
    return (this.item(l.itemId)?.priceMinor ?? 0) + added(l) + l.parts.reduce((s, p) => s + this.extra(l.itemId, p) + added(p), 0);
  }

  // The order lines the server would make of these, for a receipt before it has seen them.
  lines(cart: CartLine[]): OrderLine[] {
    const line = (p: Pick, id: string, base: number, qty: number, note: string, partOf: string | null): OrderLine => {
      const item = this.item(p.itemId)!, choices = this.chosen(p).map(c => ({ group: '', name: c.name, priceMinor: c.priceMinor }));
      return { id, itemId: p.itemId, name: item.name, station: item.station, qty, choices, note: note || null, partOf, unitPriceMinor: base + choices.reduce((s, c) => s + c.priceMinor, 0) };
    };
    return cart.flatMap(l => [line(l, `${l.id}`, this.item(l.itemId)!.priceMinor, l.qty, l.note, null), ...l.parts.map(p => line(p, `${l.id}.${p.partId}`, this.extra(l.itemId, p), l.qty, '', `${l.id}`))]);
  }
}
// The till goes on selling from its last copy when the connection drops.
export const loadTillMenu = async () => { const m = await withCopy<{ id: string; items: MenuItem[]; groups: OptionGroup[]; rates: Record<string, Rates> }>('menu', '/menu/till', 10_000); return new MenuCard(m.items, m.groups, m.id, m.rates); };
export const loadMenu = async () => new MenuCard(...await Promise.all([api<MenuItem[]>('GET', '/menu/items'), api<OptionGroup[]>('GET', '/menu/options')]));

const same = (a: Omit<CartLine, 'id'>, b: Omit<CartLine, 'id'>) => {
  const print = (l: Omit<CartLine, 'id'>) => JSON.stringify([l.itemId, [...l.choices].sort(), l.note, l.parts.map(p => [p.partId, p.itemId, [...p.choices].sort()])]);
  return print(a) === print(b);
};
let lastId = 0;
// Puts a line in the cart, or replaces the one with `id` (added again if a menu change took it out). Two lines that are exactly alike become one.
export function putLine(cart: CartLine[], line: Omit<CartLine, 'id'>, id?: number): CartLine[] {
  const twin = cart.find(l => l.id !== id && same(l, line) && l.qty + line.qty <= 99);
  if (twin) return cart.filter(l => l.id !== id).map(l => (l === twin ? { ...l, qty: l.qty + line.qty } : l));
  return !cart.some(l => l.id === id) ? [...cart, { ...line, id: id ?? ++lastId }] : cart.map(l => (l.id === id ? { ...line, id } : l));
}

// An order's lines with the parts of each combo under it, and its full price.
export const nest = (lines: OrderLine[]) => lines.filter(l => !l.partOf).map(l => {
  const parts = lines.filter(p => p.partOf === l.id);
  return { ...l, parts, totalMinor: l.qty * parts.reduce((s, p) => s + p.unitPriceMinor, l.unitPriceMinor) };
});
