import type pg from 'pg';
import { autoPost } from './finance.ts';
import type { Deps } from './restaurant.ts';
import * as F from './foundation.ts';
import * as RPG from './restaurant-pg.ts';
import type { Movement, Store } from './store.ts';

const MODULE = 'inventory';
const UNITS = new Set(['g', 'ml', 'each']);
const REASONS = new Set(['waste', 'damage', 'count_correction', 'staff_meal']);
const posInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const minor = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const key = (outletId: string, ingredientId: string) => `${outletId}|${ingredientId}`;

export function balance(store: Store, tenantId: string, outletId: string, ingredientId: string) {
  const k = key(outletId, ingredientId);
  let b = store.balances.get(k);
  if (!b) { b = { tenantId, outletId, ingredientId, qty: 0, valueMinor: 0, lastUnitCostMinor: 0 }; store.balances.set(k, b); }
  return b;
}

// Movements are append-only; corrections are new movements.
export function record(store: Store, m: Omit<Movement, 'id' | 'at'>) {
  const entry = Object.freeze({ ...m, id: store.id('mv'), at: Date.now() });
  store.movements.push(entry);
  return entry;
}

export function postReceipt(store: Store, r: { tenantId: string; outletId: string; ingredientId: string; qty: number; totalCostMinor: number; by: string; ref?: string; idempotencyKey?: string }) {
  const bal = balance(store, r.tenantId, r.outletId, r.ingredientId);
  bal.qty += r.qty;
  bal.valueMinor += r.totalCostMinor;
  bal.lastUnitCostMinor = Math.round(r.totalCostMinor / r.qty);
  return record(store, { tenantId: r.tenantId, outletId: r.outletId, ingredientId: r.ingredientId, type: 'receipt', qty: r.qty, valueMinor: r.totalCostMinor, ref: r.ref, by: r.by, idempotencyKey: r.idempotencyKey });
}

export const currentRecipe = (store: Store, itemId: string) => store.recipes.get(itemId)?.at(-1);

// Deducts recipe ingredients for a kitchen-started order and snapshots its cost. Idempotent
// and race-safe: tryClaimConsumption atomically flips the order's `consumed` flag, so only
// one of two concurrent callers (the direct order-status route and the KDS ticket route can
// both trigger this) ever proceeds past this point for the same order.
export async function consumeOrder(pool: pg.Pool, store: Store, tenantId: string, orderId: string, userId: string) {
  const order = await RPG.tryClaimConsumption(pool, tenantId, orderId);
  if (!order) return;
  let total = 0;
  for (const line of order.lines) {
    const recipe = currentRecipe(store, line.itemId);
    if (!recipe) continue;
    for (const r of recipe.lines) {
      const use = r.qty * line.qty;
      const b = balance(store, tenantId, order.outletId, r.ingredientId);
      const unit = b.qty > 0 ? b.valueMinor / b.qty : b.lastUnitCostMinor;
      const cost = Math.round(unit * use);
      b.qty -= use; // may go negative: sales are never blocked, the shortfall is reported
      b.valueMinor = b.qty > 0 ? Math.max(0, b.valueMinor - cost) : 0;
      total += cost;
      record(store, { tenantId, outletId: order.outletId, ingredientId: r.ingredientId, type: 'consumption', qty: -use, valueMinor: -cost, ref: order.id, by: userId });
    }
  }
  await RPG.setOrderCost(pool, tenantId, orderId, total);
  await autoPost(pool, store, tenantId, `Cost of goods for order ${orderId}`, 'consumption', `cogs:${orderId}`, userId, [['5000', 'dr', total], ['1200', 'cr', total]]);
}

