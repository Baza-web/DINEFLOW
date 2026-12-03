-- Franchise royalty engine. A franchisee is NOT a sub-entity of a franchisor tenant - it is
-- its own fully independent tenant (own users/outlets/orders/finance/everything), isolated by
-- the exact same tenant RLS every prior migration already relies on. The only new concept is a
-- FRANCHISE RELATIONSHIP linking a franchisor tenant to a franchisee tenant, and the two tables
-- below are the only place in the entire schema where a row is ever meant to be visible to two
-- different tenants at once - a narrow, deliberate exception to "one tenant owns this row",
-- scoped to exactly these two tables.
BEGIN;

-- franchisor_tenant_id/franchisee_tenant_id are the two tenants this agreement links. `basis`
-- is constrained to 'gross_sales' only for v1 - net_sales (after refunds/discounts/etc.) is a
-- known, documented future gap, not something this migration builds.
--
-- The flat-vs-tiered invariant ("flat has a rate and no tier rows; tiered has tier rows and no
-- flat rate") spans two tables, so it cannot be a CHECK constraint here - it is validated by
-- franchise-pg.ts's createAgreement before insert, same division of responsibility as
-- postJournal's balance check (app validates; see franchise_royalty_tiers below for why there
-- is no DB-level backstop for tier contiguity the way journal_lines has one for balance).
CREATE TABLE franchise_agreements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  franchisor_tenant_id uuid NOT NULL REFERENCES tenants(id),
  franchisee_tenant_id uuid NOT NULL REFERENCES tenants(id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','terminated')),
  royalty_model text NOT NULL CHECK (royalty_model IN ('flat','tiered')),
  basis text NOT NULL DEFAULT 'gross_sales' CHECK (basis IN ('gross_sales')),
  flat_rate_bp integer CHECK (flat_rate_bp > 0 AND flat_rate_bp <= 10000),
  minimum_guaranteed_minor bigint CHECK (minimum_guaranteed_minor >= 0),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (franchisor_tenant_id <> franchisee_tenant_id),
  CHECK ((royalty_model = 'flat' AND flat_rate_bp IS NOT NULL) OR (royalty_model = 'tiered' AND flat_rate_bp IS NULL))
);

-- At most one ACTIVE agreement per (franchisor, franchisee) pair - a terminated agreement can
-- coexist with a new active one (re-franchising), but two simultaneously active agreements
-- between the same pair would make "the" royalty statement for a period ambiguous.
CREATE UNIQUE INDEX franchise_agreements_active_pair ON franchise_agreements (franchisor_tenant_id, franchisee_tenant_id) WHERE status = 'active';

-- Tiered royalty brackets: marginal rate rate_bp applies to the slice of gross sales in
-- [sales_from_minor, sales_to_minor) for a period, sales_to_minor NULL on the top (open-ended)
-- tier only - the same shape as a tax bracket. Reached only via agreement_id, no tenant_id of
-- its own - same precedent as order_lines (0004)/purchase_order_lines (0006): the app only ever
-- reads these after it has already verified, in a tenant-scoped transaction, that the caller is
-- a party to the owning agreement, so there is nothing for a table-level RLS policy here to add.
-- Contiguity/ordering/non-overlap across rows is a cross-row invariant (like journal balance)
-- but is NOT backed by a deferred constraint trigger the way journal_lines is - that would need
-- to re-derive the same validation twice (insert-time app check + trigger) for a feature with
-- far lower blast radius than double-entry bookkeeping; documented here as a deliberately
-- smaller safety net than finance's, not an oversight.
CREATE TABLE franchise_royalty_tiers (
  id bigserial PRIMARY KEY,
  agreement_id uuid NOT NULL REFERENCES franchise_agreements(id),
  tier_order integer NOT NULL,
  sales_from_minor bigint NOT NULL CHECK (sales_from_minor >= 0),
  sales_to_minor bigint CHECK (sales_to_minor IS NULL OR sales_to_minor > sales_from_minor),
  rate_bp integer NOT NULL CHECK (rate_bp > 0 AND rate_bp <= 10000),
  UNIQUE (agreement_id, tier_order)
);

