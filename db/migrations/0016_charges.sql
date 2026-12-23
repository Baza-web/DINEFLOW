BEGIN;
-- Forced RLS applies to the migrating role too, so the data changes below need this.
SELECT set_config('app.tenant_id', 'platform', true);

-- What the owner says is added to bills at an outlet. Rates are in hundredths of a percent.
-- taxes: [{name, bp, onTop}]; onTop = charged on the price and the taxes listed before it.
ALTER TABLE outlets
  ADD COLUMN service_bp int NOT NULL DEFAULT 0 CHECK (service_bp BETWEEN 0 AND 10000),
  ADD COLUMN taxes jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(taxes) = 'array'),
  ADD COLUMN tax_included boolean NOT NULL DEFAULT false,
  ADD COLUMN tax_number text CHECK (length(tax_number) BETWEEN 1 AND 40);

-- An order keeps the rates it was made with. service_minor is as shown on the bill, taxes is
-- [{name, bp, onTop, minor}], and net_minor is the sale itself: without tax and service charge.
ALTER TABLE orders
  ADD COLUMN service_bp int NOT NULL DEFAULT 0 CHECK (service_bp BETWEEN 0 AND 10000),
  ADD COLUMN service_minor bigint NOT NULL DEFAULT 0 CHECK (service_minor >= 0),
  ADD COLUMN taxes jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  ADD COLUMN tax_included boolean NOT NULL DEFAULT false,
  ADD COLUMN net_minor bigint,
  DROP CONSTRAINT orders_total_is_subtotal_less_discount;
UPDATE orders SET net_minor = total_minor;
ALTER TABLE orders
  ALTER COLUMN net_minor SET NOT NULL,
  ADD CONSTRAINT orders_total_adds_up CHECK (total_minor = subtotal_minor - discount_minor + service_minor + CASE WHEN tax_included THEN 0 ELSE tax_minor END),
  ADD CONSTRAINT orders_net_adds_up CHECK (net_minor >= 0 AND net_minor + tax_minor <= total_minor);

-- How much of the money was tax and service charge. Set when a payment is received.
ALTER TABLE payments
  ADD COLUMN tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  ADD COLUMN service_minor bigint NOT NULL DEFAULT 0 CHECK (service_minor >= 0),
  ADD CONSTRAINT payments_parts_fit CHECK (tax_minor + service_minor <= amount_minor);
ALTER TABLE refunds
  ADD COLUMN tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  ADD COLUMN service_minor bigint NOT NULL DEFAULT 0 CHECK (service_minor >= 0),
  ADD CONSTRAINT refunds_parts_fit CHECK (tax_minor + service_minor <= amount_minor);

ALTER TABLE qr_orders ADD COLUMN subtotal_minor bigint;
UPDATE qr_orders SET subtotal_minor = total_minor;
ALTER TABLE qr_orders ALTER COLUMN subtotal_minor SET NOT NULL;

-- Codes the system now posts to; an account a tenant made with one of them moves aside.
UPDATE accounts a SET code = a.code || '-1' FROM (VALUES ('2400','Tax to pay over','liability'), ('4050','Service charge','revenue')) AS s(code, name, type)
WHERE a.code = s.code AND (a.name, a.type) IS DISTINCT FROM (s.name, s.type);

-- Owners made before this may set these.
INSERT INTO role_permissions (role_id, permission)
SELECT DISTINCT role_id, 'org.outlet.update' FROM role_permissions WHERE permission = 'org.outlet.create'
ON CONFLICT DO NOTHING;

COMMIT;
