-- Procurement's own domain (suppliers, purchase orders), moved off the in-memory Store onto
-- real Postgres. Finance's own ledger (accounts, journal) is NOT part of this migration - it
-- stays in-memory for now and is now the only major business-domain module left there.
BEGIN;

CREATE TABLE suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  contact text,
  active boolean NOT NULL DEFAULT true
);

-- Atomic per-tenant PO numbering (1, 2, 3, ...), same upsert-increment pattern as
-- order_number_seq in 0004 - avoids a race on MAX(number)+1.
CREATE TABLE purchase_order_number_seq (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  next_number bigint NOT NULL DEFAULT 1
);

CREATE TABLE purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  number bigint NOT NULL,
  supplier_id uuid NOT NULL REFERENCES suppliers(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  status text NOT NULL CHECK (status IN ('draft','approved','partial','received','cancelled')),
  created_by uuid NOT NULL REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number)
);

-- One row per PO line. received_qty <= qty is enforced at the database level too (defense in
-- depth alongside the application's own over-receipt check) - it can never silently exceed
-- the ordered quantity even if a future code path forgets to check. No tenant_id/RLS of its
-- own - same precedent as order_lines/recipes in 0004/0005: reached only via a
-- purchase_order_id whose tenant ownership the caller already verified.
CREATE TABLE purchase_order_lines (
  id bigserial PRIMARY KEY,
  purchase_order_id uuid NOT NULL REFERENCES purchase_orders(id),
  ingredient_id uuid NOT NULL REFERENCES ingredients(id),
  qty bigint NOT NULL CHECK (qty > 0),
  unit_cost_minor bigint NOT NULL CHECK (unit_cost_minor >= 0),
  received_qty bigint NOT NULL DEFAULT 0 CHECK (received_qty >= 0 AND received_qty <= qty),
  UNIQUE (purchase_order_id, ingredient_id)
);

-- Tracks which receipt idempotency keys have already been processed for a given PO, so a
-- retried receive request (same key) is a no-op rather than double-receiving. A plain
-- existence table rather than a text[] column on purchase_orders, so "has this key been
-- used" is a single indexed lookup/insert rather than an array scan. No tenant_id/RLS of its
-- own - same precedent as purchase_order_lines above.
CREATE TABLE purchase_order_receipt_keys (
  purchase_order_id uuid NOT NULL REFERENCES purchase_orders(id),
  idempotency_key text NOT NULL,
  PRIMARY KEY (purchase_order_id, idempotency_key)
);

-- RLS: same forced-tenant-isolation-with-'platform'-marker pattern as every prior migration.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers','purchase_orders','purchase_order_number_seq']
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
