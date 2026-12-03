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
import { withTenant } from './db.ts';
import * as F from './foundation.ts';

export interface IngredientRow { id: string; tenantId: string; name: string; unit: 'g' | 'ml' | 'each'; reorderLevel: number }
export interface StockRow { outletId: string; ingredientId: string; name: string; unit: string; qty: number; valueMinor: number; lastUnitCostMinor: number; low: boolean; negative: boolean }
export interface MovementRow {
  id: string; tenantId: string; outletId: string; ingredientId: string;
  type: 'receipt' | 'consumption' | 'adjustment' | 'transfer_out' | 'transfer_in';
  reason?: string; qty: number; valueMinor: number; ref?: string; by: string; at: number; idempotencyKey?: string;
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
export async function listIngredients(pool: pg.Pool, tenantId: string): Promise<IngredientRow[]> {
  return withTenant(pool, tenantId, async client =>
    (await client.query('SELECT id, tenant_id, name, unit, reorder_level FROM ingredients ORDER BY name')).rows.map(toIngredient));
}

export async function createIngredient(pool: pg.Pool, ctx: { user: F.PgUser; tenantId: string }, input: { name: string; unit: 'g' | 'ml' | 'each'; reorderLevel: number }): Promise<IngredientRow> {
  return withTenant(pool, ctx.tenantId, async client => {
    const r = await client.query(
      'INSERT INTO ingredients (tenant_id, name, unit, reorder_level) VALUES ($1,$2,$3,$4) RETURNING id, tenant_id, name, unit, reorder_level',
      [ctx.tenantId, input.name, input.unit, input.reorderLevel],
    );
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'ingredient.create', entity: 'ingredient', entityId: r.rows[0].id });
    return toIngredient(r.rows[0]);
  });
}

export async function getIngredient(pool: pg.Pool, tenantId: string, id: string): Promise<IngredientRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT id, tenant_id, name, unit, reorder_level FROM ingredients WHERE id = $1', [id]);
    return r.rows[0] && toIngredient(r.rows[0]);
  });
}

// ---------- Stock ----------
export async function listStock(pool: pg.Pool, tenantId: string, outletId: string | null): Promise<StockRow[]> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      `SELECT b.outlet_id AS "outletId", b.ingredient_id AS "ingredientId", i.name, i.unit, b.qty, b.value_minor AS "valueMinor",
              b.last_unit_cost_minor AS "lastUnitCostMinor", i.reorder_level AS "reorderLevel"
       FROM stock_balances b JOIN ingredients i ON i.id = b.ingredient_id
       WHERE ($1::uuid IS NULL OR b.outlet_id = $1) ORDER BY i.name`,
      [outletId],
    );
    return r.rows.map((row: { qty: string; valueMinor: string; lastUnitCostMinor: string; reorderLevel: string }) => ({
      ...row, qty: Number(row.qty), valueMinor: Number(row.valueMinor), lastUnitCostMinor: Number(row.lastUnitCostMinor),
      low: Number(row.qty) <= Number(row.reorderLevel), negative: Number(row.qty) < 0,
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

function unitCostOf(bal: { qty: number; valueMinor: number; lastUnitCostMinor: number }): number {
  return bal.qty > 0 ? bal.valueMinor / bal.qty : bal.lastUnitCostMinor;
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

export async function findMovementByIdempotencyKey(pool: pg.Pool, tenantId: string, key: string): Promise<MovementRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(`SELECT ${MOVEMENT_COLS} FROM movements WHERE idempotency_key = $1`, [key]);
    return r.rows[0] && toMovement(r.rows[0]);
  });
}

export async function listMovements(pool: pg.Pool, tenantId: string): Promise<MovementRow[]> {
  return withTenant(pool, tenantId, async client =>
    (await client.query(`SELECT ${MOVEMENT_COLS} FROM movements ORDER BY at, id`)).rows.map(toMovement));
}

// Receipt math depends only on the new movement's own qty/cost, never on the balance's
// prior state, so this is a single atomic upsert - no row lock needed.
export async function postReceipt(
  pool: pg.Pool,
  ctx: { user: F.PgUser; tenantId: string },
  input: { outletId: string; ingredientId: string; qty: number; totalCostMinor: number; ref?: string; idempotencyKey: string },
): Promise<MovementRow> {
  return withTenant(pool, ctx.tenantId, async client => {
    const lastUnitCostMinor = Math.round(input.totalCostMinor / input.qty);
    await client.query(
      `INSERT INTO stock_balances (tenant_id, outlet_id, ingredient_id, qty, value_minor, last_unit_cost_minor)
       VALUES (current_setting('app.tenant_id')::uuid, $1, $2, $3, $4, $5)
       ON CONFLICT (outlet_id, ingredient_id) DO UPDATE SET
         qty = stock_balances.qty + EXCLUDED.qty,
         value_minor = stock_balances.value_minor + EXCLUDED.value_minor,
         last_unit_cost_minor = EXCLUDED.last_unit_cost_minor`,
      [input.outletId, input.ingredientId, input.qty, input.totalCostMinor, lastUnitCostMinor],
    );
    const m = await insertMovement(client, ctx.tenantId, {
      outletId: input.outletId, ingredientId: input.ingredientId, type: 'receipt',
      qty: input.qty, valueMinor: input.totalCostMinor, ref: input.ref, by: ctx.user.id, idempotencyKey: input.idempotencyKey,
    });
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'stock.receipt', entity: 'ingredient', entityId: input.ingredientId });
    return m;
  });
}

