-- Putting ordinary mistakes right. A wrong record stays, and a second one that points at it (`reverses`)
-- takes it back, so what happened can always be read; a record can be taken back once.
BEGIN;

-- ---------- Cash drawer ----------
ALTER TABLE cash_movements ADD COLUMN reverses uuid UNIQUE REFERENCES cash_movements(id), DROP CONSTRAINT cash_movements_sign_check;
-- Cash may come back from a supplier as well as go to one.
ALTER TABLE cash_movements ADD CONSTRAINT cash_movements_sign_check CHECK (amount_minor <> 0 AND (kind = 'supplier' OR (amount_minor > 0) = ((kind IN ('from_safe','guest_payment')) <> (reverses IS NOT NULL))));

CREATE TABLE cash_recounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  shift_id uuid NOT NULL REFERENCES cash_shifts(id),
  old_counted_minor bigint NOT NULL, new_counted_minor bigint NOT NULL,
  old_banked_minor bigint NOT NULL, new_banked_minor bigint NOT NULL,
  reason text NOT NULL,
  by uuid NOT NULL REFERENCES users(id),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cash_recounts_shift ON cash_recounts (shift_id);
CREATE TRIGGER cash_recounts_no_change BEFORE UPDATE OR DELETE ON cash_recounts FOR EACH ROW EXECUTE FUNCTION money_record_immutable();
ALTER TABLE cash_recounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cash_recounts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON cash_recounts USING (
  CASE current_setting('app.tenant_id', true)
    WHEN 'platform' THEN true
    ELSE tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  END
);

-- ---------- Suppliers ----------
-- credit = the supplier takes something off the invoice; money_back = they pay some of it back.
ALTER TABLE supplier_payments
  ADD COLUMN kind text NOT NULL DEFAULT 'payment' CHECK (kind IN ('payment','credit','money_back')),
  ADD COLUMN reverses uuid UNIQUE REFERENCES supplier_payments(id),
  ADD COLUMN reason text,
  DROP CONSTRAINT supplier_payments_amount_minor_check, DROP CONSTRAINT supplier_payments_method_check,
  ALTER COLUMN method DROP NOT NULL;
ALTER TABLE supplier_payments
  ADD CONSTRAINT supplier_payments_sign CHECK (amount_minor <> 0 AND (amount_minor > 0) = (reverses IS NULL)),
  ADD CONSTRAINT supplier_payments_method CHECK (CASE WHEN kind = 'credit' THEN method IS NULL ELSE method IS NOT NULL AND method IN ('cash','bank') END);

-- A cancelled invoice gives its number free, so the right one can be entered.
ALTER TABLE supplier_invoices ADD COLUMN cancelled_at timestamptz, ADD COLUMN cancelled_by uuid REFERENCES users(id), ADD COLUMN cancel_reason text,
  ADD CONSTRAINT supplier_invoices_cancelled CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL) AND (cancelled_at IS NULL) = (cancel_reason IS NULL));
DROP INDEX supplier_invoices_number;
CREATE UNIQUE INDEX supplier_invoices_number ON supplier_invoices (tenant_id, supplier_id, lower(invoice_number)) WHERE cancelled_at IS NULL;
CREATE FUNCTION supplier_invoice_only_cancelled() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.cancelled_at IS NOT NULL
    OR to_jsonb(NEW) - ARRAY['cancelled_at','cancelled_by','cancel_reason'] <> to_jsonb(OLD) - ARRAY['cancelled_at','cancelled_by','cancel_reason'] THEN
    RAISE EXCEPTION 'supplier_invoices is append-only: an invoice can only be cancelled, once';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER supplier_invoices_no_change ON supplier_invoices;
CREATE TRIGGER supplier_invoices_no_change BEFORE UPDATE OR DELETE ON supplier_invoices FOR EACH ROW EXECUTE FUNCTION supplier_invoice_only_cancelled();

-- ---------- Stock ----------
ALTER TABLE movements ADD COLUMN reverses uuid UNIQUE REFERENCES movements(id), DROP CONSTRAINT movements_reason_check;
ALTER TABLE movements ADD CONSTRAINT movements_reason_check CHECK (reason IS NULL OR reason IN ('waste','damage','count_correction','staff_meal','returned'));
CREATE INDEX movements_receipt_ref ON movements (ref) WHERE type = 'receipt';

-- ---------- Guest bills ----------
ALTER TABLE folio_entries ADD COLUMN reverses uuid UNIQUE REFERENCES folio_entries(id),
  DROP CONSTRAINT folio_entries_payment_sign, DROP CONSTRAINT folio_entries_check2;
-- A kept fee may be given back later, so it can go either way.
ALTER TABLE folio_entries ADD CONSTRAINT folio_entries_sign CHECK (
  CASE WHEN kind = 'payment' THEN (amount_minor < 0) = (reverses IS NULL)
       WHEN kind IN ('night','extra','refund') THEN (amount_minor > 0) = (reverses IS NULL) ELSE true END);
COMMIT;
