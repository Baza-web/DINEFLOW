// Postgres-backed foundation layer: tenants, plans/subscriptions, org hierarchy,
// users/roles/permissions, audit log. Mirrors the behaviour of the in-memory Store's
// equivalent methods (apps/api/src/store.ts) exactly, so it can later replace them in
// app.ts without changing semantics - see docs/ARCHITECTURE.md for what's wired up.
import type pg from 'pg';
import { withPlatform, withTenant } from './db.ts';
import { hashPassword, verifyPassword } from './auth.ts';

const ACTIVE_STATUSES = new Set(['trial', 'active', 'grace']);

export interface PgUser { id: string; tenantId: string | null; email: string; passwordHash: string; active: boolean }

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

export async function auditFor(pool: pg.Pool, tenantId: string) {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT tenant_id, user_id, action, entity, entity_id, at FROM audit_log ORDER BY id');
    return r.rows;
  });
}

// ---------- Plans (global catalogue - seeded once, not tenant-scoped data) ----------
export async function seedPlans(pool: pg.Pool, plans: { code: string; name: string; modules: string[]; limits: Record<string, number> }[]) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const p of plans) {
      const existing = await client.query('SELECT id FROM plans WHERE code = $1', [p.code]);
      const planId = existing.rows[0]?.id ?? (await client.query('INSERT INTO plans (code, name) VALUES ($1,$2) RETURNING id', [p.code, p.name])).rows[0].id;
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

export async function listTenants(pool: pg.Pool) {
  return withPlatform(pool, async client => {
    const r = await client.query(
      `SELECT t.id, t.name, t.country, t.currency, t.timezone, t.status, p.code AS plan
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

export async function setTenantPlan(pool: pg.Pool, admin: PgUser, tenantId: string, planCode: string) {
  return withPlatform(pool, async client => {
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
      const r = await client.query('SELECT id, tenant_id, email, password_hash, active FROM users WHERE tenant_id IS NULL AND email = $1', [email]);
      return r.rows[0] && toUser(r.rows[0]);
    });
  }
  return withPlatform(pool, async client => {
    let tenantId = scope;
    const byId = await client.query('SELECT id FROM tenants WHERE id = $1', [tenantId]);
    if (!byId.rows[0]) {
      const byName = await client.query('SELECT id FROM tenants WHERE lower(name) = lower($1)', [tenantId]);
      if (byName.rows.length !== 1) return undefined;
      tenantId = byName.rows[0].id;
    }
    const r = await client.query('SELECT id, tenant_id, email, password_hash, active FROM users WHERE tenant_id = $1 AND email = $2', [tenantId, email]);
    return r.rows[0] && toUser(r.rows[0]);
  });
}

function toUser(row: { id: string; tenant_id: string | null; email: string; password_hash: string; active: boolean }): PgUser {
  return { id: row.id, tenantId: row.tenant_id, email: row.email, passwordHash: row.password_hash, active: row.active };
}

export { verifyPassword };

export async function permissionsForUser(pool: pg.Pool, user: PgUser): Promise<Set<string>> {
  const run = user.tenantId === null ? withPlatform(pool, c => permissionsOf(c, user.id)) : withTenant(pool, user.tenantId, c => permissionsOf(c, user.id));
  return run;
}

// ---------- Access check: mirrors app.ts's authorize() exactly (status/module/permission order) ----------
export async function checkAccess(pool: pg.Pool, user: PgUser, module: string, permission: string) {
  if (!user.tenantId) return { status: 401, error: 'unauthenticated' as const };
  return withTenant(pool, user.tenantId, async client => {
    const sub = await client.query(
      `SELECT s.status AS sub_status, t.status AS tenant_status, p.id AS plan_id
       FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id JOIN plans p ON p.id = s.plan_id
       WHERE s.tenant_id = $1`,
      [user.tenantId],
    );
    const row = sub.rows[0];
    if (!row || !ACTIVE_STATUSES.has(row.sub_status) || !ACTIVE_STATUSES.has(row.tenant_status)) return { status: 402, error: 'module_not_available' as const };
    const mod = await client.query('SELECT 1 FROM plan_modules WHERE plan_id = $1 AND module = $2', [row.plan_id, module]);
    if (!mod.rows[0]) return { status: 402, error: 'module_not_available' as const };
    const perms = await permissionsOf(client, user.id);
    if (!perms.has(permission)) return { status: 403, error: 'forbidden' as const };
    return { user, tenantId: user.tenantId };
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
      'INSERT INTO companies (tenant_id, name, country, currency) VALUES ($1,$2,$3,$4) RETURNING id, tenant_id, name, country, currency',
      [ctx.tenantId, input.name, input.country ?? tenant.rows[0].country, input.currency ?? tenant.rows[0].currency],
    );
    await log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'company.create', entity: 'company', entityId: r.rows[0].id });
    return r.rows[0];
  });
}

async function limitFor(client: pg.PoolClient, tenantId: string, key: string): Promise<number | undefined> {
  const r = await client.query(
    `SELECT pl.limit_value FROM subscriptions s JOIN plan_limits pl ON pl.plan_id = s.plan_id WHERE s.tenant_id = $1 AND pl.limit_key = $2`,
    [tenantId, key],
  );
  return r.rows[0] ? Number(r.rows[0].limit_value) : undefined;
}

export async function listCompanies(pool: pg.Pool, tenantId: string) {
  return withTenant(pool, tenantId, async client => (await client.query('SELECT id, tenant_id, name, country, currency FROM companies ORDER BY name')).rows);
}
