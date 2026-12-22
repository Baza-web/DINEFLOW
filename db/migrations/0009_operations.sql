-- Day-to-day operations: menu categories, order discounts/tables/notes, refunds, cashier
-- shifts, supplier invoices and payments, revocable sessions, and the indexes that reporting
-- and the per-order/per-entry lookups need.
BEGIN;

-- Forced RLS applies to the migrating role too, so the data backfills below need this.
SELECT set_config('app.tenant_id', 'platform', true);

-- ---------- Sessions ----------
-- Tokens whose session began before this moment are rejected (set on password change).
ALTER TABLE users ADD COLUMN sessions_valid_from timestamptz NOT NULL DEFAULT to_timestamp(0);

-- ---------- Menu ----------
ALTER TABLE menu_items ADD COLUMN category text NOT NULL DEFAULT 'General' CHECK (length(category) BETWEEN 1 AND 40);

-- ---------- Orders ----------
ALTER TABLE orders
  ADD COLUMN subtotal_minor bigint,
  ADD COLUMN discount_minor bigint NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  ADD COLUMN discount_reason text,
  ADD COLUMN table_label text CHECK (length(table_label) <= 20),
  ADD COLUMN note text CHECK (length(note) <= 200);
UPDATE orders SET subtotal_minor = total_minor;
ALTER TABLE orders
  ALTER COLUMN subtotal_minor SET NOT NULL,
  ADD CONSTRAINT orders_total_is_subtotal_less_discount CHECK (total_minor = subtotal_minor - discount_minor),
  ADD CONSTRAINT orders_discount_needs_reason CHECK (discount_minor = 0 OR discount_reason IS NOT NULL);

-- ---------- Cashier shifts ----------
CREATE TABLE cash_shifts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  opened_by uuid NOT NULL REFERENCES users(id),
  opened_at timestamptz NOT NULL DEFAULT now(),
  opening_float_minor bigint NOT NULL CHECK (opening_float_minor >= 0),
  closed_by uuid REFERENCES users(id),
  closed_at timestamptz,
  expected_minor bigint,
  counted_minor bigint CHECK (counted_minor >= 0),
  note text,
  CHECK ((closed_at IS NULL) = (closed_by IS NULL)
     AND (closed_at IS NULL) = (counted_minor IS NULL)
     AND (closed_at IS NULL) = (expected_minor IS NULL))
);
CREATE UNIQUE INDEX cash_shifts_one_open_per_outlet ON cash_shifts (outlet_id) WHERE closed_at IS NULL;
CREATE INDEX cash_shifts_tenant_opened ON cash_shifts (tenant_id, opened_at);

-- ---------- Payments and refunds ----------
-- captured_at is when the money was confirmed, which for card/online is later than created_at;
-- sales reports use it so they agree with the ledger entry posted at that same moment.
ALTER TABLE payments DROP CONSTRAINT payments_status_check;
ALTER TABLE payments
  ADD CONSTRAINT payments_status_check CHECK (status IN ('pending','captured','voided')),
  ADD COLUMN captured_at timestamptz,
  ADD COLUMN shift_id uuid REFERENCES cash_shifts(id);
UPDATE payments SET captured_at = created_at WHERE status = 'captured';
ALTER TABLE payments ADD CONSTRAINT payments_captured_at_matches CHECK ((status = 'captured') = (captured_at IS NOT NULL));

CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  order_id uuid NOT NULL REFERENCES orders(id),
  payment_id uuid NOT NULL REFERENCES payments(id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  reason text NOT NULL,
  shift_id uuid REFERENCES cash_shifts(id),
  by uuid NOT NULL REFERENCES users(id),
  at timestamptz NOT NULL DEFAULT now(),
  idempotency_key text NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);

