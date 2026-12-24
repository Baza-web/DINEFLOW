import { gzipSync } from 'node:zlib';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type pg from 'pg';
import { isDevice, newDevice, NOBODY, passwordProblem, signToken, verifyPassword, verifyToken } from './auth.ts';
import { inventoryRoutes } from './inventory.ts';
import { changePlan, financeRoutes } from './finance.ts';
import { procurementRoutes } from './procurement.ts';
import { restaurantRoutes } from './restaurant.ts';
import { correctionRoutes } from './corrections.ts';
import { menuRoutes } from './menu.ts';
import { qrRoutes } from './qr.ts';
import { reportRoutes } from './reports.ts';
import { franchiseRoutes } from './franchise.ts';
import { diningRoutes } from './dining.ts';
import { hotelRoutes } from './hotel.ts';
import { latestRuns, runMonitor } from './monitor.ts';
import { databaseAway } from './db.ts';
import * as F from './foundation.ts';
import { isCountry, isCurrency, readCharges } from './validate.ts';

const TENANT_STATUSES = new Set(['trial', 'active', 'payment_pending', 'past_due', 'grace', 'suspended', 'cancelled', 'expired']);

export const OWNER_PERMISSIONS = [
  'org.company.view', 'org.company.create', 'org.brand.view', 'org.brand.create',
  'org.outlet.view', 'org.outlet.create', 'org.outlet.update', 'iam.role.view', 'iam.role.create',
  'iam.user.view', 'iam.user.create', 'iam.user.deactivate', 'iam.audit.view',
  'menu.item.view', 'menu.item.create', 'menu.item.update', 'menu.item.price',
  'pos.order.view', 'pos.order.create', 'pos.order.status', 'pos.order.discount', 'pos.order.void',
  'pos.payment.create', 'pos.payment.verify', 'pos.payment.refund',
  'pos.shift.view', 'pos.shift.manage', 'report.sales.view',
  'kds.ticket.view', 'kds.ticket.update',
  'inv.ingredient.view', 'inv.ingredient.create', 'inv.stock.view', 'inv.stock.receive', 'inv.stock.adjust', 'inv.stock.transfer', 'inv.stock.count',
  'inv.recipe.set', 'report.food_cost.view',
  'fin.account.view', 'fin.account.manage', 'fin.journal.view', 'fin.journal.post', 'fin.journal.reverse', 'fin.report.view',
  'proc.supplier.view', 'proc.supplier.manage', 'proc.po.view', 'proc.po.create', 'proc.po.approve', 'proc.po.receive', 'proc.po.cancel',
  'proc.invoice.view', 'proc.invoice.create', 'proc.invoice.pay',
  // The franchisor/franchisee boundary on royalty computation is enforced in franchise-pg.ts's
  // computeRoyaltyStatement itself (whoever isn't the agreement's franchisor gets 'forbidden'
  // regardless of permissions held), not by withholding this permission from one side - same
  // pattern as every other module's owner getting the full set of its own tenant's permissions.
  'franchise.agreement.view', 'franchise.royalty.view', 'franchise.royalty.compute',
  'hotel.booking.view', 'hotel.booking.manage', 'hotel.rate.override', 'hotel.room.manage', 'hotel.housekeeping.update',
  'hotel.folio.charge', 'hotel.folio.payment', 'hotel.folio.adjust',
  'dining.reservation.view', 'dining.reservation.manage', 'dining.table.manage',
];

type Ctx = { user: F.PgUser; tenantId: string };
type Denied = { status: number; error: string };

// Every request re-checks the account and its permissions, so turning someone off works at once
// whatever the token says. A token outlasts a phone left in a pocket for a few hours; an app in use
// renews its own, up to one long working day after the person signed in.
const TOKEN_SECONDS = 8 * 3600;
const SESSION_SECONDS = 16 * 3600;

const MAX_BODY_BYTES = 1_000_000;

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) { super(code); this.status = status; this.code = code; }
}

