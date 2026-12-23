import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Deps } from './restaurant.ts';
import * as FR from './franchise-pg.ts';
import type { RoyaltyModel, TierInput } from './franchise-pg.ts';
import { isDate, isMinor } from './validate.ts';

const MODULE = 'franchise';

const AGREEMENT_ERROR_STATUS: Record<string, number> = {
  same_tenant: 400, unknown_tenant: 400, invalid_flat_rate: 400, flat_model_has_no_tiers: 400,
  tiered_model_has_no_flat_rate: 400, invalid_tiers: 400, currencies_differ: 400, active_agreement_exists: 409, overlaps_earlier_agreement: 409,
};
const COMPUTE_ERROR_STATUS: Record<string, number> = {
  not_found: 404, forbidden: 403, outside_agreement: 409, franchisee_finance_module_required: 409, period_already_computed: 409, period_not_finished: 409,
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
    if (b.startsOn !== undefined && !isDate(b.startsOn)) return bad();
    if (b.minimumGuaranteedMinor !== undefined && !isMinor(b.minimumGuaranteedMinor)) return bad();

    const r = await FR.createAgreement(pool, admin, {
      franchisorTenantId, franchiseeTenantId, royaltyModel: royaltyModel as RoyaltyModel,
      flatRateBp: b.flatRateBp as number | undefined, minimumGuaranteedMinor: b.minimumGuaranteedMinor as number | undefined, tiers, startsOn: b.startsOn as string | undefined,
    });
    if ('error' in r) return send(res, AGREEMENT_ERROR_STATUS[r.error] ?? 400, { error: r.error }), true;
    send(res, 201, r);
    return true;
  }

  const end = pathname.match(/^\/franchise\/agreements\/([\w-]+)\/end$/);
  if (end && req.method === 'POST') {
    const admin = await authorizePlatform(req, 'platform.tenant.manage');
    if ('error' in admin) return deny(admin);
    const { endsOn } = await readJson(req);
    if (!isDate(endsOn)) return bad();
    const r = await FR.endAgreement(pool, admin, end[1]!, endsOn);
    send(res, !('error' in r) ? 200 : r.error === 'not_found' ? 404 : 409, r);
    return true;
  }
  if (route === 'GET /franchise/all-agreements') {
    const admin = await authorizePlatform(req, 'platform.tenant.manage');
    if ('error' in admin) return deny(admin);
    send(res, 200, await FR.allAgreements(pool));
    return true;
  }

  const settle = pathname.match(/^\/franchise\/royalty-statements\/([\w-]+)\/paid$/);
  if (settle && req.method === 'POST') {
    const seen = await authorize(req, MODULE, 'franchise.royalty.view'), c = 'error' in seen ? seen : await authorize(req, 'finance', 'fin.journal.post');
    if ('error' in c) return deny(c);
    const { paidOn, account } = await readJson(req);
    if (!isDate(paidOn) || (account !== '1000' && account !== '1020')) return bad();
    const r = await FR.settleStatement(pool, c, settle[1]!, paidOn, account);
    send(res, !('error' in r) ? 201 : r.error === 'not_found' ? 404 : 409, r);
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
    const month = str(b.month);
    if (!month || !isDate(`${month}-01`)) return bad('invalid_period');
    const r = await FR.computeRoyaltyStatement(pool, c, compute[1], month);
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
