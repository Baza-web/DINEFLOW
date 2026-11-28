import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { hashPassword, signToken, verifyPassword, verifyToken } from './auth.ts';
import { inventoryRoutes } from './inventory.ts';
import { financeRoutes } from './finance.ts';
import { procurementRoutes } from './procurement.ts';
import { restaurantRoutes } from './restaurant.ts';
import type { Store, User } from './store.ts';

const ACTIVE_STATUSES = new Set(['trial', 'active', 'grace']);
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
];

type Ctx = { user: User; tenantId: string };
type Denied = { status: number; error: string };

export interface AppOptions { corsOrigin?: string; loginLimit?: number }

export function createApp(store: Store, secret: string, opts: AppOptions = {}): Server {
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

  function authenticate(req: IncomingMessage) {
    const header = req.headers.authorization ?? '';
    const claims = header.startsWith('Bearer ') ? verifyToken(header.slice(7), secret) : null;
    const user = claims && store.users.get(claims.sub);
    if (!claims || !user || !user.active || user.tenantId !== claims.tid) return null;
    return user;
  }

  // Order: authenticate -> tenant (token only) -> entitlement -> permission.
  function authorize(req: IncomingMessage, module: string, permission: string): Ctx | Denied {
    const user = authenticate(req);
    if (!user || !user.tenantId) return { status: 401, error: 'unauthenticated' };
    const sub = store.subscriptions.get(user.tenantId);
    const plan = sub && store.plans.get(sub.planCode);
    const tenant = store.tenants.get(user.tenantId);
    if (!sub || !plan || !ACTIVE_STATUSES.has(sub.status) || (tenant && !ACTIVE_STATUSES.has(tenant.status)) || !plan.modules.includes(module)) {
      return { status: 402, error: 'module_not_available' };
    }
    if (!store.permissionsOf(user).has(permission)) return { status: 403, error: 'forbidden' };
    return { user, tenantId: user.tenantId };
  }

  function authorizePlatform(req: IncomingMessage, permission: string): User | Denied {
    const user = authenticate(req);
    if (!user || user.tenantId !== null) return { status: 401, error: 'unauthenticated' };
    return store.permissionsOf(user).has(permission) ? user : { status: 403, error: 'forbidden' };
  }

  const limitReached = (tenantId: string, key: string, current: number) => {
    const sub = store.subscriptions.get(tenantId);
    const limit = sub && store.plans.get(sub.planCode)?.limits[key];
    return limit !== undefined && current >= limit;
  };

  // A caller may only grant permissions they hold themselves.
  const canGrant = (grantor: User, perms: string[]) => {
    const own = store.permissionsOf(grantor);
    return perms.every(p => own.has(p));
  };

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
        let scope: string | null | undefined = tenantId === 'platform' ? null : str(tenantId);
        if (scope && !store.tenants.has(scope)) {
          const byName = [...store.tenants.values()].filter(t => t.name.toLowerCase() === scope!.toLowerCase());
          if (byName.length === 1) scope = byName[0].id;
        }
        const user = scope !== undefined && str(email) ? store.userByEmail(scope, email as string) : undefined;
        if (!user || !user.active || typeof password !== 'string' || !verifyPassword(password, user.passwordHash)) {
          return send(res, 401, { error: 'invalid_credentials' });
        }
        store.log({ tenantId: user.tenantId, userId: user.id, action: 'auth.login' });
        const token = signToken({ sub: user.id, tid: user.tenantId, exp: Math.floor(Date.now() / 1000) + 900 }, secret);
        return send(res, 200, { token, tenantId: user.tenantId, currency: user.tenantId ? store.tenants.get(user.tenantId)?.currency : undefined, permissions: [...store.permissionsOf(user)] });
      }

      // ---------- Platform administration ----------
      if (url.pathname.startsWith('/platform/')) {
        const admin = authorizePlatform(req, 'platform.tenant.manage');
        if ('error' in admin) return send(res, admin.status, { error: admin.error });

        if (route === 'GET /platform/tenants') {
          return send(res, 200, [...store.tenants.values()].map(t => ({ ...t, plan: store.subscriptions.get(t.id)?.planCode })));
        }

        if (route === 'POST /platform/tenants') {
          const b = await readJson(req);
          const [name, country, currency, timezone, planCode, ownerEmail] =
            ['name', 'country', 'currency', 'timezone', 'planCode', 'ownerEmail'].map(k => str(b[k]));
          if (!name || !country || !currency || !timezone || !planCode || !ownerEmail || typeof b.ownerPassword !== 'string' || b.ownerPassword.length < 8) {
            return send(res, 400, { error: 'invalid_input' });
          }
          if (!store.plans.has(planCode)) return send(res, 400, { error: 'unknown_plan' });
          const tenant = { id: store.id('tenant'), name, country, currency, timezone, status: 'trial' };
          store.tenants.set(tenant.id, tenant);
          store.subscriptions.set(tenant.id, { tenantId: tenant.id, planCode, status: 'trial' });
          const roleId = store.id('role');
          store.roles.set(roleId, { id: roleId, tenantId: tenant.id, name: 'Restaurant Group Owner', permissions: [...OWNER_PERMISSIONS] });
          const owner = { id: store.id('user'), tenantId: tenant.id, email: ownerEmail, passwordHash: hashPassword(b.ownerPassword), active: true, roleIds: [roleId] };
          store.users.set(owner.id, owner);
          store.log({ tenantId: tenant.id, userId: admin.id, action: 'tenant.create', entity: 'tenant', entityId: tenant.id });
          return send(res, 201, { tenant, ownerId: owner.id });
        }

        const t = match(/^\/platform\/tenants\/([\w-]+)\/(status|subscription)$/);
        if (t && req.method === 'POST') {
          const tenant = store.tenants.get(t[1]);
          if (!tenant) return send(res, 404, { error: 'not_found' });
          const b = await readJson(req);
          if (t[2] === 'status') {
            const status = str(b.status);
            if (!status || !TENANT_STATUSES.has(status)) return send(res, 400, { error: 'invalid_status' });
            tenant.status = status; // data is never deleted on suspension/cancellation
            const sub = store.subscriptions.get(tenant.id);
            if (sub) sub.status = status;
          } else {
            const planCode = str(b.planCode);
            if (!planCode || !store.plans.has(planCode)) return send(res, 400, { error: 'unknown_plan' });
            store.subscriptions.get(tenant.id)!.planCode = planCode;
          }
          store.log({ tenantId: tenant.id, userId: admin.id, action: `tenant.${t[2]}`, entity: 'tenant', entityId: tenant.id });
          return send(res, 200, { tenant, subscription: store.subscriptions.get(tenant.id) });
        }
        return send(res, 404, { error: 'not_found' });
      }

      // ---------- Organisation ----------
      const lists: Record<string, [string, Map<string, { tenantId: string }>]> = {
        '/companies': ['org.company.view', store.companies],
        '/brands': ['org.brand.view', store.brands],
        '/outlets': ['org.outlet.view', store.outlets],
      };
      if (req.method === 'GET' && lists[url.pathname]) {
        const ctx = authorize(req, 'organisation', lists[url.pathname][0]);
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        return send(res, 200, store.scoped(lists[url.pathname][1], ctx.tenantId));
      }

      if (route === 'POST /companies') {
        const ctx = authorize(req, 'organisation', 'org.company.create');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const b = await readJson(req);
        const name = str(b.name);
        const tenant = store.tenants.get(ctx.tenantId);
        if (!name) return send(res, 400, { error: 'invalid_name' });
        if (limitReached(ctx.tenantId, 'companies', store.scoped(store.companies, ctx.tenantId).length)) return send(res, 402, { error: 'company_limit_reached' });
        const company = { id: store.id('company'), tenantId: ctx.tenantId, name, country: str(b.country) ?? tenant?.country ?? '', currency: str(b.currency) ?? tenant?.currency ?? '' };
        store.companies.set(company.id, company);
        store.log({ tenantId: ctx.tenantId, userId: ctx.user.id, action: 'company.create', entity: 'company', entityId: company.id });
        return send(res, 201, company);
      }

      if (route === 'POST /brands') {
        const ctx = authorize(req, 'organisation', 'org.brand.create');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const b = await readJson(req);
        const name = str(b.name);
        const company = store.scopedGet(store.companies, ctx.tenantId, String(b.companyId));
        if (!name || !company) return send(res, 400, { error: 'invalid_input' });
        if (limitReached(ctx.tenantId, 'brands', store.scoped(store.brands, ctx.tenantId).length)) return send(res, 402, { error: 'brand_limit_reached' });
        const brand = { id: store.id('brand'), tenantId: ctx.tenantId, companyId: company.id, name };
        store.brands.set(brand.id, brand);
        store.log({ tenantId: ctx.tenantId, userId: ctx.user.id, action: 'brand.create', entity: 'brand', entityId: brand.id });
        return send(res, 201, brand);
      }

      if (route === 'POST /outlets') {
        const ctx = authorize(req, 'organisation', 'org.outlet.create');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const b = await readJson(req);
        const name = str(b.name);
        if (!name) return send(res, 400, { error: 'invalid_name' });
        let brandId: string | undefined, companyId: string | undefined;
        if (b.brandId !== undefined) {
          const brand = store.scopedGet(store.brands, ctx.tenantId, String(b.brandId));
          if (!brand) return send(res, 400, { error: 'invalid_brand' });
          brandId = brand.id; companyId = brand.companyId;
        }
        if (limitReached(ctx.tenantId, 'outlets', store.outletsFor(ctx.tenantId).length)) return send(res, 402, { error: 'outlet_limit_reached' });
        // Any tenantId in the body is ignored on purpose.
        const outlet = { id: store.id('outlet'), tenantId: ctx.tenantId, companyId, brandId, name };
        store.outlets.set(outlet.id, outlet);
        store.log({ tenantId: ctx.tenantId, userId: ctx.user.id, action: 'outlet.create', entity: 'outlet', entityId: outlet.id });
        return send(res, 201, outlet);
      }

      const o = match(/^\/outlets\/([\w-]+)$/);
      if (o && req.method === 'GET') {
        const ctx = authorize(req, 'organisation', 'org.outlet.view');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const outlet = store.outletFor(ctx.tenantId, o[1]);
        return outlet ? send(res, 200, outlet) : send(res, 404, { error: 'not_found' });
      }

      // ---------- Users & roles ----------
      if (route === 'GET /roles') {
        const ctx = authorize(req, 'organisation', 'iam.role.view');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        return send(res, 200, [...store.roles.values()].filter(r => r.tenantId === ctx.tenantId));
      }

      if (route === 'POST /roles') {
        const ctx = authorize(req, 'organisation', 'iam.role.create');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const b = await readJson(req);
        const name = str(b.name);
        const perms = Array.isArray(b.permissions) && b.permissions.every(p => typeof p === 'string') ? (b.permissions as string[]) : undefined;
        if (!name || !perms) return send(res, 400, { error: 'invalid_input' });
        if (!canGrant(ctx.user, perms)) return send(res, 403, { error: 'cannot_grant_permissions_you_do_not_hold' });
        const role = { id: store.id('role'), tenantId: ctx.tenantId, name, permissions: [...new Set(perms)] };
        store.roles.set(role.id, role);
        store.log({ tenantId: ctx.tenantId, userId: ctx.user.id, action: 'role.create', entity: 'role', entityId: role.id });
        return send(res, 201, role);
      }

      if (route === 'GET /users') {
        const ctx = authorize(req, 'organisation', 'iam.user.view');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        return send(res, 200, store.usersFor(ctx.tenantId).map(({ passwordHash: _omit, ...rest }) => rest));
      }

      if (route === 'POST /users') {
        const ctx = authorize(req, 'organisation', 'iam.user.create');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const b = await readJson(req);
        const email = str(b.email);
        const roleIds = Array.isArray(b.roleIds) && b.roleIds.every(r => typeof r === 'string') ? (b.roleIds as string[]) : undefined;
        if (!email || !roleIds || typeof b.password !== 'string' || b.password.length < 8) return send(res, 400, { error: 'invalid_input' });
        const roles = roleIds.map(id => store.roles.get(id));
        if (roles.some(r => !r || r.tenantId !== ctx.tenantId)) return send(res, 400, { error: 'invalid_role' });
        if (!canGrant(ctx.user, roles.flatMap(r => r!.permissions))) return send(res, 403, { error: 'cannot_grant_permissions_you_do_not_hold' });
        if (store.userByEmail(ctx.tenantId, email)) return send(res, 409, { error: 'email_in_use' });
        if (limitReached(ctx.tenantId, 'users', store.usersFor(ctx.tenantId).filter(x => x.active).length)) return send(res, 402, { error: 'user_limit_reached' });
        const user = { id: store.id('user'), tenantId: ctx.tenantId, email, passwordHash: hashPassword(b.password), active: true, roleIds };
        store.users.set(user.id, user);
        store.log({ tenantId: ctx.tenantId, userId: ctx.user.id, action: 'user.create', entity: 'user', entityId: user.id });
        return send(res, 201, { id: user.id, email, roleIds });
      }

      const u = match(/^\/users\/([\w-]+)\/deactivate$/);
      if (u && req.method === 'POST') {
        const ctx = authorize(req, 'organisation', 'iam.user.deactivate');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const target = store.usersFor(ctx.tenantId).find(x => x.id === u[1]);
        if (!target) return send(res, 404, { error: 'not_found' });
        target.active = false; // immediate: the user is re-checked on every request
        store.log({ tenantId: ctx.tenantId, userId: ctx.user.id, action: 'user.deactivate', entity: 'user', entityId: target.id });
        return send(res, 200, { id: target.id, active: false });
      }

      const deps = { store, authorize, send, readJson, str };
      if (await restaurantRoutes(deps, req, res, url.pathname)) return;
      if (await inventoryRoutes(deps, req, res, url)) return;
      if (await procurementRoutes(deps, req, res, url.pathname)) return;
      if (await financeRoutes(deps, req, res, url.pathname)) return;

      send(res, 404, { error: 'not_found' });
    } catch {
      send(res, 400, { error: 'bad_request' });
    }
  });
}
