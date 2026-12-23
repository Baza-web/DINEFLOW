// Questions asked about a dish (option groups), combos, and turning what the till sends into priced
// order lines. The menu items themselves are in restaurant-pg.ts.
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Rates } from './charges.ts';
import { withTenant, type Db } from './db.ts';
import * as F from './foundation.ts';

type Ctx = { user: F.PgUser; tenantId: string };
export interface Use { ingredientId: string; qty: number }
export interface Choice { id: string; name: string; priceMinor: number; available: boolean; uses: Use[] }
export interface Group { id: string; name: string; min: number; max: number; choices: Choice[]; itemIds: string[] }
export interface Part { id: string; name: string; items: { itemId: string; extraMinor: number }[] }
export interface GroupInput { name: string; min: number; max: number; choices: { id?: string; name: string; priceMinor: number; available?: boolean; uses?: Use[] }[]; itemIds: string[] }
export type PartInput = Omit<Part, 'id'> & { id?: string };

// Questions that must be answered come first.
async function groupsOf(client: pg.PoolClient, where = 'true', args: unknown[] = []): Promise<Group[]> {
  const groups = (await client.query(`SELECT g.id, g.name, g.min_choices, g.max_choices FROM option_groups g WHERE ${where} ORDER BY g.min_choices = 0, g.name, g.id`, args)).rows;
  const ids = [groups.map(g => g.id)];
  const choices = Map.groupBy((await client.query('SELECT * FROM option_choices WHERE group_id = ANY($1) ORDER BY position', ids)).rows, c => c.group_id as string);
  const items = Map.groupBy((await client.query('SELECT group_id, item_id FROM menu_item_options WHERE group_id = ANY($1) ORDER BY item_id', ids)).rows, i => i.group_id as string);
  return groups.map(g => ({
    id: g.id, name: g.name, min: g.min_choices, max: g.max_choices, itemIds: (items.get(g.id) ?? []).map(i => i.item_id),
    choices: (choices.get(g.id) ?? []).map(c => ({ id: c.id, name: c.name, priceMinor: Number(c.price_minor), available: c.available, uses: c.uses })),
  }));
}
export const listGroups = (pool: Db, tenantId: string) => withTenant(pool, tenantId, client => groupsOf(client));

export async function saveGroup(pool: Db, ctx: Ctx, id: string | null, input: GroupInput, mayPrice: boolean): Promise<Group | { error: 'not_found' | 'invalid_input' | 'menu_price_needs_permission' }> {
  return withTenant(pool, ctx.tenantId, async client => {
    if (id && !(await client.query('SELECT 1 FROM option_groups WHERE id = $1 FOR UPDATE', [id])).rows[0]) return { error: 'not_found' as const };
    const before = new Map((id ? (await groupsOf(client, 'g.id = $1', [id]))[0]!.choices : []).map(c => [c.id, c]));
    const given = input.choices.flatMap(c => c.id ?? []);
    if (given.some(c => !before.has(c)) || new Set(given).size !== given.length) return { error: 'invalid_input' as const };
    // Compared by name as well, so that removing a choice and adding it again does not make it free.
    const priced = (c: GroupInput['choices'][number]) => [...before.values()].filter(b => b.id === c.id || b.name.toLowerCase() === c.name.toLowerCase());
    if (!mayPrice && input.choices.some(c => (priced(c).length ? priced(c).some(b => b.priceMinor !== c.priceMinor) : c.priceMinor !== 0))) return { error: 'menu_price_needs_permission' as const };
    if (Number((await client.query('SELECT count(*) AS n FROM menu_items WHERE id = ANY($1::uuid[])', [input.itemIds])).rows[0].n) !== new Set(input.itemIds).size) return { error: 'invalid_input' as const };

    const groupId: string = id ?? (await client.query('INSERT INTO option_groups (tenant_id, name, min_choices, max_choices) VALUES ($1,$2,$3,$4) RETURNING id', [ctx.tenantId, input.name, input.min, input.max])).rows[0].id;
    if (id) await client.query('UPDATE option_groups SET name = $2, min_choices = $3, max_choices = $4 WHERE id = $1', [id, input.name, input.min, input.max]);
    await client.query('DELETE FROM option_choices WHERE group_id = $1 AND id <> ALL($2::uuid[])', [groupId, given]);
    for (const [position, c] of input.choices.entries()) {
      const old = c.id ? before.get(c.id) : undefined;
      await client.query(
        `INSERT INTO option_choices (id, tenant_id, group_id, name, price_minor, available, uses, position) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, price_minor = excluded.price_minor, available = excluded.available, uses = excluded.uses, position = excluded.position`,
        [c.id ?? randomUUID(), ctx.tenantId, groupId, c.name, c.priceMinor, c.available ?? old?.available ?? true, JSON.stringify(c.uses ?? old?.uses ?? []), position],
      );
    }
    await client.query('DELETE FROM menu_item_options WHERE group_id = $1', [groupId]);
    await client.query('INSERT INTO menu_item_options (tenant_id, item_id, group_id) SELECT $1::uuid, i, $2::uuid FROM (SELECT DISTINCT unnest($3::uuid[]) AS i) x', [ctx.tenantId, groupId, input.itemIds]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'menu.option.save', entity: 'option_group', entityId: groupId });
    return (await groupsOf(client, 'g.id = $1', [groupId]))[0]!;
  });
}

