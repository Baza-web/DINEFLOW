-- Fixes a schema/application mismatch found while wiring app.ts to real Postgres: 0001
-- declared company_id, brand_id, timezone and currency NOT NULL on outlets, but the real
-- application model (apps/api/src/store.ts's Outlet type) always treated company/brand as
-- OPTIONAL - an outlet can exist with no brand or company at all (confirmed by actual test
-- usage: restaurant.test.ts creates outlets passing only a name, no brandId) - and never
-- tracked outlet-level timezone/currency anywhere in the business logic to begin with.
--
-- This was never caught by the 0001 migration or last milestone's tests because neither
-- exercised real outlet creation against the schema; foundation-pg.test.ts only covered
-- companies. Fixing the schema here rather than inventing placeholder values in
-- application code to force-fit the old constraint.
BEGIN;

ALTER TABLE outlets
  ALTER COLUMN company_id DROP NOT NULL,
  ALTER COLUMN brand_id DROP NOT NULL,
  ALTER COLUMN timezone DROP NOT NULL,
  ALTER COLUMN currency DROP NOT NULL;

COMMIT;
