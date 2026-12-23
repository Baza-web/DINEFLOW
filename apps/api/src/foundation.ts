// Postgres-backed foundation layer: tenants, plans/subscriptions, org hierarchy,
// users/roles/permissions, audit log.
import type pg from 'pg';
import { MINE, withPlatform, withTenant, type Db } from './db.ts';
import { hashPassword, verifyPassword } from './auth.ts';
import type { Rates } from './charges.ts';

export const ACTIVE_STATUSES = new Set(['trial', 'active', 'grace']);

export interface PgUser { id: string; tenantId: string | null; email: string; passwordHash: string; active: boolean; sessionsValidFrom: number }

async function permissionsOf(client: pg.PoolClient, userId: string): Promise<Set<string>> {
  const r = await client.query(
    `SELECT DISTINCT rp.permission FROM user_roles ur
     JOIN role_permissions rp ON rp.role_id = ur.role_id
     WHERE ur.user_id = $1`,
    [userId],
  );
  return new Set(r.rows.map((row: { permission: string }) => row.permission));
}

export async function log(client: pg.PoolClient, e: { tenantId: string | null; userId: string | null; action: string; entity?: string; entityId?: string }) {
  await client.query(
    'INSERT INTO audit_log (tenant_id, user_id, action, entity, entity_id) VALUES ($1,$2,$3,$4,$5)',
    [e.tenantId, e.userId, e.action, e.entity ?? null, e.entityId ?? null],
  );
}

// Standalone audit-log write for business modules (restaurant.ts/inventory.ts) whose own
// action doesn't otherwise touch the database in the same transaction - e.g. the direct
// order-status-change route, which has nothing else to write alongside the audit entry.
export async function logEvent(pool: Db, tenantId: string, e: { userId: string; action: string; entity?: string; entityId?: string }) {
  await withTenant(pool, tenantId, client => log(client, { tenantId, ...e }));
}

export async function auditFor(pool: pg.Pool, tenantId: string, opts: { before?: number; limit?: number } = {}) {
  return withTenant(pool, tenantId, async client => {
    // Actions by platform staff show no email: their accounts are not visible to a tenant.
    const r = await client.query(
      `SELECT * FROM (
         SELECT a.id, a.tenant_id, a.user_id, u.email, a.action, a.entity, a.entity_id, a.at
         FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
         WHERE a.${MINE} AND ($1::bigint IS NULL OR a.id < $1) ORDER BY a.id DESC LIMIT $2
       ) recent ORDER BY id`,
      [opts.before ?? null, opts.limit ?? 1000],
    );
    return r.rows;
  });
}

