import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type pg from 'pg';
import { signToken, verifyToken } from './auth.ts';
import { inventoryRoutes } from './inventory.ts';
import { financeRoutes } from './finance.ts';
import { procurementRoutes } from './procurement.ts';
import { restaurantRoutes } from './restaurant.ts';
import { franchiseRoutes } from './franchise.ts';
import type { Store } from './store.ts';
import * as F from './foundation.ts';

const TENANT_STATUSES = new Set(['trial', 'active', 'payment_pending', 'past_due', 'grace', 'suspended', 'cancelled', 'expired']);

export const OWNER_PERMISSIONS = [
  'org.company.view', 'org.company.create', 'org.brand.view', 'org.brand.create',
  'org.outlet.view', 'org.outlet.create', 'iam.role.view', 'iam.role.create',
  'iam.user.view', 'iam.user.create', 'iam.user.deactivate',
  'menu.item.view', 'menu.item.create', 'menu.item.price',
  'pos.order.view', 'pos.order.create', 'pos.order.status',
  'pos.payment.create', 'pos.payment.verify',
  'kds.ticket.view', 'kds.ticket.update',
  'inv.ingredient.view', 'inv.ingredient.create', 'inv.stock.view', 'inv.stock.receive', 'inv.stock.adjust', 'inv.stock.transfer', 'inv.stock.count',
  'inv.recipe.set', 'report.food_cost.view',
  'fin.account.view', 'fin.account.manage', 'fin.journal.view', 'fin.journal.post', 'fin.journal.reverse', 'fin.report.view',
  'proc.supplier.view', 'proc.supplier.manage', 'proc.po.view', 'proc.po.create', 'proc.po.approve', 'proc.po.receive', 'proc.po.cancel',
  // The franchisor/franchisee boundary on royalty computation is enforced in franchise-pg.ts's
  // computeRoyaltyStatement itself (whoever isn't the agreement's franchisor gets 'forbidden'
  // regardless of permissions held), not by withholding this permission from one side - same
  // pattern as every other module's owner getting the full set of its own tenant's permissions.
  'franchise.agreement.view', 'franchise.royalty.view', 'franchise.royalty.compute',
];

type Ctx = { user: F.PgUser; tenantId: string };
type Denied = { status: number; error: string };

export interface AppOptions { corsOrigin?: string; loginLimit?: number }

