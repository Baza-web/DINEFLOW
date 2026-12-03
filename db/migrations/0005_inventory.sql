-- Inventory's own domain (ingredients, stock balances, movements, recipes), moved off the
-- in-memory Store onto real Postgres. Procurement (suppliers, purchase orders) and finance
-- (accounts, journal) are NOT part of this migration - they stay in-memory for now.
BEGIN;

CREATE TABLE ingredients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  unit text NOT NULL CHECK (unit IN ('g','ml','each')),
  reorder_level bigint NOT NULL DEFAULT 0 CHECK (reorder_level >= 0)
);

-- One row per (outlet, ingredient). Weighted-average costing: unit cost = value_minor/qty
-- when qty>0, else last_unit_cost_minor. qty may legitimately go negative (a sale is never
-- blocked for lack of stock - the shortfall is reported, not prevented); value_minor is
-- always clamped to >=0 by the application the same way the in-memory version was.
CREATE TABLE stock_balances (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  ingredient_id uuid NOT NULL REFERENCES ingredients(id),
  qty bigint NOT NULL DEFAULT 0,
  value_minor bigint NOT NULL DEFAULT 0 CHECK (value_minor >= 0),
  last_unit_cost_minor bigint NOT NULL DEFAULT 0 CHECK (last_unit_cost_minor >= 0),
  PRIMARY KEY (outlet_id, ingredient_id)
);

-- Append-only: a row is inserted once and never updated or deleted; corrections are new
-- movements. `ref` is a loose, polymorphic reference (an order id, the other outlet's id on
-- a transfer, a purchase-order id) stored as plain text rather than a typed FK to one table,
-- since procurement's purchase orders are still in-memory with non-UUID ids at this point.
-- idempotency_key is optional (most movement types don't need one, e.g. consumption) - a
-- plain UNIQUE constraint on a nullable column is exactly right here, since Postgres treats
-- multiple NULLs as distinct and only enforces uniqueness where a key is actually supplied.
CREATE TABLE movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  ingredient_id uuid NOT NULL REFERENCES ingredients(id),
  type text NOT NULL CHECK (type IN ('receipt','consumption','adjustment','transfer_out','transfer_in')),
  reason text CHECK (reason IS NULL OR reason IN ('waste','damage','count_correction','staff_meal')),
  qty bigint NOT NULL,
  value_minor bigint NOT NULL,
  ref text,
  by uuid NOT NULL REFERENCES users(id),
  at timestamptz NOT NULL DEFAULT now(),
  idempotency_key text,
  UNIQUE (tenant_id, idempotency_key)
);

-- Versioned per menu item: every save is a NEW row, never an overwrite, so historical
-- orders' cost snapshots stay meaningful even after a recipe changes. No tenant_id/RLS of
-- its own - same precedent as order_lines/order_status_history in 0004: reached only via a
-- menu_item_id whose ownership the caller already verified in a tenant-scoped transaction
-- (RPG.menuItemExists) before ever touching this table.
CREATE TABLE recipes (
  id bigserial PRIMARY KEY,
  menu_item_id uuid NOT NULL REFERENCES menu_items(id),
  version int NOT NULL CHECK (version > 0),
  lines jsonb NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (menu_item_id, version)
);

-- RLS: same forced-tenant-isolation-with-'platform'-marker pattern as 0001/0002/0004.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ingredients','stock_balances','movements']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      $pol$CREATE POLICY tenant_isolation ON %I USING (
        CASE current_setting('app.tenant_id', true)
          WHEN 'platform' THEN true
          ELSE tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
        END
      )$pol$, t);
  END LOOP;
END $$;

COMMIT;
