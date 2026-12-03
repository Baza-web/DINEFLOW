import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Deps } from './restaurant.ts';
import * as FR from './franchise-pg.ts';
import type { RoyaltyModel, TierInput } from './franchise-pg.ts';

const MODULE = 'franchise';
const isMinor = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

const AGREEMENT_ERROR_STATUS: Record<string, number> = {
  same_tenant: 400, unknown_tenant: 400, invalid_flat_rate: 400, flat_model_has_no_tiers: 400,
  tiered_model_has_no_flat_rate: 400, invalid_tiers: 400, active_agreement_exists: 409,
};
const COMPUTE_ERROR_STATUS: Record<string, number> = {
  not_found: 404, forbidden: 403, agreement_not_active: 409, franchisee_finance_module_required: 409, period_already_computed: 409,
};

export async function franchiseRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
  const { pool, authorize, authorizePlatform, send, readJson, str } = d;
  const route = `${req.method} ${pathname}`;
  const deny = (c: { status: number; error: string }) => { send(res, c.status, { error: c.error }); return true; };
  const bad = (error = 'invalid_input') => { send(res, 400, { error }); return true; };

  // Platform-admin-only - same precedent as POST /platform/tenants: there is no single tenant
  // this action belongs to, so it is gated by the platform permission, not a tenant/module check.
  if (route === 'POST /franchise/agreements') {
    const admin = await authorizePlatform(req, 'platform.tenant.manage');
    if ('error' in admin) return deny(admin);
    const b = await readJson(req);
    const franchisorTenantId = str(b.franchisorTenantId);
    const franchiseeTenantId = str(b.franchiseeTenantId);
    const royaltyModel = str(b.royaltyModel);
    if (!franchisorTenantId || !franchiseeTenantId || (royaltyModel !== 'flat' && royaltyModel !== 'tiered')) return bad();

    let tiers: TierInput[] | undefined;
    if (b.tiers !== undefined) {
      if (!Array.isArray(b.tiers)) return bad();
      tiers = (b.tiers as Record<string, unknown>[]).map(t => ({
        salesFromMinor: t?.salesFromMinor as number, salesToMinor: t?.salesToMinor as number | undefined, rateBp: t?.rateBp as number,
      }));
      if (tiers.some(t => !isMinor(t.salesFromMinor) || (t.salesToMinor !== undefined && !isMinor(t.salesToMinor)) || typeof t.rateBp !== 'number')) return bad();
    }
    if (b.flatRateBp !== undefined && typeof b.flatRateBp !== 'number') return bad();
    if (b.minimumGuaranteedMinor !== undefined && !isMinor(b.minimumGuaranteedMinor)) return bad();

    const r = await FR.createAgreement(pool, admin, {
      franchisorTenantId, franchiseeTenantId, royaltyModel: royaltyModel as RoyaltyModel,
      flatRateBp: b.flatRateBp as number | undefined, minimumGuaranteedMinor: b.minimumGuaranteedMinor as number | undefined, tiers,
    });
    if ('error' in r) return send(res, AGREEMENT_ERROR_STATUS[r.error] ?? 400, { error: r.error }), true;
    send(res, 201, r);
    return true;
  }

  if (route === 'GET /franchise/agreements') {
    const c = await authorize(req, MODULE, 'franchise.agreement.view');
    if ('error' in c) return deny(c);
    send(res, 200, await FR.listAgreementsForTenant(pool, c.tenantId));
    return true;
  }

  const compute = pathname.match(/^\/franchise\/agreements\/([\w-]+)\/royalty-statements$/);
  if (compute && req.method === 'POST') {
    const c = await authorize(req, MODULE, 'franchise.royalty.compute');
    if ('error' in c) return deny(c);
    const b = await readJson(req);
    const periodStart = str(b.periodStart);
    const periodEnd = str(b.periodEnd);
    if (!periodStart || !periodEnd || !isDate(periodStart) || !isDate(periodEnd) || periodEnd <= periodStart) return bad('invalid_period');
    const r = await FR.computeRoyaltyStatement(pool, c, compute[1], periodStart, periodEnd);
    if ('error' in r) return send(res, COMPUTE_ERROR_STATUS[r.error] ?? 400, { error: r.error }), true;
    send(res, 201, r);
    return true;
  }

  if (route === 'GET /franchise/royalty-statements') {
    const c = await authorize(req, MODULE, 'franchise.royalty.view');
    if ('error' in c) return deny(c);
    send(res, 200, await FR.listStatementsForTenant(pool, c.tenantId));
    return true;
  }

  return false;
}