// ---------- Plans (global catalogue - seeded once, not tenant-scoped data) ----------
export interface Plan { code: string; name: string; modules: string[]; limits: Record<string, number>; priceUsdCents?: number }
export async function seedPlans(pool: pg.Pool, plans: Plan[]) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const p of plans) {
      const existing = await client.query('SELECT id FROM plans WHERE code = $1', [p.code]);
      const planId = existing.rows[0]?.id ?? (await client.query('INSERT INTO plans (code, name) VALUES ($1,$2) RETURNING id', [p.code, p.name])).rows[0].id;
      await client.query('UPDATE plans SET name = $2, price_usd_cents = $3 WHERE id = $1', [planId, p.name, p.priceUsdCents ?? null]);
      await client.query('DELETE FROM plan_modules WHERE plan_id = $1', [planId]);
      for (const m of p.modules) await client.query('INSERT INTO plan_modules (plan_id, module) VALUES ($1,$2)', [planId, m]);
      await client.query('DELETE FROM plan_limits WHERE plan_id = $1', [planId]);
      for (const [k, v] of Object.entries(p.limits)) await client.query('INSERT INTO plan_limits (plan_id, limit_key, limit_value) VALUES ($1,$2,$3)', [planId, k, v]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// Cheapest first. Plans without a price are not for sale and come last.
export async function listPlans(pool: pg.Pool) {
  return (await pool.query(
    `SELECT p.code, p.name, p.price_usd_cents AS "priceUsdCents",
            ARRAY(SELECT module FROM plan_modules WHERE plan_id = p.id ORDER BY module) AS modules,
            COALESCE((SELECT json_object_agg(limit_key, limit_value) FROM plan_limits WHERE plan_id = p.id), '{}') AS limits
     FROM plans p WHERE p.active ORDER BY p.price_usd_cents NULLS LAST, p.code`)).rows;
}

async function planByCode(client: pg.PoolClient, code: string) {
  const p = await client.query('SELECT id, code FROM plans WHERE code = $1', [code]);
  if (!p.rows[0]) return undefined;
  const mods = await client.query('SELECT module FROM plan_modules WHERE plan_id = $1', [p.rows[0].id]);
  const limits = await client.query('SELECT limit_key, limit_value FROM plan_limits WHERE plan_id = $1', [p.rows[0].id]);
  return {
    id: p.rows[0].id as string,
    code: p.rows[0].code as string,
    modules: mods.rows.map((r: { module: string }) => r.module),
    limits: Object.fromEntries(limits.rows.map((r: { limit_key: string; limit_value: string }) => [r.limit_key, Number(r.limit_value)])),
  };
}

// ---------- Platform administration ----------
export async function createTenant(pool: pg.Pool, admin: PgUser, input: { name: string; country: string; currency: string; timezone: string; planCode: string; ownerEmail: string; ownerPassword: string; ownerPermissions: string[] }) {
  return withPlatform(pool, async client => {
    const plan = await planByCode(client, input.planCode);
    if (!plan) return { error: 'unknown_plan' as const };
    if ((await client.query('SELECT 1 FROM tenants WHERE lower(name) = lower($1)', [input.name])).rows[0]) return { error: 'name_in_use' as const };
    const t = await client.query(
      `INSERT INTO tenants (name, country, currency, timezone, status) VALUES ($1,$2,$3,$4,'trial') RETURNING id, name, country, currency, timezone, status`,
      [input.name, input.country, input.currency, input.timezone],
    );
    const tenant = t.rows[0];
    await client.query(`INSERT INTO subscriptions (tenant_id, plan_id, status, period_start) VALUES ($1,$2,'trial',now())`, [tenant.id, plan.id]);
    const role = await client.query(`INSERT INTO roles (tenant_id, name) VALUES ($1,'Restaurant Group Owner') RETURNING id`, [tenant.id]);
    for (const perm of input.ownerPermissions) await client.query('INSERT INTO role_permissions (role_id, permission) VALUES ($1,$2)', [role.rows[0].id, perm]);
    const owner = await client.query(
      `INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,$2,$3) RETURNING id`,
      [tenant.id, input.ownerEmail, hashPassword(input.ownerPassword)],
    );
    await client.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1,$2)', [owner.rows[0].id, role.rows[0].id]);
    await log(client, { tenantId: tenant.id, userId: admin.id, action: 'tenant.create', entity: 'tenant', entityId: tenant.id });
    return { tenant, ownerId: owner.rows[0].id as string };
  });
}

export async function getTenant(pool: pg.Pool, tenantId: string) {
  return withPlatform(pool, async client => {
    const r = await client.query(
      `SELECT t.id, t.name, t.country, t.currency, t.timezone, t.status, p.code AS plan, s.status AS subscription_status
       FROM tenants t LEFT JOIN subscriptions s ON s.tenant_id = t.id LEFT JOIN plans p ON p.id = s.plan_id
       WHERE t.id = $1`,
      [tenantId],
    );
    return r.rows[0];
  });
}

// Idempotent: if a platform admin with this email already exists, returns it unchanged
// rather than erroring - safe to call on every boot/test-file setup without first
// checking whether it already ran.
export async function seedPlatformAdmin(pool: pg.Pool, email: string, password: string, permissions: string[]): Promise<PgUser> {
  return withPlatform(pool, async client => {
    const existing = await client.query('SELECT id, tenant_id, email, password_hash, active, sessions_valid_from FROM users WHERE tenant_id IS NULL AND lower(email) = lower($1)', [email]);
    if (existing.rows[0]) return toUser(existing.rows[0]);
    const role = await client.query(`INSERT INTO roles (tenant_id, name) VALUES (NULL, 'Platform Super Admin') RETURNING id`);
    for (const p of permissions) await client.query('INSERT INTO role_permissions (role_id, permission) VALUES ($1,$2)', [role.rows[0].id, p]);
    const user = await client.query(
      `INSERT INTO users (tenant_id, email, password_hash) VALUES (NULL, $1, $2) RETURNING id, tenant_id, email, password_hash, active, sessions_valid_from`,
      [email, hashPassword(password)],
    );
    await client.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1,$2)', [user.rows[0].id, role.rows[0].id]);
    return toUser(user.rows[0]);
  });
}

