import type pg from 'pg';
import { autoPost } from './finance.ts';
import type { Deps } from './restaurant.ts';
import * as F from './foundation.ts';
import * as RPG from './restaurant-pg.ts';
import * as IPG from './inventory-pg.ts';
import type { Store } from './store.ts';

const MODULE = 'inventory';
const UNITS = new Set(['g', 'ml', 'each']);
const REASONS = new Set(['waste', 'damage', 'count_correction', 'staff_meal']);
const posInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const minor = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

// Deducts recipe ingredients for a kitchen-started order and snapshots its cost. Idempotent
// and race-safe: tryClaimConsumption atomically flips the order's `consumed` flag, so only
// one of two concurrent callers (the direct order-status route and the KDS ticket route can
// both trigger this) ever proceeds past this point for the same order. Each recipe line's
// own stock deduction is atomic against Postgres too (IPG.consumeIngredient locks its
// balance row), so concurrent consumption of the SAME ingredient by a different order can
// never race with this one.
export async function consumeOrder(pool: pg.Pool, store: Store, tenantId: string, orderId: string, userId: string) {
  const order = await RPG.tryClaimConsumption(pool, tenantId, orderId);
  if (!order) return;
  let total = 0;
  for (const line of order.lines) {
    const recipe = await IPG.latestRecipe(pool, tenantId, line.itemId);
    if (!recipe) continue;
    for (const r of recipe.lines) {
      const use = r.qty * line.qty;
      total += await IPG.consumeIngredient(pool, tenantId, { outletId: order.outletId, ingredientId: r.ingredientId, use, orderId: order.id, by: userId });
    }
  }
  await RPG.setOrderCost(pool, tenantId, orderId, total);
  // finance.ts's accounts/journal are still in-memory (not part of this milestone) - autoPost
  // still needs `store` for that reason, even though this module's own data is now Postgres.
  await autoPost(pool, store, tenantId, `Cost of goods for order ${orderId}`, 'consumption', `cogs:${orderId}`, userId, [['5000', 'dr', total], ['1200', 'cr', total]]);
}