export async function postAdjustment(
  pool: pg.Pool,
  ctx: { user: F.PgUser; tenantId: string },
  input: { outletId: string; ingredientId: string; qtyDelta: number; reason: string; idempotencyKey: string },
): Promise<MovementRow> {
  return withTenant(pool, ctx.tenantId, async client => {
    const bal = await lockBalance(client, input.outletId, input.ingredientId);
    const value = Math.round(unitCostOf(bal) * input.qtyDelta);
    const newQty = bal.qty + input.qtyDelta;
    const newValue = newQty > 0 ? Math.max(0, bal.valueMinor + value) : 0;
    await client.query('UPDATE stock_balances SET qty = $1, value_minor = $2 WHERE outlet_id = $3 AND ingredient_id = $4', [newQty, newValue, input.outletId, input.ingredientId]);
    const m = await insertMovement(client, ctx.tenantId, {
      outletId: input.outletId, ingredientId: input.ingredientId, type: 'adjustment', reason: input.reason,
      qty: input.qtyDelta, valueMinor: value, by: ctx.user.id, idempotencyKey: input.idempotencyKey,
    });
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'stock.adjustment', entity: 'ingredient', entityId: input.ingredientId });
    return m;
  });
}

export async function postStockCount(
  pool: pg.Pool,
  ctx: { user: F.PgUser; tenantId: string },
  input: { outletId: string; ingredientId: string; countedQty: number; idempotencyKey: string },
): Promise<{ varianceQty: number; varianceValueMinor: number; movement?: MovementRow }> {
  return withTenant(pool, ctx.tenantId, async client => {
    const bal = await lockBalance(client, input.outletId, input.ingredientId);
    const variance = input.countedQty - bal.qty;
    if (variance === 0) return { varianceQty: 0, varianceValueMinor: 0 };
    const value = Math.round(unitCostOf(bal) * variance);
    const newValue = input.countedQty > 0 ? Math.max(0, bal.valueMinor + value) : 0;
    await client.query('UPDATE stock_balances SET qty = $1, value_minor = $2 WHERE outlet_id = $3 AND ingredient_id = $4', [input.countedQty, newValue, input.outletId, input.ingredientId]);
    const m = await insertMovement(client, ctx.tenantId, {
      outletId: input.outletId, ingredientId: input.ingredientId, type: 'adjustment', reason: 'count_correction',
      qty: variance, valueMinor: value, by: ctx.user.id, idempotencyKey: input.idempotencyKey,
    });
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'stock.count', entity: 'ingredient', entityId: input.ingredientId });
    return { varianceQty: variance, varianceValueMinor: value, movement: m };
  });
}