// Returns how many other administrators were turned off.
export async function resetPlatformAdmin(pool: pg.Pool, email: string, password: string, permissions: string[]): Promise<number> {
  const user = await seedPlatformAdmin(pool, email, password, permissions);
  return withPlatform(pool, async client => {
    await client.query('UPDATE users SET active = true WHERE id = $1', [user.id]);
    await storePassword(client, user.id, password, Date.now());
    await log(client, { tenantId: null, userId: user.id, action: 'user.password_reset', entity: 'user', entityId: user.id });
    return (await client.query('UPDATE users SET active = false, sessions_valid_from = now() WHERE tenant_id IS NULL AND active AND id <> $1', [user.id])).rowCount ?? 0;
  });
}
export async function platformAdmins(pool: pg.Pool): Promise<PgUser[]> {
  return withPlatform(pool, async client => (await client.query('SELECT id, tenant_id, email, password_hash, active, sessions_valid_from FROM users WHERE tenant_id IS NULL AND active ORDER BY email')).rows.map(toUser));
}

// For an owner who cannot sign in any more: nobody inside the business may reset an owner.
export async function resetOwnerPassword(pool: pg.Pool, admin: PgUser, tenantId: string, email: string, password: string): Promise<{ error: 'not_found' } | { id: string }> {
  return withPlatform(pool, async client => {
    const u = (await client.query(`SELECT u.id ${OWNERS} AND u.tenant_id = $1 AND lower(u.email) = lower($2)`, [tenantId, email])).rows[0];
    if (!u) return { error: 'not_found' as const };
    await client.query('UPDATE users SET active = true WHERE id = $1', [u.id]);
    await storePassword(client, u.id, password, Date.now());
    await log(client, { tenantId, userId: admin.id, action: 'user.password_reset', entity: 'user', entityId: u.id });
    return { id: u.id as string };
  });
}
const OWNERS = `FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id WHERE r.name = 'Restaurant Group Owner'`;

export async function listTenants(pool: pg.Pool) {
  return withPlatform(pool, async client => {
    const r = await client.query(
      `SELECT t.id, t.name, t.country, t.currency, t.timezone, t.status, p.code AS plan,
              ARRAY(SELECT u.email ${OWNERS} AND u.tenant_id = t.id ORDER BY u.email) AS owners
       FROM tenants t LEFT JOIN subscriptions s ON s.tenant_id = t.id LEFT JOIN plans p ON p.id = s.plan_id
       ORDER BY t.created_at`,
    );
    return r.rows;
  });
}

const TENANT_STATUSES = new Set(['trial', 'active', 'payment_pending', 'past_due', 'grace', 'suspended', 'cancelled', 'expired']);

export async function setTenantStatus(pool: pg.Pool, admin: PgUser, tenantId: string, status: string) {
  if (!TENANT_STATUSES.has(status)) return { error: 'invalid_status' as const };
  return withPlatform(pool, async client => {
    const t = await client.query('UPDATE tenants SET status = $1 WHERE id = $2 RETURNING id, status', [status, tenantId]);
    if (!t.rows[0]) return { error: 'not_found' as const };
    await client.query('UPDATE subscriptions SET status = $1 WHERE tenant_id = $2', [status, tenantId]);
    await log(client, { tenantId, userId: admin.id, action: 'tenant.status', entity: 'tenant', entityId: tenantId });
    return { tenant: t.rows[0] };
  });
}

// On its own this leaves the books alone; use changePlan (finance.ts), which also opens them.
export async function setTenantPlan(db: Db, admin: PgUser, tenantId: string, planCode: string) {
  return withTenant(db, tenantId, async client => {
    const plan = await planByCode(client, planCode);
    if (!plan) return { error: 'unknown_plan' as const };
    await client.query('UPDATE subscriptions SET plan_id = $1 WHERE tenant_id = $2', [plan.id, tenantId]);
    await log(client, { tenantId, userId: admin.id, action: 'tenant.subscription', entity: 'tenant', entityId: tenantId });
    return { ok: true };
  });
}

