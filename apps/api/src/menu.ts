import type { IncomingMessage, ServerResponse } from 'node:http';
import * as IPG from './inventory-pg.ts';
import * as MPG from './menu-pg.ts';
import type { Deps } from './restaurant.ts';
import { isMinor, isPosInt } from './validate.ts';

const list = (v: unknown, max: number): Record<string, unknown>[] | undefined => (Array.isArray(v) && v.length <= max && v.every(x => x && typeof x === 'object') ? v : undefined);
const strings = (v: unknown, max: number): string[] | undefined => (Array.isArray(v) && v.length <= max && v.every(x => typeof x === 'string') ? v : undefined);
const short = (v: string | undefined) => (v && v.length <= 40 ? v : undefined);

export function readParts(v: unknown, str: Deps['str']): MPG.PartInput[] | undefined {
  const parts = list(v, 10)?.map(p => {
    const name = short(str(p.name));
    const items = list(p.items, 50)?.map(i => ({ itemId: str(i.itemId), extraMinor: i.extraMinor ?? 0 }));
    if (!name || !items?.length || items.some(i => !i.itemId || !isMinor(i.extraMinor)) || new Set(items.map(i => i.itemId)).size !== items.length) return undefined;
    return { id: str(p.id), name, items: items as { itemId: string; extraMinor: number }[] };
  });
  return parts?.length && parts.every(p => p !== undefined) ? parts : undefined;
}

// What the till sends for one line. `qty` is checked by the caller.
export function readLine(raw: Record<string, unknown>, str: Deps['str']): Omit<MPG.LineInput, 'qty'> | undefined {
  const choices = strings(raw.choices ?? [], 50), note = str(raw.note);
  const parts = list(raw.parts ?? [], 10)?.map(p => ({ partId: str(p.partId), itemId: str(p.itemId), choices: strings(p.choices ?? [], 50) }));
  if (!choices || !parts || parts.some(p => !p.partId || !p.itemId || !p.choices) || (note && note.length > 100)) return undefined;
  return { itemId: String(raw.itemId), choices, note, parts: parts as MPG.LineInput['parts'] };
}

export async function menuRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
  const { pool, authorize, send, readJson, str } = d;
  const recipes = async () => !('error' in await authorize(req, 'inventory', 'inv.ingredient.view'));
  // Recipes are not for everyone who can sell.
  const shown = async (groups: MPG.Group[]) => (await recipes() ? groups : groups.map(g => ({ ...g, choices: g.choices.map(({ uses: _, ...rest }) => rest) })));
  if (req.method === 'GET' && pathname === '/menu/till') {
    const c = await authorize(req, 'pos', 'menu.item.view');
    if ('error' in c) { send(res, c.status, { error: c.error }); return true; }
    const menu = await MPG.menuForTill(pool, c.tenantId);
    send(res, 200, { ...menu, groups: await shown(menu.groups) });
    return true;
  }
  const m = pathname.match(/^\/menu\/(?:options(?:\/([\w-]+)(\/remove)?)?|choices\/([\w-]+))$/);
  if (!m) return false;
  const [, id, remove, choiceId] = m;
  const reply = (status: number, body: unknown) => { send(res, status, body); return true; };
  const allowed = async (module: string, permission: string) => !('error' in await authorize(req, module, permission));

  if (req.method === 'GET' && !id && !choiceId) {
    const c = await authorize(req, 'pos', 'menu.item.view');
    if ('error' in c) return reply(c.status, { error: c.error });
    return reply(200, await shown(await MPG.listGroups(pool, c.tenantId)));
  }
  if (req.method !== 'POST') return false;
  const c = await authorize(req, 'pos', 'menu.item.update');
  if ('error' in c) return reply(c.status, { error: c.error });

  if (remove) return (await MPG.removeGroup(pool, c, id!)) ? reply(200, { ok: true }) : reply(404, { error: 'not_found' });

  const b = await readJson(req);
  if (choiceId) {
    if (typeof b.available !== 'boolean') return reply(400, { error: 'invalid_input' });
    return (await MPG.setChoiceAvailable(pool, c, choiceId, b.available)) ? reply(200, { ok: true }) : reply(404, { error: 'not_found' });
  }

  const name = short(str(b.name)), itemIds = strings(b.itemIds, 1000), raw = list(b.choices, 50);
  const { min, max } = b;
  if (!name || !itemIds || !raw?.length || !isMinor(min) || !isPosInt(max) || min > max || min > raw.length || max > 50) return reply(400, { error: 'invalid_input' });
  const choices: MPG.GroupInput['choices'] = [];
  const ingredients = new Set<string>();
  for (const r of raw) {
    const choice = short(str(r.name)), priceMinor = r.priceMinor ?? 0;
    const uses = r.uses === undefined ? undefined : list(r.uses, 30);
    if (!choice || !isMinor(priceMinor) || (r.available !== undefined && typeof r.available !== 'boolean') || (r.uses !== undefined && !uses)) return reply(400, { error: 'invalid_input' });
    if (uses?.some(u => typeof u.ingredientId !== 'string' || !Number.isSafeInteger(u.qty) || u.qty === 0) || new Set(uses?.map(u => u.ingredientId)).size !== (uses?.length ?? 0)) return reply(400, { error: 'invalid_input' });
    uses?.forEach(u => ingredients.add(u.ingredientId as string));
    choices.push({ id: str(r.id), name: choice, priceMinor, available: r.available, uses: uses?.map(u => ({ ingredientId: u.ingredientId as string, qty: u.qty as number })) });
  }
  if (new Set(choices.map(x => x.name.toLowerCase())).size !== choices.length) return reply(400, { error: 'duplicate_choice' });
  if (choices.some(x => x.uses) && !(await allowed('inventory', 'inv.recipe.set'))) return reply(403, { error: 'forbidden' });
  for (const i of ingredients) if (!(await IPG.getIngredient(pool, c.tenantId, i))) return reply(400, { error: 'invalid_input' });

  const saved = await MPG.saveGroup(pool, c, id ?? null, { name, min, max, choices, itemIds }, await allowed('pos', 'menu.item.price'));
  if ('error' in saved) return reply({ not_found: 404, invalid_input: 400, menu_price_needs_permission: 403 }[saved.error], saved);
  return reply(id ? 200 : 201, (await shown([saved]))[0]!);
}
