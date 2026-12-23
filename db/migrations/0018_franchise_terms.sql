BEGIN;
SELECT set_config('app.tenant_id', 'platform', true);

-- Royalties are worked out by calendar month, and only for days the agreement covers. Nothing said so
-- before, so a franchisor could bill the minimum again and again for any days it chose.
ALTER TABLE franchise_agreements ADD COLUMN starts_on date, ADD COLUMN ends_on date;
UPDATE franchise_agreements a SET starts_on = LEAST(a.created_at::date, (SELECT MIN(s.period_start) FROM royalty_statements s WHERE s.agreement_id = a.id));
ALTER TABLE franchise_agreements
  ALTER COLUMN starts_on SET NOT NULL,
  ADD CONSTRAINT franchise_agreements_days CHECK (ends_on >= starts_on),
  ADD CONSTRAINT franchise_agreements_ended CHECK (status = 'active' OR ends_on IS NOT NULL);
-- An agreement can start on the last day of a month.
ALTER TABLE royalty_statements DROP CONSTRAINT royalty_statements_check, ADD CONSTRAINT royalty_statements_days CHECK (period_end >= period_start);

-- Each side records for itself that a statement was paid, in its own books.
CREATE TABLE royalty_settlements (
  statement_id uuid NOT NULL REFERENCES royalty_statements(id),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  paid_on date NOT NULL,
  by uuid NOT NULL REFERENCES users(id),
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (statement_id, tenant_id)
);
ALTER TABLE royalty_settlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE royalty_settlements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON royalty_settlements USING (
  CASE current_setting('app.tenant_id', true)
    WHEN 'platform' THEN true
    ELSE tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  END
);
COMMIT;