export async function postTransfer(
  pool: pg.Pool,
  ctx: { user: F.PgUser; tenantId: string },
  input: { fromOutletId: string; toOutletId: string; ingredientId: string; qty: number; idempotencyKeyOut: string; idempotencyKeyIn: string },
): Promise<MovementRow | { error: 'insufficient_stock' }> {
  return withTenant(pool, ctx.tenantId, async client => {
    // Lock both sides' balance rows in a canonical order (by outlet id) regardless of
    // transfer direction, so two concurrent transfers in OPPOSITE directions between the
    // same pair of outlets can never deadlock on each other's locks.
    const [firstOutlet, secondOutlet] = [input.fromOutletId, input.toOutletId].sort();
    const firstBal = await lockBalance(client, firstOutlet, input.ingredientId);
    const secondBal = firstOutlet === secondOutlet ? firstBal : await lockBalance(client, secondOutlet, input.ingredientId);
    const src = firstOutlet === input.fromOutletId ? firstBal : secondBal;

    if (src.qty < input.qty) return { error: 'insufficient_stock' as const };
    const value = Math.round((src.valueMinor * input.qty) / src.qty);
    // Matches the in-memory version exactly: unlike adjustments/counts/consumption, a
    // transfer's source side is never clamped to >=0 and never zeroed at qty=0 - it's a
    // plain subtraction, safe because `src.qty < input.qty` above already guarantees the
    // result can't go negative (transfers, unlike sales, ARE blocked by insufficient stock).
    const srcNewQty = src.qty - input.qty;
    const srcNewValue = src.valueMinor - value;
    await client.query('UPDATE stock_balances SET qty = $1, value_minor = $2 WHERE outlet_id = $3 AND ingredient_id = $4', [srcNewQty, srcNewValue, input.fromOutletId, input.ingredientId]);

    const dstUnitCost = Math.round(value / input.qty);
    await client.query(
      `INSERT INTO stock_balances (tenant_id, outlet_id, ingredient_id, qty, value_minor, last_unit_cost_minor)
       VALUES (current_setting('app.tenant_id')::uuid, $1, $2, $3, $4, $5)
       ON CONFLICT (outlet_id, ingredient_id) DO UPDATE SET
         qty = stock_balances.qty + EXCLUDED.qty,
         value_minor = stock_balances.value_minor + EXCLUDED.value_minor,
         last_unit_cost_minor = EXCLUDED.last_unit_cost_minor`,
      [input.toOutletId, input.ingredientId, input.qty, value, dstUnitCost],
    );

    await insertMovement(client, ctx.tenantId, {
      outletId: input.toOutletId, ingredientId: input.ingredientId, type: 'transfer_in',
      qty: input.qty, valueMinor: value, ref: input.fromOutletId, by: ctx.user.id, idempotencyKey: input.idempotencyKeyIn,
    });
    const out = await insertMovement(client, ctx.tenantId, {
      outletId: input.fromOutletId, ingredientId: input.ingredientId, type: 'transfer_out',
      qty: -input.qty, valueMinor: -value, ref: input.toOutletId, by: ctx.user.id, idempotencyKey: input.idempotencyKeyOut,
    });
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'stock.transfer', entity: 'ingredient', entityId: input.ingredientId });
    return out;
  });
}

// Deducts one recipe line's worth of stock for a kitchen-started order and returns its
// cost, so the caller (inventory.ts's consumeOrder) can sum the order's total cost. Must be
// called once per (outlet, ingredient, qty) - the caller (tryClaimConsumption, from last
// milestone) already guarantees this runs at most once per order.
export async function consumeIngredient(
  pool: pg.Pool,
  tenantId: string,
  input: { outletId: string; ingredientId: string; use: number; orderId: string; by: string },
): Promise<number> {
  return withTenant(pool, tenantId, async client => {
    const bal = await lockBalance(client, input.outletId, input.ingredientId);
    const unit = unitCostOf(bal);
    const cost = Math.round(unit * input.use);
    const newQty = bal.qty - input.use; // may go negative: sales are never blocked, the shortfall is reported
    const newValue = newQty > 0 ? Math.max(0, bal.valueMinor - cost) : 0;
    await client.query('UPDATE stock_balances SET qty = $1, value_minor = $2 WHERE outlet_id = $3 AND ingredient_id = $4', [newQty, newValue, input.outletId, input.ingredientId]);
    await insertMovement(client, tenantId, {
      outletId: input.outletId, ingredientId: input.ingredientId, type: 'consumption',
      qty: -input.use, valueMinor: -cost, ref: input.orderId, by: input.by,
    });
    return cost;
  });
}

// ---------- Recipes ----------
// No tenant_id/RLS on the recipes table itself (see migration comment) - callers must
// already have verified the menu item belongs to this tenant (RPG.menuItemExists) before
// reaching these functions. Still wrapped in withTenant for interface consistency with
// every other function in this file, even though RLS has no policy to apply here.
export async function latestRecipe(pool: pg.Pool, tenantId: string, menuItemId: string): Promise<RecipeRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      'SELECT version, lines, floor(extract(epoch FROM at) * 1000) AS at FROM recipes WHERE menu_item_id = $1 ORDER BY version DESC LIMIT 1',
      [menuItemId],
    );
    return r.rows[0] && { itemId: menuItemId, version: r.rows[0].version, lines: r.rows[0].lines, at: Number(r.rows[0].at) };
  });
}

export async function listRecipeVersions(pool: pg.Pool, tenantId: string, menuItemId: string): Promise<RecipeRow[]> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      'SELECT version, lines, floor(extract(epoch FROM at) * 1000) AS at FROM recipes WHERE menu_item_id = $1 ORDER BY version',
      [menuItemId],
    );
    return r.rows.map((row: { version: number; lines: { ingredientId: string; qty: number }[]; at: string }) => ({ itemId: menuItemId, version: row.version, lines: row.lines, at: Number(row.at) }));
  });
}

export async function createRecipeVersion(pool: pg.Pool, ctx: { user: F.PgUser; tenantId: string }, menuItemId: string, lines: { ingredientId: string; qty: number }[]): Promise<RecipeRow> {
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

// For inventory.ts's food-cost report: whether this item currently has any recipe at all.
export async function hasRecipe(pool: pg.Pool, tenantId: string, menuItemId: string): Promise<boolean> {
  return (await latestRecipe(pool, tenantId, menuItemId)) !== undefined;
}