// ---------- Auth ----------
// scope: null => platform login; a tenant id => tenant login; an exact unique tenant name
// is also accepted, mirroring the in-memory Store's lenient lookup for the login form.
export async function findUserForLogin(pool: pg.Pool, scope: string | null, email: string): Promise<PgUser | undefined> {
  if (scope === null) {
    return withPlatform(pool, async client => {
      const r = await client.query('SELECT id, tenant_id, email, password_hash, active, sessions_valid_from FROM users WHERE tenant_id IS NULL AND lower(email) = lower($1)', [email]);
      return r.rows[0] && toUser(r.rows[0]);
    });
  }
  return withPlatform(pool, async client => {
    let tenantId = scope;
    // A plain tenant name (e.g. "login co") is not valid `uuid` syntax, so `id = $1`
    // would throw on the implicit cast rather than just finding no row - check the shape
    // first instead of relying on a query error, mirroring the in-memory Store's lenient
    // Map-key lookup (which worked for any string, UUID or not).
    const looksLikeUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scope);
    const byId = looksLikeUuid ? await client.query('SELECT id FROM tenants WHERE id = $1', [tenantId]) : { rows: [] };
    if (!byId.rows[0]) {
      const byName = await client.query('SELECT id FROM tenants WHERE lower(name) = lower($1)', [tenantId]);
      if (byName.rows.length !== 1) return undefined;
      tenantId = byName.rows[0].id;
    }
    const r = await client.query('SELECT id, tenant_id, email, password_hash, active, sessions_valid_from FROM users WHERE tenant_id = $1 AND lower(email) = lower($2)', [tenantId, email]);
    return r.rows[0] && toUser(r.rows[0]);
  });
}

function toUser(row: { id: string; tenant_id: string | null; email: string; password_hash: string; active: boolean; sessions_valid_from: Date }): PgUser {
  return { id: row.id, tenantId: row.tenant_id, email: row.email, passwordHash: row.password_hash, active: row.active, sessionsValidFrom: row.sessions_valid_from.getTime() };
}

export { verifyPassword };

export async function permissionsForUser(pool: pg.Pool, user: PgUser): Promise<Set<string>> {
  const run = user.tenantId === null ? withPlatform(pool, c => permissionsOf(c, user.id)) : withTenant(pool, user.tenantId, c => permissionsOf(c, user.id));
  return run;
}

// Looks a user up by id regardless of tenant (platform mode bypasses RLS by design, same
// as the rest of this file's platform-admin operations) - the caller (app.ts's
// authenticate()) is responsible for checking the returned tenantId against the token's
// claims, exactly mirroring the in-memory Store's authenticate() behaviour.
export async function getUserById(pool: pg.Pool, id: string): Promise<PgUser | undefined> {
  return withPlatform(pool, async client => {
    const r = await client.query('SELECT id, tenant_id, email, password_hash, active, sessions_valid_from FROM users WHERE id = $1', [id]);
    return r.rows[0] && toUser(r.rows[0]);
  });
}

export async function logLogin(pool: pg.Pool, user: PgUser, action = 'auth.login') {
  if (user.tenantId === null) {
    await withPlatform(pool, c => log(c, { tenantId: null, userId: user.id, action }));
  } else {
    await withTenant(pool, user.tenantId, c => log(c, { tenantId: user.tenantId, userId: user.id, action }));
  }
}

// ---------- Access check: mirrors app.ts's authorize() exactly (status/module/permission order) ----------
export async function checkAccess(pool: pg.Pool, user: PgUser, module: string, permission: string): Promise<{ user: PgUser; tenantId: string } | { status: number; error: string }> {
  if (!user.tenantId) return { status: 401, error: 'unauthenticated' as const };
  const tenantId = user.tenantId;
  return withTenant(pool, tenantId, async client => {
    const sub = await client.query(
      `SELECT s.status AS sub_status, t.status AS tenant_status, p.id AS plan_id
       FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id JOIN plans p ON p.id = s.plan_id
       WHERE s.tenant_id = $1`,
      [tenantId],
    );
    const row = sub.rows[0];
    if (!row || !ACTIVE_STATUSES.has(row.sub_status) || !ACTIVE_STATUSES.has(row.tenant_status)) return { status: 402, error: 'module_not_available' as const };
    const mod = await client.query('SELECT 1 FROM plan_modules WHERE plan_id = $1 AND module = $2', [row.plan_id, module]);
    if (!mod.rows[0]) return { status: 402, error: 'module_not_available' as const };
    const perms = await permissionsOf(client, user.id);
    if (!perms.has(permission)) return { status: 403, error: 'forbidden' as const };
    return { user, tenantId };
  });
}

