BEGIN;
-- The menu exactly as a till was given it. A sale made without internet is priced from the copy the
-- till had, because that is what the customer was charged. One row for each different menu.
CREATE TABLE till_menus (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  hash text NOT NULL,
  menu jsonb NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, hash)
);
ALTER TABLE till_menus ENABLE ROW LEVEL SECURITY;
ALTER TABLE till_menus FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON till_menus USING (
  CASE current_setting('app.tenant_id', true)
    WHEN 'platform' THEN true
    ELSE tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  END
);

-- What the till called a sale made without internet, such as KT-7. The customer may hold a receipt
-- with it. Such an order's created_at is when it was sold, not when it arrived.
ALTER TABLE orders ADD COLUMN till_ref text CHECK (length(till_ref) BETWEEN 1 AND 12);

-- Set on money taken without internet: when it reached the server. created_at and captured_at are
-- when it was taken.
ALTER TABLE payments ADD COLUMN arrived_at timestamptz;

COMMIT;