// Malformed input is the caller's fault (400); anything unrecognised is ours (500, logged).
// Postgres 22P02 = text that isn't a uuid/number, 22003 = number out of range, 22021 = invalid
// byte sequence, 22P05 = a character JSON text cannot hold, 22008/22007 = impossible date, 22001 = text too long. 23505 = a concurrent duplicate, so 409.
function clientError(e: unknown): { status: number; code: string } | undefined {
  if (e instanceof HttpError) return { status: e.status, code: e.code };
  if (e instanceof SyntaxError) return { status: 400, code: 'bad_request' };
  // The app takes anything from 502 up as "no connection", and the till carries on by itself.
  if (databaseAway(e)) return { status: 503, code: 'database_away' };
  const pgCode = (e as { code?: string } | null)?.code;
  if (pgCode === 'ERR_INVALID_URL') return { status: 400, code: 'bad_request' };
  if (pgCode && ['22P02', '22P05', '22003', '22021', '22007', '22008', '22001'].includes(pgCode)) return { status: 400, code: 'bad_request' };
  if (pgCode === '23505') return { status: 409, code: 'conflict' };
  return undefined;
}

// trustedProxies: how many proxies stand in front of the API. Each adds the address it was called from to
// X-Forwarded-For; anything further left was written by the caller and proves nothing.
export interface AppOptions { corsOrigin?: string; loginLimit?: number; trustedProxies?: number }