export async function removeGroup(pool: Db, ctx: Ctx, id: string): Promise<boolean> {
  return withTenant(pool, ctx.tenantId, async client => {
    if (!(await client.query('DELETE FROM option_groups WHERE id = $1', [id])).rowCount) return false;
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'menu.option.remove', entity: 'option_group', entityId: id });
    return true;
  });
}

export async function setChoiceAvailable(pool: Db, ctx: Ctx, id: string, available: boolean): Promise<boolean> {
  return withTenant(pool, ctx.tenantId, async client => {
    const r = await client.query('UPDATE option_choices SET available = $2 WHERE id = $1 RETURNING group_id', [id, available]);
    if (!r.rowCount) return false;
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'menu.option.save', entity: 'option_group', entityId: r.rows[0].group_id });
    return true;
  });
}

// ---------- Combos ----------
export async function partsOf(client: pg.PoolClient, comboIds: string[] | null): Promise<Map<string, Part[]>> {
  const parts = (await client.query('SELECT id, combo_id, name FROM combo_parts WHERE $1::uuid[] IS NULL OR combo_id = ANY($1) ORDER BY position', [comboIds])).rows;
  const items = Map.groupBy((await client.query('SELECT part_id, item_id, extra_minor FROM combo_part_items WHERE part_id = ANY($1) ORDER BY position', [parts.map(p => p.id)])).rows, i => i.part_id as string);
  const result = new Map<string, Part[]>();
  for (const p of parts) result.set(p.combo_id, [...(result.get(p.combo_id) ?? []), { id: p.id, name: p.name, items: (items.get(p.id) ?? []).map(i => ({ itemId: i.item_id, extraMinor: Number(i.extra_minor) })) }]);
  return result;
}

// Run before anything is written. Holds the items, so that two edits at once cannot put a combo
// inside a combo. NO KEY: a plain FOR UPDATE would deadlock with orders being placed for them.
export async function checkParts(client: pg.PoolClient, comboId: string | null, parts: PartInput[], mayPrice: boolean): Promise<'invalid_input' | 'combo_in_combo' | 'menu_price_needs_permission' | undefined> {
  const wanted = [...new Set(parts.flatMap(p => p.items.map(i => i.itemId)))];
  const found = await client.query('SELECT id FROM menu_items WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE', [comboId ? [...wanted, comboId] : wanted]);
  if (wanted.some(id => !found.rows.some(r => r.id === id))) return 'invalid_input';
  const nested = await client.query('SELECT 1 FROM combo_parts WHERE combo_id = ANY($1::uuid[]) UNION ALL SELECT 1 FROM combo_part_items WHERE item_id = $2::uuid LIMIT 1', [wanted.filter(id => id !== comboId), comboId]);
  if (nested.rows[0] || (comboId && wanted.includes(comboId))) return 'combo_in_combo';
  if (mayPrice) return undefined;
  const before = comboId ? (await partsOf(client, [comboId])).get(comboId) ?? [] : [];
  const extraIn = (list: Part[], itemId: string) => list.flatMap(p => p.items.filter(i => i.itemId === itemId).map(i => i.extraMinor));
  const extra = (p: PartInput, itemId: string) => extraIn(before.filter(x => x.id === p.id), itemId)[0] ?? Math.max(0, ...extraIn(before, itemId));
  return parts.some(p => p.items.some(i => i.extraMinor !== extra(p, i.itemId))) ? 'menu_price_needs_permission' : undefined;
}