-- One row per computed period. `computed_royalty_minor` is the formula's raw output;
-- `royalty_due_minor` is that figure after the agreement's minimum-guarantee floor is applied
-- (equal to computed_royalty_minor when there is no minimum, or the agreement's minimum never
-- binds). The UNIQUE constraint is the only thing preventing double-computation of a period -
-- there is deliberately no recompute/void flow in v1 (a documented future gap, same v1 scope
-- limit as royalty_statements.status only ever being set to 'computed' by this migration's
-- application code - 'invoiced'/'paid' are tracked states with no transition built yet).
CREATE TABLE royalty_statements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agreement_id uuid NOT NULL REFERENCES franchise_agreements(id),
  period_start date NOT NULL,
  period_end date NOT NULL CHECK (period_end > period_start),
  gross_sales_minor bigint NOT NULL CHECK (gross_sales_minor >= 0),
  computed_royalty_minor bigint NOT NULL CHECK (computed_royalty_minor >= 0),
  royalty_due_minor bigint NOT NULL CHECK (royalty_due_minor >= 0),
  status text NOT NULL DEFAULT 'computed' CHECK (status IN ('computed','invoiced','paid')),
  computed_by uuid NOT NULL REFERENCES users(id),
  computed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agreement_id, period_start, period_end)
);

-- royalty_statements has no legitimate mutation path in v1 at all (unlike journal_entries,
-- which permits exactly one: reversed_by) - fully append-only, no exception.
CREATE FUNCTION royalty_statements_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'royalty_statements is append-only'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER royalty_statements_no_change BEFORE UPDATE OR DELETE ON royalty_statements
  FOR EACH ROW EXECUTE FUNCTION royalty_statements_immutable();

-- RLS: the genuinely new shape in this project. Every prior table's policy resolves to "the one
-- tenant that owns this row"; these two resolve to "either of the two tenants this row links",
-- still closed by default (an unset/empty app.tenant_id matches neither side) and still carrying
-- the 'platform' marker exception used everywhere else.
ALTER TABLE franchise_agreements ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise_agreements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON franchise_agreements USING (
  CASE current_setting('app.tenant_id', true)
    WHEN 'platform' THEN true
    ELSE franchisor_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
         OR franchisee_tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  END
);

-- royalty_statements has no tenant column of its own (like journal_lines/order_lines), but
-- unlike those it DOES get its own RLS policy here, because - unlike a line row that's only
-- ever read through an already-verified parent - a royalty statement is read directly by
-- tenant id (listStatementsForTenant), by either linked tenant, with no further application
-- check in between. The EXISTS subquery below is itself evaluated under franchise_agreements'
-- own policy (same tenant context), so it only ever "sees" the parent agreement when the
-- current tenant is legitimately one of its two parties - the two policies compose correctly
-- rather than one silently widening the other.
--
-- The two tenant-id columns are compared as TEXT (fa.franchisor_tenant_id::text = ...), not cast
-- to uuid the way every other table's policy casts the setting ITSELF to uuid
-- (nullif(current_setting(...), '')::uuid). That asymmetry is deliberate, found by direct SQL
-- testing, not by reading the code: an uncorrelated subquery inside a CASE's ELSE branch is not
-- guaranteed to be skipped when the WHEN branch matches - Postgres can hoist it into an InitPlan
-- and evaluate it unconditionally, once, regardless of which branch's result is ultimately used.
-- With the setting-to-uuid cast, that means the EXISTS subquery still runs, and still attempts
-- nullif('platform', '')::uuid, under the exact 'platform' context the CASE is supposed to
-- short-circuit for - raising "invalid input syntax for type uuid" on every platform-context
-- touch of this table, even though the CASE's own WHEN branch would have returned true. Casting
-- the already-valid uuid COLUMNS to text instead removes the only fallible cast from the
-- subquery entirely, so it is safe to evaluate unconditionally for any value of app.tenant_id.
-- Every other policy in this schema has no subquery in its ELSE branch, so this hoisting
-- behaviour never applies to them - this is the one place in the schema where it does.
ALTER TABLE royalty_statements ENABLE ROW LEVEL SECURITY;
ALTER TABLE royalty_statements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON royalty_statements USING (
  CASE current_setting('app.tenant_id', true)
    WHEN 'platform' THEN true
    ELSE EXISTS (
      SELECT 1 FROM franchise_agreements fa
      WHERE fa.id = royalty_statements.agreement_id
        AND (fa.franchisor_tenant_id::text = current_setting('app.tenant_id', true)
             OR fa.franchisee_tenant_id::text = current_setting('app.tenant_id', true))
    )
  END
);

COMMIT;