export function createApp(pool: pg.Pool, secret: string, opts: AppOptions = {}): Server {
  const attempts = new Map<string, { count: number; resetAt: number }>();
  const loginLimit = opts.loginLimit ?? 10;
  let warned = false;
  const addressOf = (req: IncomingMessage) => {
    const hops = opts.trustedProxies ?? 0;
    if (!hops && !warned && req.headers['x-forwarded-for']) {
      warned = true;
      console.warn('Requests come through a proxy but TRUSTED_PROXIES is 0, so all visitors share one sign-in limit and one of them can block the rest. See docs/DEPLOYMENT.md.');
    }
    const a = (hops > 0 && String(req.headers['x-forwarded-for'] ?? '').split(',').at(-hops)?.trim()) || req.socket.remoteAddress || '';
    // One IPv6 customer has a whole block of addresses.
    return a.includes(':') && !a.includes('.') ? a.split(':').slice(0, 4).join(':') : a;
  };
  const tooManyAttempts = (key: string, max = loginLimit, windowMs = 60_000) => {
    const now = Date.now();
    if (attempts.size > 5000) for (const [k, v] of attempts) if (v.resetAt < now) attempts.delete(k);
    const a = attempts.get(key);
    if (!a || a.resetAt < now) { attempts.set(key, { count: 1, resetAt: now + windowMs }); return false; }
    return ++a.count > max;
  };
  // Only failures count: tills sharing one login must not lock each other out. Clearing the
  // counter instead would let a same-email user in another tenant reset it between guesses.
  const attemptSucceeded = (key: string) => { const a = attempts.get(key); if (a) a.count--; };

  const send = (res: ServerResponse, status: number, body: unknown) => {
    let bytes: string | Buffer = JSON.stringify(body);
    const zip = bytes.length > 1000 && /\bgzip\b/.test(String(res.req.headers['accept-encoding'] ?? ''));
    if (zip) bytes = gzipSync(bytes, { level: 4 });
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...(zip && { 'content-encoding': 'gzip' }) });
    res.end(bytes);
  };

  const readJson = async (req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > maxBytes) throw new HttpError(413, 'body_too_large');
      chunks.push(chunk as Buffer);
    }
    if (size === 0) return {};
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new HttpError(400, 'bad_request');
    return parsed as Record<string, unknown>;
  };

  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

  async function authenticate(req: IncomingMessage): Promise<{ user: F.PgUser; sat: number } | null> {
    const header = req.headers.authorization ?? '';
    const claims = header.startsWith('Bearer ') ? verifyToken(header.slice(7), secret) : null;
    const user = claims && (await F.getUserById(pool, claims.sub));
    if (!claims || !user || !user.active || user.tenantId !== claims.tid || !(claims.sat >= user.sessionsValidFrom)) return null;
    return { user, sat: claims.sat };
  }

  const issueToken = (user: F.PgUser, sat: number) => {
    const exp = Math.min(Math.floor(Date.now() / 1000) + TOKEN_SECONDS, Math.floor(sat / 1000) + SESSION_SECONDS);
    return signToken({ sub: user.id, tid: user.tenantId, sat, exp }, secret);
  };

  async function sessionView(user: F.PgUser, sat: number) {
    const tenant = user.tenantId ? await F.getTenant(pool, user.tenantId) : undefined;
    const permissions = await F.permissionsForUser(pool, user);
    const modules = user.tenantId ? await F.tenantModules(pool, user.tenantId) : [];
    return {
      token: issueToken(user, sat), userId: user.id, tenantId: user.tenantId, tenantName: tenant?.name, email: user.email, plan: tenant?.plan,
      timezone: tenant?.timezone, currency: tenant?.currency, permissions: [...permissions], modules,
    };
  }

  // Order: authenticate -> tenant (token only) -> entitlement -> permission.
  // checkAccess() mirrors this exactly, including the 401-if-no-tenant case.
  async function authorize(req: IncomingMessage, module: string, permission: string): Promise<Ctx | Denied> {
    const session = await authenticate(req);
    if (!session) return { status: 401, error: 'unauthenticated' };
    return F.checkAccess(pool, session.user, module, permission);
  }

  async function signedIn(req: IncomingMessage) {
    const user = (await authenticate(req))?.user;
    return user?.tenantId ? { user, tenantId: user.tenantId, permissions: await F.permissionsForUser(pool, user) } : undefined;
  }

  async function authorizePlatform(req: IncomingMessage, permission: string): Promise<F.PgUser | Denied> {
    const user = (await authenticate(req))?.user;
    if (!user || user.tenantId !== null) return { status: 401, error: 'unauthenticated' };
    const perms = await F.permissionsForUser(pool, user);
    return perms.has(permission) ? user : { status: 403, error: 'forbidden' };
  }

  return createServer(async (req, res) => {
    if (opts.corsOrigin) {
      res.setHeader('access-control-allow-origin', opts.corsOrigin);
      res.setHeader('access-control-expose-headers', 'date');
      res.setHeader('access-control-allow-headers', 'authorization, content-type');
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      res.setHeader('vary', 'origin, accept-encoding');
      res.setHeader('access-control-max-age', '7200');
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    }
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      const route = `${req.method} ${url.pathname}`;
      const match = (pattern: RegExp) => url.pathname.match(pattern);

      // /health is for the host, which restarts the API when it fails: that does not help while the
      // database is away. /ready is for alerts, and does ask the database.
      if (route === 'GET /health') return send(res, 200, { ok: true });
      if (route === 'GET /ready') { await pool.query('SELECT 1'); return send(res, 200, { ok: true }); }

      if (route === 'POST /auth/login') {
        const { tenantId, email, password, device } = await readJson(req);
        if (typeof email !== 'string' || email.length > 254) return send(res, 401, { error: 'invalid_credentials' });
        // Taken before the password is checked, so a password change in the meantime ends this session.
        const startedAt = Date.now();
        // Accept a tenant id, or an exact, unique tenant name (for the login form).
        const scope: string | null | undefined = tenantId === 'platform' ? null : str(tenantId);
        const user = scope !== undefined && str(email) ? await F.findUserForLogin(pool, scope, email) : undefined;
        const account = user?.id ?? `${scope}|${email.trim().toLowerCase()}`, address = addressOf(req);
        const known = user !== undefined && isDevice(device, user.id, secret);
        // The first limit reached stops the count, so one address cannot use up the limit of the account.
        const limits: [string, number?, number?][] = known ? [[`device|${device}`]]
          : [[`${address}|${account}`], [`address|${address}`, loginLimit * 10], [`account|${account}`, loginLimit * 10, 3_600_000]];
        if (limits.some(l => tooManyAttempts(...l))) return send(res, 429, { error: 'too_many_attempts' });
        const right = await verifyPassword(typeof password === 'string' ? password : '', user?.passwordHash ?? NOBODY);
        if (!user || !user.active || !right) {
          console.warn('Sign-in refused:', JSON.stringify({ business: scope, email, address, forwardedFor: req.headers['x-forwarded-for'] }));
          if (user) await F.logLogin(pool, user, 'auth.refused');
          return send(res, 401, { error: 'invalid_credentials' });
        }
        for (const [key] of limits) attemptSucceeded(key);
        await F.logLogin(pool, user);
        return send(res, 200, { ...await sessionView(user, startedAt), device: known ? device : newDevice(user.id, secret) });
      }

      if (route === 'POST /auth/refresh') {
        const session = await authenticate(req);
        if (!session) return send(res, 401, { error: 'unauthenticated' });
        return send(res, 200, await sessionView(session.user, session.sat));
      }

      if (route === 'POST /auth/password') {
        const session = await authenticate(req);
        if (!session) return send(res, 401, { error: 'unauthenticated' });
        const { currentPassword, newPassword } = await readJson(req);
        if (tooManyAttempts(`password|${session.user.id}`)) return send(res, 429, { error: 'too_many_attempts' });
        if (typeof currentPassword !== 'string' || !(await verifyPassword(currentPassword, session.user.passwordHash))) return send(res, 403, { error: 'wrong_current_password' });
        const problem = passwordProblem(newPassword, [session.user.email]);
        if (problem) return send(res, 400, { error: problem });
        const now = Date.now();
        await F.changeOwnPassword(pool, session.user, newPassword as string, now);
        return send(res, 200, await sessionView(session.user, now));
      }

      // ---------- Platform administration ----------
      if (url.pathname.startsWith('/platform/')) {
        const admin = await authorizePlatform(req, 'platform.tenant.manage');
        if ('error' in admin) return send(res, admin.status, { error: admin.error });

        if (route === 'GET /platform/tenants') {
          return send(res, 200, await F.listTenants(pool));
        }

        if (route === 'GET /platform/plans') return send(res, 200, await F.listPlans(pool));
        if (route === 'GET /platform/monitor') return send(res, 200, await latestRuns(pool));
        if (route === 'POST /platform/monitor') { await runMonitor(pool); return send(res, 201, await latestRuns(pool)); }

        if (route === 'POST /platform/tenants') {
          const b = await readJson(req);
          const [name, country, currency, timezone, planCode, ownerEmail] =
            ['name', 'country', 'currency', 'timezone', 'planCode', 'ownerEmail'].map(k => str(b[k]));
          if (!name || !country || !currency || !timezone || !planCode || !ownerEmail) return send(res, 400, { error: 'invalid_input' });
          const problem = passwordProblem(b.ownerPassword, [ownerEmail, name]);
          if (problem) return send(res, 400, { error: problem });
          if (!isCountry(country) || !isCurrency(currency)) return send(res, 400, { error: 'invalid_country_or_currency' });
          if (!(await F.isTimezone(pool, timezone))) return send(res, 400, { error: 'invalid_timezone' });
          const r = await F.createTenant(pool, admin, { name, country, currency, timezone, planCode, ownerEmail, ownerPassword: b.ownerPassword as string, ownerPermissions: [...OWNER_PERMISSIONS] });
          if ('error' in r) return send(res, r.error === 'name_in_use' ? 409 : 400, { error: r.error });
          return send(res, 201, r);
        }

        const t = match(/^\/platform\/tenants\/([\w-]+)\/(status|subscription|owner-password)$/);
        if (t && req.method === 'POST') {
          const existing = await F.getTenant(pool, t[1]);
          if (!existing) return send(res, 404, { error: 'not_found' });
          const b = await readJson(req);
          if (t[2] === 'owner-password') {
            const email = str(b.email), problem = passwordProblem(b.password, [email, existing.name]);
            if (!email) return send(res, 400, { error: 'invalid_input' });
            if (problem) return send(res, 400, { error: problem });
            const r = await F.resetOwnerPassword(pool, admin, t[1], email, b.password as string);
            return 'error' in r ? send(res, 404, r) : send(res, 200, r);
          }
          if (t[2] === 'status') {
            const status = str(b.status);
            if (!status || !TENANT_STATUSES.has(status)) return send(res, 400, { error: 'invalid_status' });
            const r = await F.setTenantStatus(pool, admin, t[1], status);
            if ('error' in r) return send(res, 400, { error: r.error });
          } else {
            const planCode = str(b.planCode);
            if (!planCode) return send(res, 400, { error: 'unknown_plan' });
            const r = await changePlan(pool, admin, t[1], planCode);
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
        const country = str(b.country), currency = str(b.currency);
        if ((country && !isCountry(country)) || (currency && !isCurrency(currency))) return send(res, 400, { error: 'invalid_country_or_currency' });
        const r = await F.createCompany(pool, ctx, { name, country, currency });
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

      const bill = match(/^\/outlets\/([\w-]+)\/(stay-)?charges$/);
      if (bill && req.method === 'POST') {
        const ctx = await authorize(req, 'organisation', 'org.outlet.update');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const input = readCharges(await readJson(req), str);
        if (!input) return send(res, 400, { error: 'invalid_input' });
        const saved = await (bill[2] ? F.setStayCharges : F.setOutletCharges)(pool, ctx, bill[1], input);
        return saved ? send(res, 200, saved) : send(res, 404, { error: 'not_found' });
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
        if (!email || !roleIds) return send(res, 400, { error: 'invalid_input' });
        const problem = passwordProblem(b.password, [email]);
        if (problem) return send(res, 400, { error: problem });
        const r = await F.createUser(pool, ctx, { email, password: b.password as string, roleIds });
        if ('error' in r) {
          const status = r.error === 'invalid_role' ? 400 : r.error === 'cannot_grant_permissions_you_do_not_hold' ? 403 : r.error === 'email_in_use' ? 409 : 402;
          return send(res, status, { error: r.error });
        }
        return send(res, 201, r);
      }

      const u = match(/^\/users\/([\w-]+)\/(deactivate|reactivate|password)$/);
      if (u && req.method === 'POST') {
        const ctx = await authorize(req, 'organisation', u[2] === 'password' ? 'iam.user.create' : 'iam.user.deactivate');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        let r;
        if (u[2] === 'password') {
          const { password } = await readJson(req);
          const problem = passwordProblem(password);
          if (problem) return send(res, 400, { error: problem });
          r = await F.resetUserPassword(pool, ctx, u[1], password as string);
        } else {
          r = await F.setUserActive(pool, ctx, u[1], u[2] === 'reactivate');
        }
        if ('error' in r) return send(res, r.error === 'not_found' ? 404 : r.error === 'user_limit_reached' ? 402 : 403, { error: r.error });
        return send(res, 200, r);
      }

      if (route === 'GET /audit') {
        const ctx = await authorize(req, 'organisation', 'iam.audit.view');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const before = url.searchParams.get('before');
        if (before !== null && !/^\d{1,18}$/.test(before)) return send(res, 400, { error: 'invalid_input' });
        const rows = await F.auditFor(pool, ctx.tenantId, { before: before === null ? undefined : Number(before), limit: 50 });
        return send(res, 200, rows.reverse().map(r => ({ id: Number(r.id), email: r.email, action: r.action, entity: r.entity, entityId: r.entity_id, at: r.at.getTime() })));
      }

      const deps = { pool, authorize, signedIn, authorizePlatform, send, readJson, str, tooMany: tooManyAttempts };
      if (await qrRoutes(deps, req, res, url)) return;
      if (await correctionRoutes(deps, req, res, url.pathname)) return;
      if (await menuRoutes(deps, req, res, url.pathname)) return;
      if (await restaurantRoutes(deps, req, res, url.pathname)) return;
      if (await inventoryRoutes(deps, req, res, url)) return;
      if (await procurementRoutes(deps, req, res, url.pathname)) return;
      if (await financeRoutes(deps, req, res, url)) return;
      if (await reportRoutes(deps, req, res, url)) return;
      if (await franchiseRoutes(deps, req, res, url.pathname)) return;
      if (await hotelRoutes(deps, req, res, url)) return;
      if (await diningRoutes(deps, req, res, url)) return;

      send(res, 404, { error: 'not_found' });
    } catch (e) {
      const known = clientError(e);
      if (!known || known.status === 503) console.error(`${req.method} ${req.url?.split('?')[0]} failed:`, e);
      if (res.headersSent) return res.end();
      send(res, known?.status ?? 500, { error: known?.code ?? 'internal_error' });
    }
  });
}