export async function inventoryRoutes(d: Deps, req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, url: URL): Promise<boolean> {
  const { pool, authorize, send, readJson, str } = d;
  const route = `${req.method} ${url.pathname}`;
  const deny = (c: { status: number; error: string }) => { send(res, c.status, { error: c.error }); return true; };
  const bad = (error = 'invalid_input') => { send(res, 400, { error }); return true; };

  if (route === 'GET /ingredients') {
    const c = await authorize(req, MODULE, 'inv.ingredient.view');
    if ('error' in c) return deny(c);
    send(res, 200, await IPG.listIngredients(pool, c.tenantId));
    return true;
  }

  if (route === 'POST /ingredients') {
    const c = await authorize(req, MODULE, 'inv.ingredient.create');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const name = str(b.name);
    const unit = str(b.unit);
    if (!name || !unit || !UNITS.has(unit) || (b.reorderLevel !== undefined && !minor(b.reorderLevel))) return bad();
    const ing = await IPG.createIngredient(pool, c, { name, unit: unit as 'g' | 'ml' | 'each', reorderLevel: (b.reorderLevel as number | undefined) ?? 0 });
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
    const dup = await IPG.findMovementByIdempotencyKey(pool, c.tenantId, idem);
    if (dup) { send(res, 200, dup); return true; }
    const outlet = await outletOf(c.tenantId, b.outletId);
    const ing = await IPG.getIngredient(pool, c.tenantId, String(b.ingredientId));
    if (!outlet || !ing) return bad();

    if (isReceipt) {
      if (!posInt(b.qty) || !minor(b.totalCostMinor)) return bad();
      const m = await IPG.postReceipt(pool, c, { outletId: outlet.id, ingredientId: ing.id, qty: b.qty, totalCostMinor: b.totalCostMinor, idempotencyKey: idem });
      send(res, 201, m);
      return true;
    }

    const reason = str(b.reason);
    if (!reason || !REASONS.has(reason) || typeof b.qtyDelta !== 'number' || !Number.isSafeInteger(b.qtyDelta) || b.qtyDelta === 0) return bad();
    const m = await IPG.postAdjustment(pool, c, { outletId: outlet.id, ingredientId: ing.id, qtyDelta: b.qtyDelta, reason, idempotencyKey: idem });
    send(res, 201, m);
    return true;
  }

  if (route === 'POST /stock/transfers') {
    const c = await authorize(req, MODULE, 'inv.stock.transfer');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const idem = str(b.idempotencyKey);
    if (!idem) return bad();
    const dup = await IPG.findMovementByIdempotencyKey(pool, c.tenantId, `${idem}:out`);
    if (dup) { send(res, 200, dup); return true; }
    const from = await outletOf(c.tenantId, b.fromOutletId);
    const to = await outletOf(c.tenantId, b.toOutletId);
    const ing = await IPG.getIngredient(pool, c.tenantId, String(b.ingredientId));
    if (!from || !to || !ing || from.id === to.id || !posInt(b.qty)) return bad();
    const out = await IPG.postTransfer(pool, c, { fromOutletId: from.id, toOutletId: to.id, ingredientId: ing.id, qty: b.qty, idempotencyKeyOut: `${idem}:out`, idempotencyKeyIn: `${idem}:in` });
    if ('error' in out) return bad(out.error);
    send(res, 201, out);
    return true;
  }

  if (route === 'POST /stock/counts') {
    const c = await authorize(req, MODULE, 'inv.stock.count');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const idem = str(b.idempotencyKey);
    if (!idem) return bad();
    const dup = await IPG.findMovementByIdempotencyKey(pool, c.tenantId, idem);
    if (dup) { send(res, 200, { varianceQty: dup.qty, movement: dup }); return true; }
    const outlet = await outletOf(c.tenantId, b.outletId);
    const ing = await IPG.getIngredient(pool, c.tenantId, String(b.ingredientId));
    if (!outlet || !ing || !minor(b.countedQty)) return bad();
    const result = await IPG.postStockCount(pool, c, { outletId: outlet.id, ingredientId: ing.id, countedQty: b.countedQty, idempotencyKey: idem });
    send(res, result.movement ? 201 : 200, result);
    return true;
  }

  if (route === 'GET /stock') {
    const c = await authorize(req, MODULE, 'inv.stock.view');
    if ('error' in c) return deny(c);
    const outletId = url.searchParams.get('outletId');
    send(res, 200, await IPG.listStock(pool, c.tenantId, outletId));
    return true;
  }

  if (route === 'GET /stock/movements') {
    const c = await authorize(req, MODULE, 'inv.stock.view');
    if ('error' in c) return deny(c);
    send(res, 200, await IPG.listMovements(pool, c.tenantId));
    return true;
  }

  const rec = url.pathname.match(/^\/menu\/items\/([\w-]+)\/recipe$/);
  if (rec && (req.method === 'POST' || req.method === 'GET')) {
    const c = await authorize(req, MODULE, req.method === 'POST' ? 'inv.recipe.set' : 'inv.ingredient.view');
    if ('error' in c) return deny(c);
    const itemId = rec[1];
    if (!(await RPG.menuItemExists(pool, c.tenantId, itemId))) { send(res, 404, { error: 'not_found' }); return true; }
    if (req.method === 'GET') { send(res, 200, await IPG.listRecipeVersions(pool, c.tenantId, itemId)); return true; }
    const b = await readJson(req);
    const lines = Array.isArray(b.lines) ? (b.lines as { ingredientId?: unknown; qty?: unknown }[]) : undefined;
    if (!lines || lines.length === 0) return bad();
    const checked: { ingredientId: string; qty: number }[] = [];
    for (const l of lines) {
      if (!posInt(l?.qty) || !(await IPG.getIngredient(pool, c.tenantId, String(l?.ingredientId)))) return bad();
      checked.push({ ingredientId: String(l.ingredientId), qty: l.qty as number });
    }
    const recipe = await IPG.createRecipeVersion(pool, c, itemId, checked);
    send(res, 201, recipe);
    return true;
  }

  if (route === 'GET /reports/food-cost') {
    const c = await authorize(req, MODULE, 'report.food_cost.view');
    if ('error' in c) return deny(c);
    const orders = await RPG.consumedOrdersForFoodCost(pool, c.tenantId);
    const revenue = orders.reduce((s, o) => s + o.totalMinor, 0);
    const cost = orders.reduce((s, o) => s + o.costMinor, 0);
    const namesWithoutRecipe = new Set<string>();
    const checkedItems = new Set<string>();
    for (const o of orders) {
      for (const l of o.lines) {
        if (checkedItems.has(l.itemId)) continue;
        checkedItems.add(l.itemId);
        if (!(await IPG.hasRecipe(pool, c.tenantId, l.itemId))) namesWithoutRecipe.add(l.name);
      }
    }
    send(res, 200, {
      basis: 'actual consumption snapshots of orders started in the kitchen, at weighted-average cost',
      orders: orders.length, revenueMinor: revenue, costMinor: cost,
      grossProfitMinor: revenue - cost,
      foodCostBp: revenue ? Math.round((cost * 10000) / revenue) : null,
      itemsWithoutRecipe: [...namesWithoutRecipe],
    });
    return true;
  }

  return false;
}