// ---------- Org hierarchy ----------
export async function createCompany(pool: pg.Pool, ctx: { user: PgUser; tenantId: string }, input: { name: string; country?: string; currency?: string }) {
  return withTenant(pool, ctx.tenantId, async client => {
    const tenant = await client.query('SELECT country, currency FROM tenants WHERE id = $1', [ctx.tenantId]);
    const limit = await limitFor(client, ctx.tenantId, 'companies');
    if (limit !== undefined) {
      const count = await client.query('SELECT count(*) FROM companies WHERE tenant_id = $1', [ctx.tenantId]);
      if (Number(count.rows[0].count) >= limit) return { error: 'company_limit_reached' as const };
    }
    const r = await client.query(
      'INSERT INTO companies (tenant_id, name, country, currency) VALUES ($1,$2,$3,$4) RETURNING id, tenant_id AS "tenantId", name, country, currency',
      [ctx.tenantId, input.name, input.country ?? tenant.rows[0].country, input.currency ?? tenant.rows[0].currency],
    );
    await log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'company.create', entity: 'company', entityId: r.rows[0].id });
    return r.rows[0];
  });
}

// Used by finance.ts's autoPost to decide whether a tenant's plan includes a module at
// all, independent of subscription/tenant status (auto-posting is a side effect of an
// already-authorized action, not a gate of its own).
export async function planIncludesModule(pool: Db, tenantId: string, module: string): Promise<boolean> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      `SELECT 1 FROM subscriptions s JOIN plan_modules pm ON pm.plan_id = s.plan_id WHERE s.tenant_id = $1 AND pm.module = $2`,
      [tenantId, module],
    );
    return r.rows.length > 0;
  });
}

// Full list of modules a tenant's plan includes - used at login so the web app can hide
// nav/features the plan doesn't cover, instead of showing them and failing at request time.
// Independent of subscription/tenant status (same rationale as planIncludesModule above);
// login itself already fails for a suspended/cancelled tenant before this would be reached.
export async function tenantModules(pool: pg.Pool, tenantId: string): Promise<string[]> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      `SELECT pm.module FROM subscriptions s JOIN plan_modules pm ON pm.plan_id = s.plan_id WHERE s.tenant_id = $1`,
      [tenantId],
    );
    return r.rows.map((row: { module: string }) => row.module);
  });
}

// Holds the subscription row, so that counting and then adding cannot be beaten by a second request.
async function limitFor(client: pg.PoolClient, tenantId: string, key: string): Promise<number | undefined> {
  const r = await client.query(
    `SELECT pl.limit_value FROM subscriptions s JOIN plan_limits pl ON pl.plan_id = s.plan_id WHERE s.tenant_id = $1 AND pl.limit_key = $2 FOR UPDATE OF s`,
    [tenantId, key],
  );
  return r.rows[0] ? Number(r.rows[0].limit_value) : undefined;
}

export async function listCompanies(pool: pg.Pool, tenantId: string) {
  return withTenant(pool, tenantId, async client => (await client.query('SELECT id, tenant_id AS "tenantId", name, country, currency FROM companies ORDER BY name')).rows);
}

export async function createBrand(pool: pg.Pool, ctx: { user: PgUser; tenantId: string }, input: { name: string; companyId: string }) {
  return withTenant(pool, ctx.tenantId, async client => {
    const company = await client.query('SELECT id FROM companies WHERE id = $1', [input.companyId]);
    if (!company.rows[0]) return { error: 'invalid_input' as const };
    const limit = await limitFor(client, ctx.tenantId, 'brands');
    if (limit !== undefined) {
      const count = await client.query('SELECT count(*) FROM brands WHERE tenant_id = $1', [ctx.tenantId]);
      if (Number(count.rows[0].count) >= limit) return { error: 'brand_limit_reached' as const };
    }
    const r = await client.query(
      'INSERT INTO brands (tenant_id, company_id, name) VALUES ($1,$2,$3) RETURNING id, tenant_id AS "tenantId", company_id AS "companyId", name',
      [ctx.tenantId, input.companyId, input.name],
    );
    await log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'brand.create', entity: 'brand', entityId: r.rows[0].id });
    return r.rows[0];
  });
}

