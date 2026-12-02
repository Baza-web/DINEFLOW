-- Fixes a gap in 0001: `tenant_id = current_setting(...)::uuid` can never match a NULL
-- tenant_id (platform-staff users/roles), since NULL = anything is never true in SQL.
-- Forced RLS therefore hid platform-staff rows unconditionally, with no way to query them.
--
-- Fix: the application must now set `app.tenant_id` to either a real tenant UUID
-- (tenant-scoped transaction) or the literal string 'platform' (explicit platform-admin
-- transaction, used only for the /platform/* routes and the platform login lookup).
-- Leaving it unset/empty still yields zero rows on every table (fail-closed default is
-- unchanged) - only the explicit 'platform' marker unlocks cross-tenant access, so a
-- forgotten SET LOCAL still fails closed rather than silently granting broad access.
BEGIN;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['subscriptions','companies','brands','outlets','users','roles','audit_log']
  LOOP
    EXECUTE format('DROP POLICY tenant_isolation ON %I', t);
    EXECUTE format(
      $pol$CREATE POLICY tenant_isolation ON %I USING (
        CASE current_setting('app.tenant_id', true)
          WHEN 'platform' THEN true
          ELSE tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
        END
      )$pol$, t);
  END LOOP;
END $$;

DROP POLICY tenant_isolation ON tenants;
CREATE POLICY tenant_isolation ON tenants USING (
  CASE current_setting('app.tenant_id', true)
    WHEN 'platform' THEN true
    ELSE id = nullif(current_setting('app.tenant_id', true), '')::uuid
  END
);

COMMIT;