// `pool` now backs every business-domain entity too (menu/orders/KDS, inventory,
// procurement, finance), not just foundation.ts's tenants/org/users/roles/audit - `store` is
// dead weight nothing reads or writes anymore, kept only because removing it is a separate
// cleanup (see docs/ARCHITECTURE.md's finance-migration section and the DEV_REGISTER.md
// follow-up row), not part of any one module's own migration.
export function createApp(store: Store, pool: pg.Pool, secret: string, opts: AppOptions = {}): Server {
  const attempts = new Map<string, { count: number; resetAt: number }>();
  const loginLimit = opts.loginLimit ?? 10;
  const tooManyAttempts = (key: string) => {
    const now = Date.now();
    const a = attempts.get(key);
    if (!a || a.resetAt < now) { attempts.set(key, { count: 1, resetAt: now + 60_000 }); return false; }
    return ++a.count > loginLimit;
  };

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    return raw ? JSON.parse(raw) : {};
  };

  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

  async function authenticate(req: IncomingMessage): Promise<F.PgUser | null> {
    const header = req.headers.authorization ?? '';
    const claims = header.startsWith('Bearer ') ? verifyToken(header.slice(7), secret) : null;
    const user = claims && (await F.getUserById(pool, claims.sub));
    if (!claims || !user || !user.active || user.tenantId !== claims.tid) return null;
    return user;
  }

  // Order: authenticate -> tenant (token only) -> entitlement -> permission.
  // checkAccess() mirrors this exactly, including the 401-if-no-tenant case.
  async function authorize(req: IncomingMessage, module: string, permission: string): Promise<Ctx | Denied> {
    const user = await authenticate(req);
    if (!user) return { status: 401, error: 'unauthenticated' };
    return F.checkAccess(pool, user, module, permission);
  }

  async function authorizePlatform(req: IncomingMessage, permission: string): Promise<F.PgUser | Denied> {
    const user = await authenticate(req);
    if (!user || user.tenantId !== null) return { status: 401, error: 'unauthenticated' };
    const perms = await F.permissionsForUser(pool, user);
    return perms.has(permission) ? user : { status: 403, error: 'forbidden' };
  }

  return createServer(async (req, res) => {
    if (opts.corsOrigin) {
      res.setHeader('access-control-allow-origin', opts.corsOrigin);
      res.setHeader('access-control-allow-headers', 'authorization, content-type');
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      res.setHeader('vary', 'origin');
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    }
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      const route = `${req.method} ${url.pathname}`;
      const match = (pattern: RegExp) => url.pathname.match(pattern);

      if (route === 'GET /health') return send(res, 200, { ok: true });

      if (route === 'POST /auth/login') {
        const { tenantId, email, password } = await readJson(req);
        if (tooManyAttempts(`${req.socket.remoteAddress}|${String(email).toLowerCase()}`)) return send(res, 429, { error: 'too_many_attempts' });
        // Accept a tenant id, or an exact, unique tenant name (for the login form).
        const scope: string | null | undefined = tenantId === 'platform' ? null : str(tenantId);
        const user = scope !== undefined && str(email) ? await F.findUserForLogin(pool, scope, email as string) : undefined;
        if (!user || !user.active || typeof password !== 'string' || !F.verifyPassword(password, user.passwordHash)) {
          return send(res, 401, { error: 'invalid_credentials' });
        }
        await F.logLogin(pool, user);
        const token = signToken({ sub: user.id, tid: user.tenantId, exp: Math.floor(Date.now() / 1000) + 900 }, secret);
        const tenant = user.tenantId ? await F.getTenant(pool, user.tenantId) : undefined;
        const permissions = await F.permissionsForUser(pool, user);
        const modules = user.tenantId ? await F.tenantModules(pool, user.tenantId) : [];
        return send(res, 200, { token, tenantId: user.tenantId, currency: tenant?.currency, permissions: [...permissions], modules });
      }

      // ---------- Platform administration ----------
      if (url.pathname.startsWith('/platform/')) {
        const admin = await authorizePlatform(req, 'platform.tenant.manage');
        if ('error' in admin) return send(res, admin.status, { error: admin.error });

        if (route === 'GET /platform/tenants') {
          return send(res, 200, await F.listTenants(pool));
        }

        if (route === 'POST /platform/tenants') {
          const b = await readJson(req);
          const [name, country, currency, timezone, planCode, ownerEmail] =
            ['name', 'country', 'currency', 'timezone', 'planCode', 'ownerEmail'].map(k => str(b[k]));
          if (!name || !country || !currency || !timezone || !planCode || !ownerEmail || typeof b.ownerPassword !== 'string' || b.ownerPassword.length < 8) {
            return send(res, 400, { error: 'invalid_input' });
          }
          const r = await F.createTenant(pool, admin, { name, country, currency, timezone, planCode, ownerEmail, ownerPassword: b.ownerPassword, ownerPermissions: [...OWNER_PERMISSIONS] });
          if ('error' in r) return send(res, 400, { error: r.error });
          return send(res, 201, r);
        }

        const t = match(/^\/platform\/tenants\/([\w-]+)\/(status|subscription)$/);
        if (t && req.method === 'POST') {
          const existing = await F.getTenant(pool, t[1]);
          if (!existing) return send(res, 404, { error: 'not_found' });
          const b = await readJson(req);
          if (t[2] === 'status') {
            const status = str(b.status);
            if (!status || !TENANT_STATUSES.has(status)) return send(res, 400, { error: 'invalid_status' });
            const r = await F.setTenantStatus(pool, admin, t[1], status);
            if ('error' in r) return send(res, 400, { error: r.error });
          } else {
            const planCode = str(b.planCode);
            if (!planCode) return send(res, 400, { error: 'unknown_plan' });
            const r = await F.setTenantPlan(pool, admin, t[1], planCode);
            if ('error' in r) return send(res, 400, { error: r.error });
          }
          const full = await F.getTenant(pool, t[1]);
          const tenant = { id: full.id, name: full.name, country: full.country, currency: full.currency, timezone: full.timezone, status: full.status };
          const subscription = { tenantId: full.id, planCode: full.plan, status: full.subscription_status };
          return send(res, 200, { tenant, subscription });
        }
        return send(res, 404, { error: 'not_found' });
      }

      // ---------- Organisation ----------
      const lists: Record<string, [string, (tenantId: string) => Promise<unknown>]> = {
        '/companies': ['org.company.view', tid => F.listCompanies(pool, tid)],
        '/brands': ['org.brand.view', tid => F.listBrands(pool, tid)],
        '/outlets': ['org.outlet.view', tid => F.listOutlets(pool, tid)],
      };
      if (req.method === 'GET' && lists[url.pathname]) {
        const ctx = await authorize(req, 'organisation', lists[url.pathname][0]);
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        return send(res, 200, await lists[url.pathname][1](ctx.tenantId));
      }

      if (route === 'POST /companies') {
        const ctx = await authorize(req, 'organisation', 'org.company.create');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const b = await readJson(req);
        const name = str(b.name);
        if (!name) return send(res, 400, { error: 'invalid_name' });
        const r = await F.createCompany(pool, ctx, { name, country: str(b.country), currency: str(b.currency) });
        if ('error' in r) return send(res, 402, { error: r.error });
        return send(res, 201, r);
      }

      if (route === 'POST /brands') {
        const ctx = await authorize(req, 'organisation', 'org.brand.create');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const b = await readJson(req);
        const name = str(b.name);
        const companyId = str(b.companyId);
        if (!name || !companyId) return send(res, 400, { error: 'invalid_input' });
        const r = await F.createBrand(pool, ctx, { name, companyId });
        if ('error' in r) return send(res, r.error === 'brand_limit_reached' ? 402 : 400, { error: r.error });
        return send(res, 201, r);
      }

      if (route === 'POST /outlets') {
        const ctx = await authorize(req, 'organisation', 'org.outlet.create');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const b = await readJson(req);
        const name = str(b.name);
        if (!name) return send(res, 400, { error: 'invalid_name' });
        // Any tenantId in the body is ignored on purpose. Presence (not type) matters here,
        // matching the original's `b.brandId !== undefined` + `String(b.brandId)` coercion -
        // a malformed non-string brandId must still be treated as "one was supplied" so it
        // fails validation inside createOutlet, not silently create a brand-less outlet.
        const r = await F.createOutlet(pool, ctx, { name, brandId: b.brandId !== undefined ? String(b.brandId) : undefined });
        if ('error' in r) return send(res, r.error === 'outlet_limit_reached' ? 402 : 400, { error: r.error });
        return send(res, 201, r);
      }

      const o = match(/^\/outlets\/([\w-]+)$/);
      if (o && req.method === 'GET') {
        const ctx = await authorize(req, 'organisation', 'org.outlet.view');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const outlet = await F.getOutlet(pool, ctx.tenantId, o[1]);
        return outlet ? send(res, 200, outlet) : send(res, 404, { error: 'not_found' });
      }

      // ---------- Users & roles ----------
      if (route === 'GET /roles') {
        const ctx = await authorize(req, 'organisation', 'iam.role.view');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        return send(res, 200, await F.listRoles(pool, ctx.tenantId));
      }

      if (route === 'POST /roles') {
        const ctx = await authorize(req, 'organisation', 'iam.role.create');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const b = await readJson(req);
        const name = str(b.name);
        const perms = Array.isArray(b.permissions) && b.permissions.every(p => typeof p === 'string') ? (b.permissions as string[]) : undefined;
        if (!name || !perms) return send(res, 400, { error: 'invalid_input' });
        const r = await F.createRole(pool, ctx, { name, permissions: perms });
        if ('error' in r) return send(res, 403, { error: r.error });
        return send(res, 201, r);
      }

      if (route === 'GET /users') {
        const ctx = await authorize(req, 'organisation', 'iam.user.view');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        return send(res, 200, await F.listUsers(pool, ctx.tenantId));
      }

      if (route === 'POST /users') {
        const ctx = await authorize(req, 'organisation', 'iam.user.create');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const b = await readJson(req);
        const email = str(b.email);
        const roleIds = Array.isArray(b.roleIds) && b.roleIds.every(r => typeof r === 'string') ? (b.roleIds as string[]) : undefined;
        if (!email || !roleIds || typeof b.password !== 'string' || b.password.length < 8) return send(res, 400, { error: 'invalid_input' });
        const r = await F.createUser(pool, ctx, { email, password: b.password, roleIds });
        if ('error' in r) {
          const status = r.error === 'invalid_role' ? 400 : r.error === 'cannot_grant_permissions_you_do_not_hold' ? 403 : r.error === 'email_in_use' ? 409 : 402;
          return send(res, status, { error: r.error });
        }
        return send(res, 201, r);
      }

      const u = match(/^\/users\/([\w-]+)\/deactivate$/);
      if (u && req.method === 'POST') {
        const ctx = await authorize(req, 'organisation', 'iam.user.deactivate');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const r = await F.deactivateUser(pool, ctx, u[1]);
        if ('error' in r) return send(res, 404, { error: r.error });
        return send(res, 200, r);
      }

      const deps = { store, pool, authorize, authorizePlatform, send, readJson, str };
      if (await restaurantRoutes(deps, req, res, url.pathname)) return;
      if (await inventoryRoutes(deps, req, res, url)) return;
      if (await procurementRoutes(deps, req, res, url.pathname)) return;
      if (await financeRoutes(deps, req, res, url.pathname)) return;
      if (await franchiseRoutes(deps, req, res, url.pathname)) return;

      send(res, 404, { error: 'not_found' });
    } catch {
      send(res, 400, { error: 'bad_request' });
    }
  });
}
