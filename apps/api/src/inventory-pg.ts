// Postgres-backed ingredients/stock-balances/movements/recipes. Mirrors the in-memory
// Store's equivalent behaviour exactly (weighted-average costing, append-only movements,
// idempotency keys, versioned recipes, stock allowed to go negative) - see inventory.ts for
// the route handlers that call into this module, and docs/ARCHITECTURE.md for what's wired
// up.
//
// Concurrency note: the in-memory version's read-modify-write on a balance (qty/valueMinor)
// was atomic for free, since Node never interleaves synchronous code between the read and
// the write. Against real Postgres, two concurrent requests touching the SAME (outlet,
// ingredient) balance - e.g. a stock receipt landing while an order is being prepared -
// run on separate connections/transactions and WOULD race without care. Every function here
// that does read-then-compute-then-write locks the balance row first with
// `SELECT ... FOR UPDATE` in the same transaction as its final UPDATE, so a second
// transaction touching the same row blocks until the first commits and then sees the
// up-to-date value - the same atomicity discipline as last milestone's tryClaimConsumption,
// applied here to stock balances instead of order.consumed.
import type pg from 'pg';
import { MINE, withTenant, type Db } from './db.ts';
import * as F from './foundation.ts';

export interface IngredientRow { id: string; tenantId: string; name: string; unit: 'g' | 'ml' | 'each'; reorderLevel: number }
export interface StockRow { outletId: string; ingredientId: string; name: string; unit: string; qty: number; valueMinor: number; lastUnitCostMinor: number; low: boolean; negative: boolean }
export interface MovementRow {
  id: string; tenantId: string; outletId: string; ingredientId: string;
  type: 'receipt' | 'consumption' | 'adjustment' | 'transfer_out' | 'transfer_in' | 'revaluation';
  reason?: string; qty: number; valueMinor: number; ref?: string; by: string; at: number; idempotencyKey?: string;
  // Set when this movement ended a spell of negative stock: how much the value on hand was restated by.
  restatedMinor?: number;
}
export interface RecipeRow { itemId: string; version: number; lines: { ingredientId: string; qty: number }[]; at: number }

const toIngredient = (r: { id: string; tenant_id: string; name: string; unit: string; reorder_level: string }): IngredientRow =>
  ({ id: r.id, tenantId: r.tenant_id, name: r.name, unit: r.unit as 'g' | 'ml' | 'each', reorderLevel: Number(r.reorder_level) });

const toMovement = (r: {
  id: string; tenant_id: string; outlet_id: string; ingredient_id: string; type: string;
  reason: string | null; qty: string; value_minor: string; ref: string | null; by: string; at: string; idempotency_key: string | null;
}): MovementRow => ({
  id: r.id, tenantId: r.tenant_id, outletId: r.outlet_id, ingredientId: r.ingredient_id, type: r.type as MovementRow['type'],
  reason: r.reason ?? undefined, qty: Number(r.qty), valueMinor: Number(r.value_minor), ref: r.ref ?? undefined,
  by: r.by, at: Number(r.at), idempotencyKey: r.idempotency_key ?? undefined,
});

const MOVEMENT_COLS = `id, tenant_id, outlet_id, ingredient_id, type, reason, qty, value_minor, ref, by, floor(extract(epoch FROM at) * 1000) AS at, idempotency_key`;

// ---------- Ingredients ----------
export async function listIngredients(pool: Db, tenantId: string): Promise<IngredientRow[]> {
  return withTenant(pool, tenantId, async client =>
    (await client.query('SELECT id, tenant_id, name, unit, reorder_level FROM ingredients ORDER BY name')).rows.map(toIngredient));
}

export async function createIngredient(pool: Db, ctx: { user: F.PgUser; tenantId: string }, input: { name: string; unit: 'g' | 'ml' | 'each'; reorderLevel: number }): Promise<IngredientRow> {
  return withTenant(pool, ctx.tenantId, async client => {
    const r = await client.query(
      'INSERT INTO ingredients (tenant_id, name, unit, reorder_level) VALUES ($1,$2,$3,$4) RETURNING id, tenant_id, name, unit, reorder_level',
      [ctx.tenantId, input.name, input.unit, input.reorderLevel],
    );
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'ingredient.create', entity: 'ingredient', entityId: r.rows[0].id });
    return toIngredient(r.rows[0]);
  });
}

