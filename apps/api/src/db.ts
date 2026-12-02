// Real PostgreSQL connectivity for the foundation layer (tenants, plans, subscriptions,
// companies/brands/outlets, users/roles, audit log). Business modules (menu/orders/KDS,
// inventory, procurement, finance) are not part of this yet - see docs/ARCHITECTURE.md.
//
// Every query runs inside a transaction that sets `app.tenant_id` via SET LOCAL, which the
// RLS policies in db/migrations/0001_foundation.sql and 0002_platform_rls.sql key off.
// Tenant ids are always passed as a bound parameter (`set_config`), never string-interpolated.
import pg from 'pg';

const { Pool } = pg;

export function createPool(connectionString: string): pg.Pool {
  return new Pool({ connectionString });
}

// Runs `fn` inside a transaction scoped to one tenant. RLS allows only that tenant's rows.
export async function withTenant<T>(pool: pg.Pool, tenantId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// Runs `fn` in explicit platform-admin mode: RLS allows every tenant's rows plus
// NULL-tenant_id platform-staff rows. Must only be reached after an app-layer permission
// check (authorizePlatform) - RLS here is a backstop, not the primary gate, by design,
// because "list/manage every tenant" has no single tenant to scope to.
export async function withPlatform<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', 'platform', true)");
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