export async function listBrands(pool: pg.Pool, tenantId: string) {
  return withTenant(pool, tenantId, async client => (await client.query('SELECT id, tenant_id AS "tenantId", company_id AS "companyId", name FROM brands ORDER BY name')).rows);
}

// brandId is optional: when given, it must belong to the tenant and companyId is derived
// from it (mirrors the in-memory Store's outlet creation exactly).
export async function createOutlet(pool: pg.Pool, ctx: { user: PgUser; tenantId: string }, input: { name: string; brandId?: string }) {
  return withTenant(pool, ctx.tenantId, async client => {
    let brandId: string | undefined, companyId: string | undefined;
    if (input.brandId !== undefined) {
      const brand = await client.query('SELECT id, company_id FROM brands WHERE id = $1', [input.brandId]);
      if (!brand.rows[0]) return { error: 'invalid_brand' as const };
      brandId = brand.rows[0].id;
      companyId = brand.rows[0].company_id;
    }
    const limit = await limitFor(client, ctx.tenantId, 'outlets');
    if (limit !== undefined) {
      const count = await client.query('SELECT count(*) FROM outlets WHERE tenant_id = $1', [ctx.tenantId]);
      if (Number(count.rows[0].count) >= limit) return { error: 'outlet_limit_reached' as const };
    }
    // timezone/currency are not tracked at the outlet level anywhere in the application
    // yet (store.ts's Outlet type has no such fields either) - left NULL, not faked.
    const r = await client.query(
      'INSERT INTO outlets (tenant_id, company_id, brand_id, name) VALUES ($1,$2,$3,$4) RETURNING id, tenant_id AS "tenantId", company_id AS "companyId", brand_id AS "brandId", name',
      [ctx.tenantId, companyId ?? null, brandId ?? null, input.name],
    );
    await log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'outlet.create', entity: 'outlet', entityId: r.rows[0].id });
    return r.rows[0];
  });
}

export async function listOutlets(pool: pg.Pool, tenantId: string) {
  return withTenant(pool, tenantId, async client => (await client.query('SELECT id, tenant_id AS "tenantId", company_id AS "companyId", brand_id AS "brandId", name, qr_mode AS "qrMode", service_bp AS "serviceBp", taxes, tax_included AS "taxIncluded", tax_number AS "taxNumber", stay_rates AS "stayRates" FROM outlets ORDER BY name')).rows);
}

// For orders made from now on. Orders already made keep the rates they were made with.
export async function setOutletCharges(pool: Db, ctx: { user: PgUser; tenantId: string }, id: string, c: Rates & { taxNumber: string | null }) {
  return withTenant(pool, ctx.tenantId, async client => {
    const r = await client.query('UPDATE outlets SET service_bp = $2, taxes = $3, tax_included = $4, tax_number = $5 WHERE id = $1 RETURNING id', [id, c.serviceBp, JSON.stringify(c.taxes), c.taxIncluded, c.taxNumber]);
    if (!r.rows[0]) return undefined;
    await log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'outlet.charges', entity: 'outlet', entityId: id });
    return c;
  });
}

// The same for rooms and extras, for bookings made from now on.
export async function setStayCharges(pool: Db, ctx: { user: PgUser; tenantId: string }, id: string, { taxNumber, ...rates }: Rates & { taxNumber: string | null }) {
  return withTenant(pool, ctx.tenantId, async client => {
    const r = await client.query('UPDATE outlets SET stay_rates = $2, tax_number = $3 WHERE id = $1 RETURNING id', [id, JSON.stringify(rates), taxNumber]);
    if (!r.rows[0]) return undefined;
    await log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'outlet.stay_charges', entity: 'outlet', entityId: id });
    return { ...rates, taxNumber };
  });
}

// The current calendar day where the tenant is.
export async function tenantToday(pool: Db, tenantId: string): Promise<string> {
  return withTenant(pool, tenantId, async client => (await client.query('SELECT (now() AT TIME ZONE timezone)::date AS today FROM tenants WHERE id = $1', [tenantId])).rows[0].today);
}

export async function isTimezone(pool: pg.Pool, name: string): Promise<boolean> {
  return (await pool.query('SELECT 1 FROM pg_timezone_names WHERE name = $1', [name])).rows.length > 0;
}

export async function getOutlet(pool: Db, tenantId: string, id: string) {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT id, tenant_id AS "tenantId", company_id AS "companyId", brand_id AS "brandId", name FROM outlets WHERE id = $1', [id]);
    return r.rows[0];
  });
}