export async function getIngredient(pool: Db, tenantId: string, id: string): Promise<IngredientRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT id, tenant_id, name, unit, reorder_level FROM ingredients WHERE id = $1', [id]);
    return r.rows[0] && toIngredient(r.rows[0]);
  });
}

// ---------- Stock ----------
export async function listStock(pool: Db, tenantId: string, outletId: string | null): Promise<StockRow[]> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      `SELECT b.outlet_id AS "outletId", b.ingredient_id AS "ingredientId", i.name, i.unit, b.qty, b.value_minor AS "valueMinor",
              b.last_unit_cost_minor AS "lastUnitCostMinor", i.reorder_level AS "reorderLevel"
       FROM stock_balances b JOIN ingredients i ON i.id = b.ingredient_id
       WHERE b.${MINE} AND ($1::uuid IS NULL OR b.outlet_id = $1) ORDER BY i.name`,
      [outletId],
    );
    return r.rows.map(({ reorderLevel, ...row }) => ({
      outletId: row.outletId, ingredientId: row.ingredientId, name: row.name, unit: row.unit, qty: Number(row.qty), valueMinor: Number(row.valueMinor), lastUnitCostMinor: Number(row.lastUnitCostMinor),
      low: Number(row.qty) <= Number(reorderLevel), negative: Number(row.qty) < 0,
    }));
  });
}

// Locks the (outlet, ingredient) balance row for the rest of the open transaction,
// creating it at zero first if it doesn't exist yet. Must only be called from inside an
// already-open `withTenant`/`withPlatform` transaction, immediately before computing and
// writing a new value - never read and cached across an `await` boundary that could let
// another transaction's write slip in between.
async function lockBalance(client: pg.PoolClient, outletId: string, ingredientId: string): Promise<{ qty: number; valueMinor: number; lastUnitCostMinor: number }> {
  await client.query(
    `INSERT INTO stock_balances (tenant_id, outlet_id, ingredient_id) VALUES (current_setting('app.tenant_id')::uuid, $1, $2) ON CONFLICT (outlet_id, ingredient_id) DO NOTHING`,
    [outletId, ingredientId],
  );
  const r = await client.query(
    'SELECT qty, value_minor, last_unit_cost_minor FROM stock_balances WHERE outlet_id = $1 AND ingredient_id = $2 FOR UPDATE',
    [outletId, ingredientId],
  );
  return { qty: Number(r.rows[0].qty), valueMinor: Number(r.rows[0].value_minor), lastUnitCostMinor: Number(r.rows[0].last_unit_cost_minor) };
}

async function insertMovement(
  client: pg.PoolClient,
  tenantId: string,
  m: { outletId: string; ingredientId: string; type: MovementRow['type']; reason?: string; qty: number; valueMinor: number; ref?: string; by: string; idempotencyKey?: string },
): Promise<MovementRow> {
  const r = await client.query(
    `INSERT INTO movements (tenant_id, outlet_id, ingredient_id, type, reason, qty, value_minor, ref, by, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${MOVEMENT_COLS}`,
    [tenantId, m.outletId, m.ingredientId, m.type, m.reason ?? null, m.qty, m.valueMinor, m.ref ?? null, m.by, m.idempotencyKey ?? null],
  );
  return toMovement(r.rows[0]);
}

export async function findMovementByIdempotencyKey(pool: Db, tenantId: string, key: string): Promise<MovementRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(`SELECT ${MOVEMENT_COLS} FROM movements WHERE ${MINE} AND idempotency_key = $1`, [key]);
    return r.rows[0] && toMovement(r.rows[0]);
  });
}

// The most recent `limit` movements, oldest first.
export async function listMovements(pool: Db, tenantId: string, limit: number): Promise<MovementRow[]> {
  return withTenant(pool, tenantId, async client =>
    (await client.query(`SELECT * FROM (SELECT ${MOVEMENT_COLS} FROM movements WHERE ${MINE} ORDER BY at DESC, id DESC LIMIT $1) recent ORDER BY at, id`, [limit])).rows.map(toMovement));
}