export async function writeParts(client: pg.PoolClient, tenantId: string, comboId: string, parts: PartInput[]) {
  // A part keeps its id, so an order being typed in on a till stays valid.
  const known = new Set((await client.query('DELETE FROM combo_parts WHERE combo_id = $1 RETURNING id', [comboId])).rows.map(r => r.id as string));
  for (const [position, p] of parts.entries()) {
    const id = p.id && known.delete(p.id) ? p.id : randomUUID();
    await client.query('INSERT INTO combo_parts (id, tenant_id, combo_id, name, position) VALUES ($1,$2,$3,$4,$5)', [id, tenantId, comboId, p.name, position]);
    for (const [n, i] of p.items.entries()) await client.query('INSERT INTO combo_part_items (tenant_id, part_id, item_id, extra_minor, position) VALUES ($1,$2,$3,$4,$5)', [tenantId, id, i.itemId, i.extraMinor, n]);
  }
}

// ---------- Ordering ----------
export interface LineInput { itemId: string; qty: number; choices: string[]; note?: string; parts: { partId: string; itemId: string; choices: string[] }[] }
export interface TakenChoice { group: string; name: string; priceMinor: number; uses: Use[] }
export interface NewLine { itemId: string; name: string; unitPriceMinor: number; qty: number; station: string; choices: TakenChoice[]; note: string | null; parts: NewLine[] }

export interface TillItem { id: string; name: string; category: string; station: string; available: boolean; priceMinor: number; parts: Part[] }
// rates: what each outlet adds to its bills.
export interface TillMenu { items: TillItem[]; groups: Group[]; rates: Record<string, Rates> }

async function menuOf(client: pg.PoolClient, ids: string[] | null): Promise<Omit<TillMenu, 'rates'>> {
  const items = (await client.query(
    `SELECT m.id, m.name, m.category, m.station, m.available, p.price_minor FROM menu_items m
     JOIN LATERAL (SELECT price_minor FROM menu_item_prices WHERE menu_item_id = m.id ORDER BY at DESC, id DESC LIMIT 1) p ON true
     WHERE $1::uuid[] IS NULL OR m.id = ANY($1) ORDER BY m.category, m.name, m.id`, [ids])).rows;
  const parts = await partsOf(client, ids);
  return {
    items: items.map(({ price_minor, ...m }) => ({ ...m, priceMinor: Number(price_minor), parts: parts.get(m.id) ?? [] })),
    groups: await groupsOf(client, '$1::uuid[] IS NULL OR g.id IN (SELECT group_id FROM menu_item_options WHERE item_id = ANY($1))', [ids]),
  };
}

// For guests: what is on sale, without where it is made or what it uses.
export async function publicMenu(client: pg.PoolClient) {
  const { items, groups } = await menuOf(client, null);
  return {
    items: items.filter(i => i.available).map(({ station: _, ...i }) => i),
    groups: groups.map(g => ({ ...g, choices: g.choices.filter(c => c.available).map(({ uses: _, ...c }) => c) })),
  };
}
export const totalOf = (lines: NewLine[]) => lines.reduce((s, l) => s + l.qty * l.parts.reduce((t, p) => t + p.unitPriceMinor, l.unitPriceMinor), 0);