-- ---------- Supplier invoices and payments ----------
-- The unique supplier + invoice number is a real control: the same bill cannot be entered twice.
CREATE TABLE supplier_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  supplier_id uuid NOT NULL REFERENCES suppliers(id),
  purchase_order_id uuid NOT NULL REFERENCES purchase_orders(id),
  invoice_number text NOT NULL,
  invoice_date date NOT NULL,
  due_date date NOT NULL CHECK (due_date >= invoice_date),
  total_minor bigint NOT NULL CHECK (total_minor > 0),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, supplier_id, invoice_number)
);
CREATE TABLE supplier_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  invoice_id uuid NOT NULL REFERENCES supplier_invoices(id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  method text NOT NULL CHECK (method IN ('cash','bank')),
  by uuid NOT NULL REFERENCES users(id),
  at timestamptz NOT NULL DEFAULT now(),
  idempotency_key text NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);

-- Money records are never edited or removed; corrections are new records.
CREATE FUNCTION money_record_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END $$ LANGUAGE plpgsql;
CREATE TRIGGER refunds_no_change BEFORE UPDATE OR DELETE ON refunds FOR EACH ROW EXECUTE FUNCTION money_record_immutable();
CREATE TRIGGER supplier_invoices_no_change BEFORE UPDATE OR DELETE ON supplier_invoices FOR EACH ROW EXECUTE FUNCTION money_record_immutable();
CREATE TRIGGER supplier_payments_no_change BEFORE UPDATE OR DELETE ON supplier_payments FOR EACH ROW EXECUTE FUNCTION money_record_immutable();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cash_shifts','refunds','supplier_invoices','supplier_payments']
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

-- ---------- Indexes ----------
-- Postgres does not index foreign keys by itself; without these every order, ticket and ledger
-- lookup scans a table shared by all tenants.
CREATE INDEX menu_item_prices_item ON menu_item_prices (menu_item_id, at);
CREATE INDEX orders_tenant_created ON orders (tenant_id, created_at);
CREATE INDEX order_lines_order ON order_lines (order_id);
CREATE INDEX order_lines_ticket ON order_lines (ticket_id);
CREATE INDEX order_status_history_order ON order_status_history (order_id);
CREATE INDEX kds_tickets_order ON kds_tickets (order_id);
CREATE INDEX kds_tickets_active ON kds_tickets (tenant_id) WHERE status <> 'ready';
CREATE INDEX payments_order ON payments (order_id);
CREATE INDEX payments_tenant_captured ON payments (tenant_id, captured_at);
CREATE INDEX payments_shift ON payments (shift_id);
CREATE INDEX refunds_order ON refunds (order_id);
CREATE INDEX refunds_payment ON refunds (payment_id);
CREATE INDEX refunds_shift ON refunds (shift_id);
CREATE INDEX refunds_tenant_at ON refunds (tenant_id, at);
CREATE INDEX stock_balances_tenant ON stock_balances (tenant_id);
CREATE INDEX movements_tenant_at ON movements (tenant_id, at);
CREATE INDEX supplier_invoices_po ON supplier_invoices (purchase_order_id);
CREATE INDEX supplier_payments_invoice ON supplier_payments (invoice_id);
CREATE INDEX journal_entries_tenant_at ON journal_entries (tenant_id, at);
CREATE INDEX journal_lines_entry ON journal_lines (journal_entry_id);
CREATE INDEX journal_lines_account ON journal_lines (account_id);
CREATE INDEX audit_log_tenant ON audit_log (tenant_id, id);
CREATE INDEX user_roles_role ON user_roles (role_id);
CREATE INDEX roles_tenant ON roles (tenant_id);

-- ---------- Permissions ----------
-- Owner permissions are copied into the role when a tenant is created, so owners created
-- before this migration need the new ones added.
INSERT INTO role_permissions (role_id, permission)
SELECT r.id, p FROM roles r CROSS JOIN unnest(ARRAY[
  'menu.item.update', 'pos.order.discount', 'pos.payment.refund', 'pos.shift.view', 'pos.shift.manage',
  'report.sales.view', 'proc.invoice.view', 'proc.invoice.create', 'proc.invoice.pay', 'iam.audit.view'
]) AS p
WHERE r.tenant_id IS NOT NULL AND r.name = 'Restaurant Group Owner'
ON CONFLICT DO NOTHING;

COMMIT;