// The one place a stock balance changes, so that value_minor is always exactly the sum of the
// movements and therefore equals account 1200. `valueMinor` is given when the cost is known (goods
// arriving); otherwise the movement is valued at the average cost, or the last known cost once
// there is none left.
//
// Stock may be sold before it is booked in, which leaves quantity and value negative at an
// estimated cost. When stock next comes in, what is on hand is restated at the current cost and
// the difference is recorded as its own movement; the caller posts it to cost of goods sold.
async function changeStock(
  client: pg.PoolClient,
  ctx: { user: { id: string }; tenantId: string },
  c: { outletId: string; ingredientId: string; type: MovementRow['type']; qty: number; valueMinor?: number; reason?: string; ref?: string; idempotencyKey?: string },
): Promise<MovementRow> {
  const bal = await lockBalance(client, c.outletId, c.ingredientId);
  const average = bal.qty > 0 ? (bal.valueMinor * c.qty) / bal.qty : bal.lastUnitCostMinor * c.qty;
  const valueMinor = c.valueMinor ?? (Math.round(average) || 0);
  const unitCost = c.valueMinor === undefined ? bal.lastUnitCostMinor : c.valueMinor / c.qty;
  const qty = bal.qty + c.qty;
  const movement = await insertMovement(client, ctx.tenantId, { ...c, valueMinor, by: ctx.user.id });
  let value = bal.valueMinor + valueMinor;
  if (bal.qty < 0 && c.qty > 0) {
    const restated = Math.round(unitCost * qty) - value;
    if (restated !== 0) {
      await insertMovement(client, ctx.tenantId, { outletId: c.outletId, ingredientId: c.ingredientId, type: 'revaluation', qty: 0, valueMinor: restated, ref: movement.id, by: ctx.user.id });
      movement.restatedMinor = restated;
      value += restated;
    }
  }
  await client.query(
    'UPDATE stock_balances SET qty = $1, value_minor = $2, last_unit_cost_minor = $3 WHERE outlet_id = $4 AND ingredient_id = $5',
    [qty, value, unitCost, c.outletId, c.ingredientId],
  );
  return movement;
}

export async function postReceipt(
  pool: Db,
  ctx: { user: F.PgUser; tenantId: string },
  input: { outletId: string; ingredientId: string; qty: number; totalCostMinor: number; ref?: string; idempotencyKey: string },
): Promise<MovementRow> {
  return withTenant(pool, ctx.tenantId, async client => {
    const { totalCostMinor, ...rest } = input;
    const m = await changeStock(client, ctx, { ...rest, type: 'receipt', valueMinor: totalCostMinor });
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'stock.receipt', entity: 'ingredient', entityId: input.ingredientId });
    return m;
  });
}

export async function postAdjustment(
  pool: Db,
  ctx: { user: F.PgUser; tenantId: string },
  input: { outletId: string; ingredientId: string; qtyDelta: number; reason: string; idempotencyKey: string },
): Promise<MovementRow> {
  return withTenant(pool, ctx.tenantId, async client => {
    const { qtyDelta, ...rest } = input;
    const m = await changeStock(client, ctx, { ...rest, type: 'adjustment', qty: qtyDelta });
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'stock.adjustment', entity: 'ingredient', entityId: input.ingredientId });
    return m;
  });
}

// A count that matches is recorded too, so that a repeated request is recognised rather than
// applied again to stock that has moved on.
export async function postStockCount(
  pool: Db,
  ctx: { user: F.PgUser; tenantId: string },
  input: { outletId: string; ingredientId: string; countedQty: number; idempotencyKey: string },
): Promise<{ varianceQty: number; varianceValueMinor: number; movement: MovementRow }> {
  return withTenant(pool, ctx.tenantId, async client => {
    const { countedQty, ...rest } = input;
    const bal = await lockBalance(client, input.outletId, input.ingredientId);
    const movement = await changeStock(client, ctx, { ...rest, type: 'adjustment', reason: 'count_correction', qty: countedQty - bal.qty });
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'stock.count', entity: 'ingredient', entityId: input.ingredientId });
    return { varianceQty: movement.qty, varianceValueMinor: movement.valueMinor, movement };
  });
}

