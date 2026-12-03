-- Finance's own domain (chart of accounts, double-entry journal), moved off the in-memory
-- Store onto real Postgres. This is the LAST business-domain module to migrate - after this,
-- nothing in the business-logic layer touches the in-memory Store's business-domain Maps.
BEGIN;

CREATE TABLE accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  name text NOT NULL,
  type text NOT NULL CHECK (type IN ('asset','liability','equity','revenue','expense')),
  UNIQUE (tenant_id, code)
);

-- Atomic per-tenant journal numbering, same upsert-increment pattern as order_number_seq
-- (0004) and purchase_order_number_seq (0006).
CREATE TABLE journal_number_seq (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  next_number bigint NOT NULL DEFAULT 1
);

-- reversed_by is the ONE field on a posted entry ever allowed to change (see the trigger
-- below) - set exactly once, when this entry is reversed, to link to the reversal entry.
-- Every other field, on every entry, is permanently fixed at insert time.
CREATE TABLE journal_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  number bigint NOT NULL,
  memo text NOT NULL,
  source text NOT NULL,
  source_key text,
  reverses uuid REFERENCES journal_entries(id),
  reversed_by uuid REFERENCES journal_entries(id),
  by uuid NOT NULL REFERENCES users(id),
  at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  -- Multiple NULLs are distinct in a UNIQUE constraint (not all postings carry a sourceKey -
  -- manual journal posts may omit idempotencyKey), same precedent as movements.idempotency_key
  -- in 0005 and payments.idempotency_key in 0004.
  UNIQUE (tenant_id, source_key)
);

-- One row per debit/credit line. Exactly one side must be positive per line (mirrors the
-- in-memory `(debitMinor > 0) === (creditMinor > 0)` rejection: both-zero and both-positive
-- are equally invalid) - this is a genuine per-row invariant, expressible as a CHECK.
-- Cross-line balance (sum debits = sum credits per entry) is NOT a per-row invariant and
-- cannot be a CHECK constraint; it's enforced below by a deferred constraint trigger instead.
CREATE TABLE journal_lines (
  id bigserial PRIMARY KEY,
  journal_entry_id uuid NOT NULL REFERENCES journal_entries(id),
  account_id uuid NOT NULL REFERENCES accounts(id),
  debit_minor bigint NOT NULL DEFAULT 0 CHECK (debit_minor >= 0),
  credit_minor bigint NOT NULL DEFAULT 0 CHECK (credit_minor >= 0),
  CHECK ((debit_minor > 0) <> (credit_minor > 0))
);

-- Backstop (defense in depth alongside the application's own pre-insert balance check):
-- after every line insert/update/delete in a transaction, once all of them have run (this
-- trigger is DEFERRABLE INITIALLY DEFERRED, so it fires at COMMIT, not per-statement),
-- re-sum the affected entry's lines and reject the whole transaction if debits != credits or
-- both are zero. This is a cross-row invariant, which is exactly what a constraint trigger
-- is for (an ordinary CHECK cannot reference other rows).
CREATE FUNCTION journal_entry_balanced() RETURNS trigger AS $$
DECLARE
  eid uuid := COALESCE(NEW.journal_entry_id, OLD.journal_entry_id);
  d bigint;
  c bigint;
BEGIN
  SELECT COALESCE(SUM(debit_minor), 0), COALESCE(SUM(credit_minor), 0) INTO d, c
  FROM journal_lines WHERE journal_entry_id = eid;
  IF d <> c OR d = 0 THEN
    RAISE EXCEPTION 'journal entry % is not balanced (debits % <> credits %, or both zero)', eid, d, c;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER journal_lines_balanced
  AFTER INSERT OR UPDATE OR DELETE ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entry_balanced();

-- journal_lines is fully append-only - no exception, unlike journal_entries below.
CREATE FUNCTION journal_lines_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'journal_lines is append-only'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER journal_lines_no_change BEFORE UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION journal_lines_immutable();

-- journal_entries is append-only EXCEPT for exactly one permitted mutation: setting
-- reversed_by from NULL to a value, exactly once, with every other column unchanged. This is
-- the Postgres equivalent of the in-memory version's Object.freeze-everywhere-except-this-one-
-- field-via-reconstruction. DELETE is never allowed, full stop.
CREATE FUNCTION journal_entries_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'journal_entries is append-only';
  END IF;
  IF OLD.reversed_by IS NOT NULL THEN
    RAISE EXCEPTION 'journal_entries is append-only (entry % already reversed)', OLD.id;
  END IF;
  -- "by" is quoted below (NEW."by"/OLD."by") - unquoted, PL/pgSQL's expression parser
  -- fails to resolve it as a field accessor on the record ("record \"new\" has no field
  -- by"), even though it's a perfectly valid unquoted column name in the table's own DDL.
  -- Found by testing this trigger directly with raw SQL before trusting it, not by
  -- reading the code - a real bug this migration would otherwise have shipped with.
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.number IS DISTINCT FROM OLD.number OR NEW.memo IS DISTINCT FROM OLD.memo
     OR NEW.source IS DISTINCT FROM OLD.source OR NEW.source_key IS DISTINCT FROM OLD.source_key
     OR NEW.reverses IS DISTINCT FROM OLD.reverses OR NEW."by" IS DISTINCT FROM OLD."by"
     OR NEW.at IS DISTINCT FROM OLD.at OR NEW.reversed_by IS NULL THEN
    RAISE EXCEPTION 'journal_entries is append-only (only reversed_by may be set, once)';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER journal_entries_no_change BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION journal_entries_immutable();

-- RLS: same forced-tenant-isolation-with-'platform'-marker pattern as every prior migration.
-- journal_lines has no tenant_id/RLS of its own - same precedent as order_lines (0004) and
-- purchase_order_lines (0006): reached only via a journal_entry_id whose tenant ownership the
-- caller already verified in a tenant-scoped transaction.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['accounts','journal_number_seq','journal_entries']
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