// A till that loses its connection goes on selling from this copy, so the server keeps it as well.
export async function menuForTill(pool: Db, tenantId: string): Promise<TillMenu & { id: string }> {
  return withTenant(pool, tenantId, async client => {
    const menu: TillMenu = { ...await menuOf(client, null), rates: await ratesAt(client, null) }, text = JSON.stringify(menu), hash = createHash('sha256').update(text).digest('hex');
    const find = async () => (await client.query('SELECT id, seen_at < now() - interval \'1 hour\' AS stale FROM till_menus WHERE hash = $1', [hash])).rows[0];
    let row = await find();
    if (!row) {
      await client.query('DELETE FROM till_menus WHERE seen_at < now() - make_interval(days => $1)', [SALE_DAYS + 2]);
      await client.query('INSERT INTO till_menus (tenant_id, hash, menu) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [tenantId, hash, text]);
      row = await find();
    } else if (row.stale) await client.query('UPDATE till_menus SET seen_at = now() WHERE id = $1', [row.id]);
    return { id: row.id, ...menu };
  });
}
export const ratesAt = async (client: pg.PoolClient, outletId: string | null): Promise<TillMenu['rates']> =>
  Object.fromEntries((await client.query('SELECT id, service_bp, taxes, tax_included FROM outlets WHERE $1::uuid IS NULL OR id = $1 ORDER BY id', [outletId])).rows.map(o => [o.id, { serviceBp: o.service_bp, taxes: o.taxes, taxIncluded: o.tax_included }]));
// How long a till may keep a sale before sending it.
export const SALE_DAYS = 14;
export const keptMenu = async (client: pg.PoolClient, id: string): Promise<TillMenu | undefined> => (await client.query('SELECT menu FROM till_menus WHERE id = $1', [id])).rows[0]?.menu;

// Prices always come from a menu the server made, never from the till: the one on sale now, or for a
// sale made without internet the copy that the till was given.
export async function priceLines(client: pg.PoolClient, input: LineInput[], kept?: TillMenu): Promise<NewLine[] | { error: 'invalid_item' | 'invalid_choice' }> {
  const ids = [...new Set(input.flatMap(l => [l.itemId, ...l.parts.map(p => p.itemId)]))];
  const { items, groups } = kept ?? await menuOf(client, ids);
  const menu = new Map(items.filter(m => m.available).map(m => [m.id, m]));
  if (ids.some(id => !menu.has(id))) return { error: 'invalid_item' };

  const line = (itemId: string, qty: number, chosen: string[], base: number): NewLine | undefined => {
    const item = menu.get(itemId)!, taken: TakenChoice[] = [];
    for (const g of groups.filter(x => x.itemIds.includes(itemId))) {
      const picked = g.choices.filter(c => c.available && chosen.includes(c.id));
      if (picked.length < g.min || picked.length > g.max) return undefined;
      taken.push(...picked.map(c => ({ group: g.name, name: c.name, priceMinor: c.priceMinor, uses: c.uses })));
    }
    if (taken.length !== chosen.length) return undefined;
    return { itemId, name: item.name, unitPriceMinor: base + taken.reduce((s, c) => s + c.priceMinor, 0), qty, station: item.station, choices: taken, note: null, parts: [] };
  };

  const lines: NewLine[] = [];
  for (const l of input) {
    const top = line(l.itemId, l.qty, l.choices, menu.get(l.itemId)!.priceMinor);
    const parts = menu.get(l.itemId)!.parts;
    if (!top || l.parts.length !== parts.length) return { error: 'invalid_choice' };
    for (const p of parts) {
      const pick = l.parts.find(x => x.partId === p.id);
      const offer = p.items.find(i => i.itemId === pick?.itemId);
      const part = pick && offer && line(offer.itemId, l.qty, pick.choices, offer.extraMinor);
      if (!part) return { error: 'invalid_choice' };
      top.parts.push(part);
    }
    lines.push({ ...top, note: l.note ?? null });
  }
  return lines;
}