// ---------- Roles & users ----------
async function permissionsOfUser(client: pg.PoolClient, userId: string): Promise<Set<string>> {
  return permissionsOf(client, userId);
}

// A caller may only grant permissions they hold themselves - mirrors the in-memory
// Store's canGrant() exactly.
async function canGrant(client: pg.PoolClient, grantor: PgUser, perms: string[]): Promise<boolean> {
  const own = await permissionsOfUser(client, grantor.id);
  return perms.every(p => own.has(p));
}

// Matches the in-memory Store's shape exactly, including each role's permissions array.
export async function listRoles(pool: pg.Pool, tenantId: string) {
  return withTenant(pool, tenantId, async client => {
    const roles = await client.query('SELECT id, tenant_id AS "tenantId", name FROM roles WHERE tenant_id IS NOT NULL ORDER BY name');
    const perms = await client.query(
      `SELECT rp.role_id, rp.permission FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE r.tenant_id = $1`,
      [tenantId],
    );
    const permsByRole = new Map<string, string[]>();
    for (const row of perms.rows as { role_id: string; permission: string }[]) {
      const list = permsByRole.get(row.role_id) ?? [];
      list.push(row.permission);
      permsByRole.set(row.role_id, list);
    }
    return roles.rows.map((r: { id: string }) => ({ ...r, permissions: permsByRole.get(r.id) ?? [] }));
  });
}

export async function createRole(pool: pg.Pool, ctx: { user: PgUser; tenantId: string }, input: { name: string; permissions: string[] }) {
  return withTenant(pool, ctx.tenantId, async client => {
    if (!(await canGrant(client, ctx.user, input.permissions))) return { error: 'cannot_grant_permissions_you_do_not_hold' as const };
    const r = await client.query('INSERT INTO roles (tenant_id, name) VALUES ($1,$2) RETURNING id, tenant_id AS "tenantId", name', [ctx.tenantId, input.name]);
    const perms = [...new Set(input.permissions)];
    for (const p of perms) await client.query('INSERT INTO role_permissions (role_id, permission) VALUES ($1,$2)', [r.rows[0].id, p]);
    await log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'role.create', entity: 'role', entityId: r.rows[0].id });
    return { ...r.rows[0], permissions: perms };
  });
}

// Matches the in-memory Store's shape exactly (every field except passwordHash),
// including roleIds, which the original spreads from the user record.
export async function listUsers(pool: pg.Pool, tenantId: string) {
  return withTenant(pool, tenantId, async client => {
    const users = await client.query(`SELECT id, tenant_id AS "tenantId", email, active FROM users WHERE ${MINE} ORDER BY email`);
    const roles = await client.query(
      `SELECT ur.user_id, ur.role_id FROM user_roles ur JOIN users u ON u.id = ur.user_id WHERE u.tenant_id = $1`,
      [tenantId],
    );
    const roleIdsByUser = new Map<string, string[]>();
    for (const row of roles.rows as { user_id: string; role_id: string }[]) {
      const list = roleIdsByUser.get(row.user_id) ?? [];
      list.push(row.role_id);
      roleIdsByUser.set(row.user_id, list);
    }
    return users.rows.map((u: { id: string }) => ({ ...u, roleIds: roleIdsByUser.get(u.id) ?? [] }));
  });
}

export async function createUser(pool: pg.Pool, ctx: { user: PgUser; tenantId: string }, input: { email: string; password: string; roleIds: string[] }) {
  return withTenant(pool, ctx.tenantId, async client => {
    const roles = await client.query('SELECT id, tenant_id FROM roles WHERE id = ANY($1::uuid[])', [input.roleIds]);
    if (roles.rows.length !== input.roleIds.length || roles.rows.some((r: { tenant_id: string }) => r.tenant_id !== ctx.tenantId)) {
      return { error: 'invalid_role' as const };
    }
    const rolePerms = new Set<string>();
    for (const role of roles.rows) for (const p of await permissionsOfRole(client, role.id)) rolePerms.add(p);
    if (!(await canGrant(client, ctx.user, [...rolePerms]))) return { error: 'cannot_grant_permissions_you_do_not_hold' as const };
    const existing = await client.query('SELECT id FROM users WHERE tenant_id = $1 AND lower(email) = lower($2)', [ctx.tenantId, input.email]);
    if (existing.rows[0]) return { error: 'email_in_use' as const };
    const limit = await limitFor(client, ctx.tenantId, 'users');
    if (limit !== undefined) {
      const count = await client.query('SELECT count(*) FROM users WHERE tenant_id = $1 AND active', [ctx.tenantId]);
      if (Number(count.rows[0].count) >= limit) return { error: 'user_limit_reached' as const };
    }
    const r = await client.query(
      'INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,$2,$3) RETURNING id',
      [ctx.tenantId, input.email, hashPassword(input.password)],
    );
    for (const roleId of input.roleIds) await client.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1,$2)', [r.rows[0].id, roleId]);
    await log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'user.create', entity: 'user', entityId: r.rows[0].id });
    return { id: r.rows[0].id as string, email: input.email, roleIds: input.roleIds };
  });
}

