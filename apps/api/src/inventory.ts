import { withTenant, type Db } from './db.ts';
import { autoPost } from './finance.ts';
import type { Deps } from './restaurant.ts';
import * as F from './foundation.ts';
import * as RPG from './restaurant-pg.ts';
import * as IPG from './inventory-pg.ts';
import { isMinor as minor, isPosInt as posInt } from './validate.ts';

const MODULE = 'inventory';
const UNITS = new Set(['g', 'ml', 'each']);
const REASONS = new Set(['waste', 'damage', 'count_correction', 'staff_meal', 'returned']);
const PAID_FROM: Record<string, string> = { cash: '1000', bank: '1020' };

// Deducts recipe ingredients for a kitchen-started order and snapshots its cost, all in the
// caller's transaction. tryClaimConsumption flips the order's `consumed` flag first, so this can
// only ever take effect once per order. Ingredients are combined and taken in a fixed order so
// that two orders sharing ingredients cannot deadlock on each other's stock rows.
export async function consumeOrder(db: Db, tenantId: string, orderId: string, userId: string) {
  const order = await RPG.tryClaimConsumption(db, tenantId, orderId);
  if (!order) return;
  const recipes = await IPG.latestRecipes(db, tenantId, order.lines.map(l => l.itemId));
  const needed = new Map<string, number>();
  // "No cheese" cannot take out more than the recipe puts in.
  const portion = (line: (typeof order.lines)[number], from = new Map<string, number>()) => {
    for (const r of [...(recipes.get(line.itemId) ?? []), ...line.uses]) from.set(r.ingredientId, (from.get(r.ingredientId) ?? 0) + r.qty);
    return new Map([...from].filter(([, qty]) => qty > 0));
  };
  for (const line of order.lines.filter(l => !l.partOf)) {
    // A choice about a whole combo adds to, or leaves out of, what its parts use together.
    const parts = new Map<string, number>();
    for (const p of order.lines.filter(l => l.partOf === line.id)) for (const [id, qty] of portion(p)) parts.set(id, (parts.get(id) ?? 0) + qty);
    for (const [id, qty] of portion(line, parts)) needed.set(id, (needed.get(id) ?? 0) + qty * line.qty);
  }
  let total = 0;
  for (const [ingredientId, use] of [...needed].sort(([a], [b]) => (a < b ? -1 : 1))) {
    total += await IPG.consumeIngredient(db, tenantId, { outletId: order.outletId, ingredientId, use, orderId, by: userId });
  }
  await RPG.setOrderCost(db, tenantId, orderId, total);
  await autoPost(db, tenantId, `Cost of goods for order #${order.number}`, 'consumption', `cogs:${orderId}`, userId, [['5000', 'dr', total], ['1200', 'cr', total]]);
}

// Stock lost (or found) by waste, damage or a count moves value between inventory and expense.
const postVariance = (db: Db, tenantId: string, m: IPG.MovementRow, name: string, by: string) => {
  const amount = Math.abs(m.valueMinor);
  // Goods sent back are paid for by the supplier's credit, which goes to the same account.
  const lost = m.reason === 'returned' ? '5050' : '5100';
  const [dr, cr] = m.valueMinor < 0 ? [lost, '1200'] : ['1200', lost];
  return autoPost(db, tenantId, `Stock ${(m.reason ?? 'adjustment').replaceAll('_', ' ')}: ${name}`, 'stock_adjustment', `movement:${m.id}`, by, [[dr, 'dr', amount], [cr, 'cr', amount]]);
};

