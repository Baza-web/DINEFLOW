// PostgreSQL connectivity for every module.
//
// Every query runs inside a transaction that sets `app.tenant_id` via SET LOCAL, which the
// RLS policies in db/migrations key off. Tenant ids are always passed as a bound parameter
// (`set_config`), never string-interpolated.
import pg from 'pg';

const { Pool, types } = pg;

// Return DATE columns as the plain 'YYYY-MM-DD' they are. The driver's default turns them into
// a local-midnight Date, which JSON-serialises to the previous day anywhere east of UTC.
types.setTypeParser(1082, v => v);

// Either a pool, or a client that is already inside a withTenant() transaction. Every data
// function takes a Db, so the same function works standalone (own transaction) or as one step
// of a larger atomic operation (joins the caller's transaction).
export type Db = pg.Pool | pg.PoolClient;

// Row-level security already limits every query to the tenant, but Postgres cannot use an index for its
// rule. A query on a table that grows, not looked up by id, says it again in a form it can: `o.${MINE}`.
export const MINE = `tenant_id = current_setting('app.tenant_id')::uuid`;

const openTenant = new WeakMap<object, string>();

// No request may wait for ever on a database that has stopped answering. The driver's own limit is for
// when the database cannot even refuse.
export const STATEMENT_MS = 20_000;
export function createPool(connectionString: string): pg.Pool {
  const pool = new Pool({ connectionString, allowExitOnIdle: true, connectionTimeoutMillis: 5000, statement_timeout: STATEMENT_MS, query_timeout: STATEMENT_MS + 3000, keepAlive: true });
  // Without this, a database restart would end the whole process.
  pool.on('error', e => console.error('Lost an idle database connection:', e.message));
  return pool;
}

// The database is away or not answering, as opposed to refusing what was asked.
export function databaseAway(e: unknown): boolean {
  const { code = '', message = '' } = (e ?? {}) as { code?: string; message?: string };
  return /^(ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|08...|57P0.|57014|53300)$/.test(code) || /^(Connection terminated|timeout exceeded when trying to connect|Query read timeout|Client has encountered a connection error)/.test(message);
}

// Superusers and BYPASSRLS roles skip row-level security even when it is FORCEd, which would
// silently expose every tenant's data to every other tenant. Refuse to serve on such a role.
export async function assertRlsEnforced(pool: pg.Pool): Promise<void> {
  const r = await pool.query('SELECT rolname, rolsuper OR rolbypassrls AS bypasses FROM pg_roles WHERE rolname = current_user');
  if (r.rows[0]?.bypasses) {
    throw new Error(`Database role "${r.rows[0].rolname}" bypasses row-level security, so tenants would see each other's data. Connect as a role without SUPERUSER or BYPASSRLS.`);
  }
}

// Runs `fn` inside a transaction scoped to one tenant. RLS allows only that tenant's rows.
// Given a client that is already in such a transaction, joins it instead of opening another.
export async function withTenant<T>(db: Db, tenantId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const joined = openTenant.get(db);
  if (joined !== undefined) {
    if (joined !== tenantId) throw new Error('cannot join a transaction that belongs to another tenant');
    return fn(db as pg.PoolClient);
  }
  return transaction(db as pg.Pool, tenantId, async client => {
    openTenant.set(client, tenantId);
    try { return await fn(client); } finally { openTenant.delete(client); }
  });
}

// Runs `fn` in explicit platform-admin mode: RLS allows every tenant's rows plus
// NULL-tenant_id platform-staff rows. Must only be reached after an app-layer permission
// check (authorizePlatform) - RLS here is a backstop, not the primary gate, by design,
// because "list/manage every tenant" has no single tenant to scope to.
// With `snapshot`, everything `fn` reads is as of one moment, however long it takes.
export async function withPlatform<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>, opts: { snapshot?: boolean } = {}): Promise<T> {
  return transaction(pool, 'platform', fn, opts.snapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN');
}

// The database refuses overlapping bookings outright; this turns that refusal into an answer. `work`
// must own its transaction, which the refusal has already ended.
export async function overlapAs<T>(error: string, work: Promise<T>): Promise<T | { error: string }> {
  try { return await work; } catch (e) {
    if ((e as { code?: string }).code === '23P01') return { error };
    throw e;
  }
}

// Lets one event be recorded in two tenants' books or in neither: runs `fn` as another tenant inside
// a transaction that is already open, then switches back. Only for a second party the caller has
// already established (a franchise agreement links the two).
export async function asOtherTenant<T>(client: pg.PoolClient, tenantId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const original = openTenant.get(client);
  if (original === undefined) throw new Error('asOtherTenant needs an open tenant transaction');
  const scope = async (id: string) => { await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', id]); openTenant.set(client, id); };
  await scope(tenantId);
  const result = await fn(client);
  await scope(original);
  return result;
}

async function transaction<T>(pool: pg.Pool, scope: string, fn: (client: pg.PoolClient) => Promise<T>, begin = 'BEGIN'): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query(begin);
    await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', scope]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    // If even ROLLBACK fails the connection is unusable: drop it rather than pooling it.
    if (databaseAway(e) && (e as { code?: string }).code !== '57014') broken = e as Error;
    else await client.query('ROLLBACK').catch((r: Error) => { broken = r; });
    throw e;
  } finally {
    client.release(broken);
  }
}