async function permissionsOfRole(client: pg.PoolClient, roleId: string): Promise<string[]> {
  const r = await client.query('SELECT permission FROM role_permissions WHERE role_id = $1', [roleId]);
  return r.rows.map((row: { permission: string }) => row.permission);
}

type UserErr = { error: 'not_found' | 'cannot_change_own_access' | 'cannot_manage_user_with_more_access' | 'user_limit_reached' };

// Someone may only manage accounts whose permissions they hold themselves. Without this, a
// supervisor able to reset passwords could take over the owner's account.
async function manageableUser(client: pg.PoolClient, ctx: { user: PgUser; tenantId: string }, targetId: string): Promise<UserErr | undefined> {
  const target = await client.query('SELECT id FROM users WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [targetId, ctx.tenantId]);
  if (!target.rows[0]) return { error: 'not_found' };
  // Compared after loading: the id in the URL may differ in letter case and still be the same person.
  if (target.rows[0].id === ctx.user.id) return { error: 'cannot_change_own_access' };
  if (!(await canGrant(client, ctx.user, [...await permissionsOf(client, targetId)]))) return { error: 'cannot_manage_user_with_more_access' };
  return undefined;
}

export async function setUserActive(pool: pg.Pool, ctx: { user: PgUser; tenantId: string }, targetId: string, active: boolean): Promise<UserErr | { id: string; active: boolean }> {
  return withTenant(pool, ctx.tenantId, async client => {
    const denied = await manageableUser(client, ctx, targetId);
    if (denied) return denied;
    if (active) {
      const limit = await limitFor(client, ctx.tenantId, 'users');
      const count = await client.query('SELECT count(*) FROM users WHERE tenant_id = $1 AND active AND id <> $2', [ctx.tenantId, targetId]);
      if (limit !== undefined && Number(count.rows[0].count) >= limit) return { error: 'user_limit_reached' };
    }
    // Whoever was signed in stays out when access is turned on again.
    await client.query('UPDATE users SET active = $2, sessions_valid_from = CASE WHEN $2 THEN sessions_valid_from ELSE now() END WHERE id = $1', [targetId, active]);
    await log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: active ? 'user.reactivate' : 'user.deactivate', entity: 'user', entityId: targetId });
    return { id: targetId, active };
  });
}

export async function resetUserPassword(pool: pg.Pool, ctx: { user: PgUser; tenantId: string }, targetId: string, password: string): Promise<UserErr | { id: string }> {
  return withTenant(pool, ctx.tenantId, async client => {
    const denied = await manageableUser(client, ctx, targetId);
    if (denied) return denied;
    await storePassword(client, targetId, password, Date.now());
    await log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'user.password_reset', entity: 'user', entityId: targetId });
    return { id: targetId };
  });
}

export async function changeOwnPassword(pool: pg.Pool, user: PgUser, password: string, now: number) {
  const run = (client: pg.PoolClient) => storePassword(client, user.id, password, now)
    .then(() => log(client, { tenantId: user.tenantId, userId: user.id, action: 'user.password_change', entity: 'user', entityId: user.id }));
  await (user.tenantId === null ? withPlatform(pool, run) : withTenant(pool, user.tenantId, run));
}

// Also signs the account out everywhere: tokens from sessions started before `now` stop working.
async function storePassword(client: pg.PoolClient, userId: string, password: string, now: number) {
  await client.query('UPDATE users SET password_hash = $2, sessions_valid_from = $3 WHERE id = $1', [userId, hashPassword(password), new Date(now)]);
}