export async function postTransfer(
  pool: Db,
  ctx: { user: F.PgUser; tenantId: string },
  input: { fromOutletId: string; toOutletId: string; ingredientId: string; qty: number; idempotencyKeyOut: string; idempotencyKeyIn: string },
): Promise<{ out: MovementRow; in: MovementRow } | { error: 'insufficient_stock' }> {
  return withTenant(pool, ctx.tenantId, async client => {
    // Checked before locking, because locking creates a balance row where there was none.
    const enough = await client.query('SELECT 1 FROM stock_balances WHERE outlet_id = $1 AND ingredient_id = $2 AND qty >= $3', [input.fromOutletId, input.ingredientId, input.qty]);
    if (!enough.rows[0]) return { error: 'insufficient_stock' as const };
    // Both sides are locked in a fixed order, so transfers in opposite directions cannot deadlock.
    for (const outletId of [input.fromOutletId, input.toOutletId].sort()) await lockBalance(client, outletId, input.ingredientId);
    const src = await lockBalance(client, input.fromOutletId, input.ingredientId);
    if (src.qty < input.qty) return { error: 'insufficient_stock' as const };

    const common = { ingredientId: input.ingredientId };
    const out = await changeStock(client, ctx, { ...common, outletId: input.fromOutletId, type: 'transfer_out', qty: -input.qty, ref: input.toOutletId, idempotencyKey: input.idempotencyKeyOut });
    const arrived = await changeStock(client, ctx, { ...common, outletId: input.toOutletId, type: 'transfer_in', qty: input.qty, valueMinor: -out.valueMinor, ref: input.fromOutletId, idempotencyKey: input.idempotencyKeyIn });
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'stock.transfer', entity: 'ingredient', entityId: input.ingredientId });
    return { out, in: arrived };
  });
}

// Deducts one ingredient's worth of stock for a kitchen-started order and returns its cost. Sales
// are never blocked for lack of stock; the shortfall is reported.
export async function consumeIngredient(
  pool: Db,
  tenantId: string,
  input: { outletId: string; ingredientId: string; use: number; orderId: string; by: string },
): Promise<number> {
  return withTenant(pool, tenantId, async client => {
    const m = await changeStock(client, { user: { id: input.by }, tenantId }, { outletId: input.outletId, ingredientId: input.ingredientId, type: 'consumption', qty: -input.use, ref: input.orderId });
    return -m.valueMinor || 0;
  });
}

// What restating negative stock has added to the cost of goods sold.
export async function restatedCost(pool: Db, tenantId: string): Promise<number> {
  return withTenant(pool, tenantId, async client =>
    -Number((await client.query(`SELECT COALESCE(SUM(value_minor), 0) AS v FROM movements WHERE ${MINE} AND type = 'revaluation'`)).rows[0].v) || 0);
}

// ---------- Recipes ----------
// No tenant_id/RLS on the recipes table itself (see migration comment) - callers must
// already have verified the menu item belongs to this tenant (RPG.menuItemExists) before
// reaching these functions. Still wrapped in withTenant for interface consistency with
// every other function in this file, even though RLS has no policy to apply here.
// Current recipe lines for several menu items at once; items without a recipe are absent.
export async function latestRecipes(pool: Db, tenantId: string, menuItemIds: string[]): Promise<Map<string, { ingredientId: string; qty: number }[]>> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      'SELECT DISTINCT ON (menu_item_id) menu_item_id, lines FROM recipes WHERE menu_item_id = ANY($1) ORDER BY menu_item_id, version DESC',
      [menuItemIds],
    );
    return new Map(r.rows.map(row => [row.menu_item_id, row.lines]));
  });
}

export async function listRecipeVersions(pool: Db, tenantId: string, menuItemId: string): Promise<RecipeRow[]> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      'SELECT version, lines, floor(extract(epoch FROM at) * 1000) AS at FROM recipes WHERE menu_item_id = $1 ORDER BY version',
      [menuItemId],
    );
    return r.rows.map((row: { version: number; lines: { ingredientId: string; qty: number }[]; at: string }) => ({ itemId: menuItemId, version: row.version, lines: row.lines, at: Number(row.at) }));
  });
}

export async function createRecipeVersion(pool: Db, ctx: { user: F.PgUser; tenantId: string }, menuItemId: string, lines: { ingredientId: string; qty: number }[]): Promise<RecipeRow> {
  return withTenant(pool, ctx.tenantId, async client => {
    const cur = await client.query('SELECT COALESCE(max(version), 0) AS v FROM recipes WHERE menu_item_id = $1', [menuItemId]);
    const version = Number(cur.rows[0].v) + 1;
    const r = await client.query(
      'INSERT INTO recipes (menu_item_id, version, lines) VALUES ($1,$2,$3) RETURNING version, lines, floor(extract(epoch FROM at) * 1000) AS at',
      [menuItemId, version, JSON.stringify(lines)],
    );
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'recipe.set', entity: 'menu_item', entityId: menuItemId });
    return { itemId: menuItemId, version: r.rows[0].version, lines: r.rows[0].lines, at: Number(r.rows[0].at) };
  });
}