export async function inventoryRoutes(d: Deps, req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, url: URL): Promise<boolean> {
  const { store, pool, authorize, send, readJson, str } = d;
  const route = `${req.method} ${url.pathname}`;
  const deny = (c: { status: number; error: string }) => { send(res, c.status, { error: c.error }); return true; };
  const bad = (error = 'invalid_input') => { send(res, 400, { error }); return true; };

  if (route === 'GET /ingredients') {
    const c = await authorize(req, MODULE, 'inv.ingredient.view');
    if ('error' in c) return deny(c);
    send(res, 200, store.scoped(store.ingredients, c.tenantId));
    return true;
  }

  if (route === 'POST /ingredients') {
    const c = await authorize(req, MODULE, 'inv.ingredient.create');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const name = str(b.name);
    const unit = str(b.unit);
    if (!name || !unit || !UNITS.has(unit) || (b.reorderLevel !== undefined && !minor(b.reorderLevel))) return bad();
    const ing = { id: store.id('ing'), tenantId: c.tenantId, name, unit: unit as 'g' | 'ml' | 'each', reorderLevel: (b.reorderLevel as number | undefined) ?? 0 };
    store.ingredients.set(ing.id, ing);
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'ingredient.create', entity: 'ingredient', entityId: ing.id });
    send(res, 201, ing);
    return true;
  }

  const outletOf = (tenantId: string, v: unknown) => F.getOutlet(pool, tenantId, String(v));

  if (route === 'POST /stock/receipts' || route === 'POST /stock/adjustments') {
    const isReceipt = route.endsWith('receipts');
    const c = await authorize(req, MODULE, isReceipt ? 'inv.stock.receive' : 'inv.stock.adjust');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const idem = str(b.idempotencyKey);
    if (!idem) return bad();
    const dup = store.movements.find(m => m.tenantId === c.tenantId && m.idempotencyKey === idem);
    if (dup) { send(res, 200, dup); return true; }
    const outlet = await outletOf(c.tenantId, b.outletId);
    const ing = store.scopedGet(store.ingredients, c.tenantId, String(b.ingredientId));
    if (!outlet || !ing) return bad();
    const bal = balance(store, c.tenantId, outlet.id, ing.id);

    if (isReceipt) {
      if (!posInt(b.qty) || !minor(b.totalCostMinor)) return bad();
      bal.qty += b.qty;
      bal.valueMinor += b.totalCostMinor;
      bal.lastUnitCostMinor = Math.round(b.totalCostMinor / b.qty);
      const m = record(store, { tenantId: c.tenantId, outletId: outlet.id, ingredientId: ing.id, type: 'receipt', qty: b.qty, valueMinor: b.totalCostMinor, by: c.user.id, idempotencyKey: idem });
      store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'stock.receipt', entity: 'ingredient', entityId: ing.id });
      send(res, 201, m);
      return true;
    }

    const reason = str(b.reason);
    if (!reason || !REASONS.has(reason) || typeof b.qtyDelta !== 'number' || !Number.isSafeInteger(b.qtyDelta) || b.qtyDelta === 0) return bad();
    const unit = bal.qty > 0 ? bal.valueMinor / bal.qty : bal.lastUnitCostMinor;
    const value = Math.round(unit * b.qtyDelta);
    bal.qty += b.qtyDelta;
    bal.valueMinor = bal.qty > 0 ? Math.max(0, bal.valueMinor + value) : 0;
    const m = record(store, { tenantId: c.tenantId, outletId: outlet.id, ingredientId: ing.id, type: 'adjustment', reason, qty: b.qtyDelta, valueMinor: value, by: c.user.id, idempotencyKey: idem });
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'stock.adjustment', entity: 'ingredient', entityId: ing.id });
    send(res, 201, m);
    return true;
  }

  if (route === 'POST /stock/transfers') {
    const c = await authorize(req, MODULE, 'inv.stock.transfer');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const idem = str(b.idempotencyKey);
    if (!idem) return bad();
    const dup = store.movements.find(m => m.tenantId === c.tenantId && m.idempotencyKey === `${idem}:out`);
    if (dup) { send(res, 200, dup); return true; }
    const from = await outletOf(c.tenantId, b.fromOutletId);
    const to = await outletOf(c.tenantId, b.toOutletId);
    const ing = store.scopedGet(store.ingredients, c.tenantId, String(b.ingredientId));
    if (!from || !to || !ing || from.id === to.id || !posInt(b.qty)) return bad();
    const src = balance(store, c.tenantId, from.id, ing.id);
    if (src.qty < b.qty) return bad('insufficient_stock');
    const value = Math.round((src.valueMinor * b.qty) / src.qty);
    src.qty -= b.qty;
    src.valueMinor -= value;
    const dst = balance(store, c.tenantId, to.id, ing.id);
    dst.qty += b.qty;
    dst.valueMinor += value;
    dst.lastUnitCostMinor = Math.round(value / b.qty);
    const out = record(store, { tenantId: c.tenantId, outletId: from.id, ingredientId: ing.id, type: 'transfer_out', qty: -b.qty, valueMinor: -value, ref: to.id, by: c.user.id, idempotencyKey: `${idem}:out` });
    record(store, { tenantId: c.tenantId, outletId: to.id, ingredientId: ing.id, type: 'transfer_in', qty: b.qty, valueMinor: value, ref: from.id, by: c.user.id, idempotencyKey: `${idem}:in` });
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'stock.transfer', entity: 'ingredient', entityId: ing.id });
    send(res, 201, out);
    return true;
  }

  if (route === 'POST /stock/counts') {
    const c = await authorize(req, MODULE, 'inv.stock.count');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const idem = str(b.idempotencyKey);
    if (!idem) return bad();
    const dup = store.movements.find(m => m.tenantId === c.tenantId && m.idempotencyKey === idem);
    if (dup) { send(res, 200, { varianceQty: dup.qty, movement: dup }); return true; }
    const outlet = await outletOf(c.tenantId, b.outletId);
    const ing = store.scopedGet(store.ingredients, c.tenantId, String(b.ingredientId));
    if (!outlet || !ing || !minor(b.countedQty)) return bad();
    const bal = balance(store, c.tenantId, outlet.id, ing.id);
    const variance = b.countedQty - bal.qty;
    if (variance === 0) { send(res, 200, { varianceQty: 0, varianceValueMinor: 0 }); return true; }
    const unit = bal.qty > 0 ? bal.valueMinor / bal.qty : bal.lastUnitCostMinor;
    const value = Math.round(unit * variance);
    bal.qty = b.countedQty;
    bal.valueMinor = bal.qty > 0 ? Math.max(0, bal.valueMinor + value) : 0;
    const m = record(store, { tenantId: c.tenantId, outletId: outlet.id, ingredientId: ing.id, type: 'adjustment', reason: 'count_correction', qty: variance, valueMinor: value, by: c.user.id, idempotencyKey: idem });
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'stock.count', entity: 'ingredient', entityId: ing.id });
    send(res, 201, { varianceQty: variance, varianceValueMinor: value, movement: m });
    return true;
  }

  if (route === 'GET /stock') {
    const c = await authorize(req, MODULE, 'inv.stock.view');
    if ('error' in c) return deny(c);
    const outletId = url.searchParams.get('outletId');
    const rows = [...store.balances.values()].filter(b => b.tenantId === c.tenantId && (!outletId || b.outletId === outletId)).map(b => {
      const ing = store.ingredients.get(b.ingredientId)!;
      return { ...b, name: ing.name, unit: ing.unit, reorderLevel: ing.reorderLevel, low: b.qty <= ing.reorderLevel, negative: b.qty < 0 };
    });
    send(res, 200, rows);
    return true;
  }

  if (route === 'GET /stock/movements') {
    const c = await authorize(req, MODULE, 'inv.stock.view');
    if ('error' in c) return deny(c);
    send(res, 200, store.movements.filter(m => m.tenantId === c.tenantId));
    return true;
  }

  const rec = url.pathname.match(/^\/menu\/items\/([\w-]+)\/recipe$/);
  if (rec && (req.method === 'POST' || req.method === 'GET')) {
    const c = await authorize(req, MODULE, req.method === 'POST' ? 'inv.recipe.set' : 'inv.ingredient.view');
    if ('error' in c) return deny(c);
    const itemId = rec[1];
    if (!(await RPG.menuItemExists(pool, c.tenantId, itemId))) { send(res, 404, { error: 'not_found' }); return true; }
    if (req.method === 'GET') { send(res, 200, store.recipes.get(itemId) ?? []); return true; }
    const b = await readJson(req);
    const lines = Array.isArray(b.lines) ? (b.lines as { ingredientId?: unknown; qty?: unknown }[]) : undefined;
    if (!lines || lines.length === 0 || lines.some(l => !posInt(l?.qty) || !store.scopedGet(store.ingredients, c.tenantId, String(l?.ingredientId)))) return bad();
    const versions = store.recipes.get(itemId) ?? [];
    const recipe = { itemId, version: versions.length + 1, lines: lines.map(l => ({ ingredientId: String(l.ingredientId), qty: l.qty as number })), at: Date.now() };
    store.recipes.set(itemId, [...versions, recipe]); // earlier versions are kept
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'recipe.set', entity: 'menu_item', entityId: itemId });
    send(res, 201, recipe);
    return true;
  }

  if (route === 'GET /reports/food-cost') {
    const c = await authorize(req, MODULE, 'report.food_cost.view');
    if ('error' in c) return deny(c);
    const orders = await RPG.consumedOrdersForFoodCost(pool, c.tenantId);
    const revenue = orders.reduce((s, o) => s + o.totalMinor, 0);
    const cost = orders.reduce((s, o) => s + o.costMinor, 0);
    const missingRecipes = [...new Set(orders.flatMap(o => o.lines).filter(l => !currentRecipe(store, l.itemId)).map(l => l.name))];
    send(res, 200, {
      basis: 'actual consumption snapshots of orders started in the kitchen, at weighted-average cost',
      orders: orders.length, revenueMinor: revenue, costMinor: cost,
      grossProfitMinor: revenue - cost,
      foodCostBp: revenue ? Math.round((cost * 10000) / revenue) : null,
      itemsWithoutRecipe: missingRecipes,
    });
    return true;
  }

  return false;
}
