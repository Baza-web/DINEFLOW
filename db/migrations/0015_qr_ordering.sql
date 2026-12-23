BEGIN;
-- What a guest who scans a code can do at an outlet: nothing, read the menu, or order as well.
ALTER TABLE outlets ADD COLUMN qr_mode text NOT NULL DEFAULT 'off' CHECK (qr_mode IN ('off','menu','order'));

-- One code for each table, and one for the outlet itself (no table).
CREATE TABLE qr_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  table_id uuid REFERENCES dining_tables(id),
  code text NOT NULL UNIQUE,
  UNIQUE NULLS NOT DISTINCT (outlet_id, table_id)
);

-- What a guest asked for. It becomes an order, with its number, tickets and money, only when
-- someone at the outlet accepts it. `lines` is what the guest was shown, for whoever decides.
CREATE TABLE qr_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code_id uuid NOT NULL REFERENCES qr_codes(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  reservation_id uuid REFERENCES reservations(id), -- the party at the table when it was sent
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 60),
  guest_name text CHECK (length(guest_name) BETWEEN 1 AND 40),
  note text CHECK (length(note) <= 200),
  items jsonb NOT NULL,
  lines jsonb NOT NULL,
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','accepted','declined','cancelled')),
  reason text CHECK (length(reason) <= 100),
  order_id uuid UNIQUE REFERENCES orders(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  UNIQUE (code_id, idempotency_key),
  CHECK ((status = 'accepted') = (order_id IS NOT NULL))
);
CREATE INDEX qr_orders_waiting ON qr_orders (tenant_id, created_at) WHERE status = 'waiting';

ALTER TABLE orders ADD COLUMN guest_name text CHECK (length(guest_name) BETWEEN 1 AND 40);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['qr_codes','qr_orders']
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