// See changeStock: replenishing stock that had gone negative corrects the cost already charged.
export const postRestatement = (db: Db, tenantId: string, m: IPG.MovementRow, by: string) => {
  const diff = m.restatedMinor ?? 0;
  return autoPost(db, tenantId, 'Cost correction for stock used before it was booked in', 'stock_restatement', `restated:${m.id}`, by,
    diff < 0 ? [['5000', 'dr', -diff], ['1200', 'cr', -diff]] : [['1200', 'dr', diff], ['5000', 'cr', diff]]);
};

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
      const { qty, totalCostMinor } = b;
      if (!posInt(qty) || !minor(totalCostMinor)) return bad();
      // Without a purchase order: paid on the spot, or left owing until an entry clears it.
      if (b.paidFrom !== undefined && !Object.hasOwn(PAID_FROM, String(b.paidFrom))) return bad();
      if (b.fromDrawer !== undefined && (typeof b.fromDrawer !== 'boolean' || b.paidFrom !== 'cash')) return bad();
      const fromDrawer = b.fromDrawer as boolean | undefined;
      const credit = b.paidFrom === undefined ? '2100' : PAID_FROM[String(b.paidFrom)];
      const m = await withTenant(pool, c.tenantId, async tx => {
        if (b.paidFrom === 'cash') {
          const refused = await RPG.payFromDrawer(tx, c, { outletId: outlet.id, kind: 'stock', amountMinor: totalCostMinor, reason: ing.name, fromDrawer });
          if (refused) return refused;
        }
        const receipt = await IPG.postReceipt(tx, c, { outletId: outlet.id, ingredientId: ing.id, qty, totalCostMinor, idempotencyKey: idem });
        await autoPost(tx, c.tenantId, `Stock received: ${ing.name}`, 'stock_receipt', `movement:${receipt.id}`, c.user.id, [['1200', 'dr', totalCostMinor], [credit, 'cr', totalCostMinor]]);
        await postRestatement(tx, c.tenantId, receipt, c.user.id);
        return receipt;
      });
      if ('error' in m) { send(res, 409, m); return true; }
      send(res, 201, m);
      return true;
    }

    const reason = str(b.reason);
    const { qtyDelta } = b;
    if (!reason || !REASONS.has(reason) || typeof qtyDelta !== 'number' || !Number.isSafeInteger(qtyDelta) || qtyDelta === 0) return bad();
    const m = await withTenant(pool, c.tenantId, async tx => {
      const adjustment = await IPG.postAdjustment(tx, c, { outletId: outlet.id, ingredientId: ing.id, qtyDelta, reason, idempotencyKey: idem });
      await postVariance(tx, c.tenantId, adjustment, ing.name, c.user.id);
      await postRestatement(tx, c.tenantId, adjustment, c.user.id);
      return adjustment;
    });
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
    const { qty } = b;
    const moved = await withTenant(pool, c.tenantId, async tx => {
      const r = await IPG.postTransfer(tx, c, { fromOutletId: from.id, toOutletId: to.id, ingredientId: ing.id, qty, idempotencyKeyOut: `${idem}:out`, idempotencyKeyIn: `${idem}:in` });
      if (!('error' in r)) await postRestatement(tx, c.tenantId, r.in, c.user.id);
      return r;
    });
    if ('error' in moved) return bad(moved.error);
    send(res, 201, moved.out);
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
    const { countedQty } = b;
    if (!outlet || !ing || !minor(countedQty)) return bad();
    const result = await withTenant(pool, c.tenantId, async tx => {
      const count = await IPG.postStockCount(tx, c, { outletId: outlet.id, ingredientId: ing.id, countedQty, idempotencyKey: idem });
      await postVariance(tx, c.tenantId, count.movement, ing.name, c.user.id);
      await postRestatement(tx, c.tenantId, count.movement, c.user.id);
      return count;
    });
    send(res, 201, result);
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
    send(res, 200, await IPG.listMovements(pool, c.tenantId, 500));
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
    const revenue = orders.reduce((s, o) => s + o.netMinor, 0);
    const cost = orders.reduce((s, o) => s + o.costMinor, 0) + await IPG.restatedCost(pool, c.tenantId);
    const names = new Map(orders.flatMap(o => o.lines.map(l => [l.itemId, l.name] as const)));
    const recipes = await IPG.latestRecipes(pool, c.tenantId, [...names.keys()]);
    const itemsWithoutRecipe = [...names].filter(([id]) => !recipes.has(id)).map(([, name]) => name);
    send(res, 200, {
      basis: 'orders started in the kitchen and not cancelled, less refunds, at weighted-average ingredient cost',
      orders: orders.length, revenueMinor: revenue, costMinor: cost,
      grossProfitMinor: revenue - cost,
      foodCostBp: revenue ? Math.round((cost * 10000) / revenue) : null,
      itemsWithoutRecipe,
    });
    return true;
  }

  return false;
}
