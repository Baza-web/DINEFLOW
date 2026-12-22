-- Makes the stock, cash, supplier and royalty records always agree with the ledger.
BEGIN;

-- Forced RLS applies to the migrating role too, so the data changes below need this.
SELECT set_config('app.tenant_id', 'platform', true);

-- ---------- Stock value ----------
-- value_minor now goes below zero together with qty, so it is always the exact sum of the
-- movements and equals account 1200. When stock that went negative is replenished, what is on hand
-- is restated at its current cost by a 'revaluation' movement (qty 0). The last cost keeps its
-- fraction: 1,490 for 1,000 g is 1.49 a gram, not 1.
ALTER TABLE stock_balances DROP CONSTRAINT stock_balances_value_minor_check;
ALTER TABLE stock_balances ALTER COLUMN last_unit_cost_minor TYPE numeric;
ALTER TABLE movements DROP CONSTRAINT movements_type_check;
ALTER TABLE movements ADD CONSTRAINT movements_type_check
  CHECK (type IN ('receipt','consumption','adjustment','transfer_out','transfer_in','revaluation'));
UPDATE stock_balances b SET value_minor =
  (SELECT COALESCE(SUM(m.value_minor), 0) FROM movements m WHERE m.outlet_id = b.outlet_id AND m.ingredient_id = b.ingredient_id)
WHERE b.qty < 0;

-- ---------- Purchase orders and invoices ----------
-- Suppliers price by the kilo or the case while stock is held in grams, so a whole-number price per
-- gram cannot represent a real order. The line total can.
ALTER TABLE purchase_order_lines ADD COLUMN total_minor bigint CHECK (total_minor >= 0);
UPDATE purchase_order_lines SET total_minor = qty * unit_cost_minor;
ALTER TABLE purchase_order_lines ALTER COLUMN total_minor SET NOT NULL, DROP COLUMN unit_cost_minor;

-- How much of "goods received not invoiced" the invoice clears. It differs from total_minor only
-- when a price difference was accepted.
ALTER TABLE supplier_invoices DISABLE TRIGGER supplier_invoices_no_change;
ALTER TABLE supplier_invoices ADD COLUMN matched_minor bigint CHECK (matched_minor > 0);
UPDATE supplier_invoices SET matched_minor = total_minor;
ALTER TABLE supplier_invoices ALTER COLUMN matched_minor SET NOT NULL;
ALTER TABLE supplier_invoices ENABLE TRIGGER supplier_invoices_no_change;
ALTER TABLE supplier_invoices DROP CONSTRAINT supplier_invoices_tenant_id_supplier_id_invoice_number_key;
CREATE UNIQUE INDEX supplier_invoices_number ON supplier_invoices (tenant_id, supplier_id, lower(invoice_number));

-- ---------- Cash drawer ----------
-- Cash that goes in or out of an open drawer other than by a sale or refund. Negative = taken out.
CREATE TABLE cash_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  shift_id uuid NOT NULL REFERENCES cash_shifts(id),
  kind text NOT NULL CHECK (kind IN ('bank','expense','to_safe','from_safe','supplier','stock')),
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0 AND (amount_minor > 0) = (kind = 'from_safe')),
  reason text NOT NULL,
  by uuid NOT NULL REFERENCES users(id),
  at timestamptz NOT NULL DEFAULT now(),
  idempotency_key text,
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX cash_movements_shift ON cash_movements (shift_id);
CREATE TRIGGER cash_movements_no_change BEFORE UPDATE OR DELETE ON cash_movements FOR EACH ROW EXECUTE FUNCTION money_record_immutable();
ALTER TABLE cash_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE cash_movements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON cash_movements USING (
  CASE current_setting('app.tenant_id', true)
    WHEN 'platform' THEN true
    ELSE tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  END
);

ALTER TABLE cash_shifts
  ADD COLUMN opening_note text,
  ADD COLUMN banked_minor bigint CHECK (banked_minor >= 0 AND banked_minor <= counted_minor);

-- ---------- Payments ----------
-- Orders cancelled before pending payments were voided automatically.
UPDATE payments p SET status = 'voided' FROM orders o WHERE o.id = p.order_id AND o.status = 'cancelled' AND p.status = 'pending';
-- 0009 dated older card payments by when they were started; the ledger knows when they were confirmed.
UPDATE payments p SET captured_at = e.at FROM journal_entries e
WHERE e.tenant_id = p.tenant_id AND e.source_key = 'payment:' || p.id AND p.status = 'captured' AND p.captured_at <> e.at;

-- ---------- Chart of accounts ----------
-- The system posts to accounts by code. If someone had already used one of these codes for an account
-- of their own, move theirs aside so automatic entries never land in it.
UPDATE accounts a SET code = a.code || '-1' FROM (VALUES
  ('1020','Bank','asset'), ('1100','Royalties receivable','asset'), ('2000','Accounts payable','liability'),
  ('2200','Royalties payable','liability'), ('3000','Owner''s equity','equity'), ('4100','Refunds & allowances','revenue'),
  ('4200','Royalty income','revenue'), ('5050','Supplier price differences','expense'), ('5100','Stock waste & count variance','expense'),
  ('5200','Cash over & short','expense'), ('6000','Wages & salaries','expense'), ('6100','Rent','expense'), ('6200','Utilities','expense'),
  ('6300','Marketing','expense'), ('6400','Franchise royalties','expense'), ('6900','Other operating expenses','expense')
) AS s(code, name, type)
WHERE a.code = s.code AND (a.name, a.type) IS DISTINCT FROM (s.name, s.type);

COMMIT;
