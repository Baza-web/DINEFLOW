-- Menu/orders/KDS/payments domain, moved off the in-memory Store onto real Postgres.
-- Ingredients/stock/recipes (inventory's own entities) and accounts/journal (finance's
-- own entities) are NOT part of this migration - they stay in-memory for now.
BEGIN;

CREATE TABLE menu_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  station text NOT NULL,
  available boolean NOT NULL DEFAULT true
);

-- Price history: a new row per price change. The latest row (by `at`, ties broken by id)
-- is the current price; historical orders snapshot unit_price_minor onto order_lines
-- directly, so a later price change never alters an existing order's total.
CREATE TABLE menu_item_prices (
  id bigserial PRIMARY KEY,
  menu_item_id uuid NOT NULL REFERENCES menu_items(id),
  price_minor bigint NOT NULL CHECK (price_minor >= 0),
  at timestamptz NOT NULL DEFAULT now()
);

-- Atomic per-tenant order numbering (1, 2, 3, ...), avoiding a race on MAX(number)+1.
CREATE TABLE order_number_seq (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  next_number bigint NOT NULL DEFAULT 1
);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  number bigint NOT NULL,
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  type text NOT NULL CHECK (type IN ('dine_in','takeaway','delivery','pickup')),
  idempotency_key text NOT NULL,
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  status text NOT NULL CHECK (status IN ('new','preparing','ready','completed','cancelled')),
  consumed boolean NOT NULL DEFAULT false,
  cost_minor bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, number)
);

CREATE TABLE order_status_history (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  status text NOT NULL,
  by uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE kds_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  order_id uuid NOT NULL REFERENCES orders(id),
  station text NOT NULL,
  status text NOT NULL CHECK (status IN ('new','preparing','ready'))
);

-- One row per order line, snapshotting name/price/station at order time. ticket_id links
-- a line to the one station ticket it was routed to (set at insert time, once the ticket
-- for that station is known) - a line belongs to exactly one ticket, so no separate
-- ticket-lines table is needed.
CREATE TABLE order_lines (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  ticket_id uuid REFERENCES kds_tickets(id),
  item_id uuid NOT NULL REFERENCES menu_items(id),
  name text NOT NULL,
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
  qty integer NOT NULL CHECK (qty > 0),
  station text NOT NULL
);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  order_id uuid NOT NULL REFERENCES orders(id),
  method text NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  status text NOT NULL CHECK (status IN ('pending','captured')),
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);

-- RLS: same forced-tenant-isolation-with-'platform'-marker pattern as 0001/0002.
-- order_lines/order_status_history have no tenant_id of their own - reached only via an
-- already tenant-scoped parent (orders/kds_tickets), same precedent as plan_modules/
-- plan_limits in 0001.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['menu_items','orders','kds_tickets','payments','order_number_seq']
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
