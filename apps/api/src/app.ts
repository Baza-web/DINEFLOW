import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { signToken, verifyPassword, verifyToken } from './auth.ts';
import type { Store, User } from './store.ts';

const ACTIVE_STATUSES = new Set(['trial', 'active', 'grace']);

interface Ctx { user: User; tenantId: string }

export function createApp(store: Store, secret: string): Server {
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const readJson = async (req: IncomingMessage) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    return raw ? JSON.parse(raw) : {};
  };

  // Order: authenticate -> tenant (from token only) -> entitlement -> permission.
  function authorize(req: IncomingMessage, module: string, permission: string): Ctx | { status: number; error: string } {
    const header = req.headers.authorization ?? '';
    const claims = header.startsWith('Bearer ') ? verifyToken(header.slice(7), secret) : null;
    if (!claims) return { status: 401, error: 'unauthenticated' };
    const user = store.users.get(claims.sub);
    if (!user || !user.active || !claims.tid || user.tenantId !== claims.tid) return { status: 401, error: 'unauthenticated' };

    const sub = store.subscriptions.get(claims.tid);
    const plan = sub && store.plans.get(sub.planCode);
    if (!sub || !plan || !ACTIVE_STATUSES.has(sub.status) || !plan.modules.includes(module)) {
      return { status: 402, error: 'module_not_available' };
    }
    if (!store.permissionsOf(user).has(permission)) return { status: 403, error: 'forbidden' };
    return { user, tenantId: claims.tid };
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');

      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });

      if (req.method === 'POST' && url.pathname === '/auth/login') {
        const { tenantId, email, password } = await readJson(req);
        const user = typeof tenantId === 'string' && typeof email === 'string' ? store.userByEmail(tenantId, email) : undefined;
        if (!user || !user.active || typeof password !== 'string' || !verifyPassword(password, user.passwordHash)) {
          return send(res, 401, { error: 'invalid_credentials' });
        }
        store.log({ tenantId: user.tenantId, userId: user.id, action: 'auth.login' });
        const token = signToken({ sub: user.id, tid: user.tenantId, exp: Math.floor(Date.now() / 1000) + 900 }, secret);
        return send(res, 200, { token });
      }

      if (url.pathname === '/outlets' && req.method === 'GET') {
        const ctx = authorize(req, 'organisation', 'org.outlet.view');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        return send(res, 200, store.outletsFor(ctx.tenantId));
      }

      if (url.pathname === '/outlets' && req.method === 'POST') {
        const ctx = authorize(req, 'organisation', 'org.outlet.create');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const { name } = await readJson(req);
        if (typeof name !== 'string' || !name.trim()) return send(res, 400, { error: 'invalid_name' });
        const sub = store.subscriptions.get(ctx.tenantId)!;
        const limit = store.plans.get(sub.planCode)!.limits.outlets;
        if (limit !== undefined && store.outletsFor(ctx.tenantId).length >= limit) {
          return send(res, 402, { error: 'outlet_limit_reached' });
        }
        // Any tenantId in the body is ignored on purpose.
        const outlet = { id: store.id('outlet'), tenantId: ctx.tenantId, name: name.trim() };
        store.outlets.set(outlet.id, outlet);
        store.log({ tenantId: ctx.tenantId, userId: ctx.user.id, action: 'outlet.create', entity: 'outlet', entityId: outlet.id });
        return send(res, 201, outlet);
      }

      const m = url.pathname.match(/^\/outlets\/([\w-]+)$/);
      if (m && req.method === 'GET') {
        const ctx = authorize(req, 'organisation', 'org.outlet.view');
        if ('error' in ctx) return send(res, ctx.status, { error: ctx.error });
        const outlet = store.outletFor(ctx.tenantId, m[1]);
        return outlet ? send(res, 200, outlet) : send(res, 404, { error: 'not_found' });
      }

      send(res, 404, { error: 'not_found' });
    } catch {
      send(res, 400, { error: 'bad_request' });
    }
  });
}
