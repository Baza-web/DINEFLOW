// Postgres-backed franchise royalty engine. A franchisee is a full, independent tenant, not a
// sub-entity of its franchisor - see db/migrations/0008_franchise.sql for the architecture
// rationale. This module is a thin data layer; franchise.ts keeps the route handlers, same
// split as every other domain's X.ts/X-pg.ts pair.
//
// Safety-critical notes:
// - franchise_agreements/royalty_statements are the only two tables in the whole schema whose
//   RLS resolves to "either of two linked tenants" rather than "the one owning tenant" - see
//   the migration for the policy shapes. Nothing here should ever bypass that with raw SQL.
// - computeRoyaltyStatement contains the ONE deliberate cross-tenant read in this codebase: the
//   franchisor triggers a read of the franchisee's own gross-sales aggregate, scoped via
//   withTenant(franchiseeTenantId, ...) even though the call is authorized against the
//   franchisor's permissions. This is safe because (a) the franchisor already holds an
//   agreement-based, audited entitlement to exactly this one number and nothing else, (b) the
//   read returns a single aggregate, never raw rows, and (c) every other read in this module
//   stays scoped to the caller's own tenant exactly like every other module in the codebase.
import type pg from 'pg';
import { asOtherTenant, withPlatform, withTenant, type Db } from './db.ts';
import { autoPost } from './finance.ts';
import * as F from './foundation.ts';

export type RoyaltyModel = 'flat' | 'tiered';
export interface TierInput { salesFromMinor: number; salesToMinor?: number; rateBp: number }
export interface TierRow { tierOrder: number; salesFromMinor: number; salesToMinor: number | null; rateBp: number }
export interface AgreementRow {
  id: string; franchisorTenantId: string; franchiseeTenantId: string; status: 'active' | 'terminated';
  royaltyModel: RoyaltyModel; basis: 'gross_sales'; flatRateBp: number | null; minimumGuaranteedMinor: number | null;
  startsOn: string; endsOn: string | null; createdBy: string; createdAt: number; tiers: TierRow[];
}
export interface AgreementWithRole extends AgreementRow { role: 'franchisor' | 'franchisee'; counterpartName: string }
export interface RoyaltyStatementRow {
  id: string; agreementId: string; periodStart: string; periodEnd: string; grossSalesMinor: number;
  computedRoyaltyMinor: number; royaltyDueMinor: number; status: 'computed' | 'invoiced' | 'paid';
  computedBy: string; computedAt: number;
}
// paidOn: when this side says it was paid.
export interface StatementWithRole extends RoyaltyStatementRow { role: 'franchisor' | 'franchisee'; paidOn: string | null }

type AgreementErr = { error: 'same_tenant' | 'unknown_tenant' | 'invalid_flat_rate' | 'flat_model_has_no_tiers' | 'tiered_model_has_no_flat_rate' | 'invalid_tiers' | 'currencies_differ' | 'active_agreement_exists' | 'overlaps_earlier_agreement' };
type ComputeErr = { error: 'not_found' | 'forbidden' | 'outside_agreement' | 'franchisee_finance_module_required' | 'period_not_finished' | 'period_already_computed' };

function toTier(r: { tier_order: number; sales_from_minor: string; sales_to_minor: string | null; rate_bp: number }): TierRow {
  return { tierOrder: r.tier_order, salesFromMinor: Number(r.sales_from_minor), salesToMinor: r.sales_to_minor === null ? null : Number(r.sales_to_minor), rateBp: r.rate_bp };
}
function toAgreement(
  r: { id: string; franchisor_tenant_id: string; franchisee_tenant_id: string; status: string; royalty_model: string; basis: string; flat_rate_bp: number | null; minimum_guaranteed_minor: string | null; starts_on: string; ends_on: string | null; created_by: string; created_at: string },
  tiers: TierRow[],
): AgreementRow {
  return {
    id: r.id, franchisorTenantId: r.franchisor_tenant_id, franchiseeTenantId: r.franchisee_tenant_id,
    status: r.status as 'active' | 'terminated', royaltyModel: r.royalty_model as RoyaltyModel, basis: r.basis as 'gross_sales',
    flatRateBp: r.flat_rate_bp, minimumGuaranteedMinor: r.minimum_guaranteed_minor === null ? null : Number(r.minimum_guaranteed_minor),
    startsOn: r.starts_on, endsOn: r.ends_on, createdBy: r.created_by, createdAt: new Date(r.created_at).getTime(), tiers,
  };
}
function toStatement(r: { id: string; agreement_id: string; period_start: string; period_end: string; gross_sales_minor: string; computed_royalty_minor: string; royalty_due_minor: string; status: string; computed_by: string; computed_at: string }): RoyaltyStatementRow {
  return {
    id: r.id, agreementId: r.agreement_id, periodStart: r.period_start, periodEnd: r.period_end,
    grossSalesMinor: Number(r.gross_sales_minor), computedRoyaltyMinor: Number(r.computed_royalty_minor), royaltyDueMinor: Number(r.royalty_due_minor),
    status: r.status as 'computed' | 'invoiced' | 'paid', computedBy: r.computed_by, computedAt: new Date(r.computed_at).getTime(),
  };
}

// Tiers must: be non-empty, each have a non-negative integer salesFromMinor and 1-10000 rateBp,
// start at zero, be contiguous and ordered (each tier's salesToMinor equals the next tier's
// salesFromMinor), and leave only the last tier open-ended (no salesToMinor) - the standard
// tax-bracket shape. Validated here at the application layer; see the migration's comment on
// franchise_royalty_tiers for why this has no DB-level backstop the way journal balance does.
function validateTiers(tiers: TierInput[]): boolean {
  if (tiers.length === 0) return false;
  for (const t of tiers) {
    if (!Number.isSafeInteger(t.salesFromMinor) || t.salesFromMinor < 0) return false;
    if (t.salesToMinor !== undefined && (!Number.isSafeInteger(t.salesToMinor) || t.salesToMinor <= t.salesFromMinor)) return false;
    if (!Number.isSafeInteger(t.rateBp) || t.rateBp <= 0 || t.rateBp > 10000) return false;
  }
  if (tiers[0].salesFromMinor !== 0) return false;
  for (let i = 0; i < tiers.length - 1; i++) {
    if (tiers[i].salesToMinor === undefined || tiers[i].salesToMinor !== tiers[i + 1].salesFromMinor) return false;
  }
  if (tiers[tiers.length - 1].salesToMinor !== undefined) return false;
  return true;
}

// Platform-admin-only (same precedent as F.createTenant/withPlatform for /platform/tenants):
// there is no single owning tenant to scope this transaction to. Both tenant ids are verified
// to reference real tenants rather than trusted blindly. The agreement-creation event is
// audit-logged on BOTH linked tenants' trails (not just one) - platform mode's RLS bypass lets
// a single transaction write audit_log rows for two different tenant_id values, so this is done
// directly with F.log twice rather than inventing a new cross-tenant audit mechanism.
export async function createAgreement(
  pool: pg.Pool,
  admin: F.PgUser,
  input: { franchisorTenantId: string; franchiseeTenantId: string; royaltyModel: RoyaltyModel; flatRateBp?: number; minimumGuaranteedMinor?: number; tiers?: TierInput[]; startsOn?: string },
): Promise<AgreementRow | AgreementErr> {
  if (input.franchisorTenantId === input.franchiseeTenantId) return { error: 'same_tenant' };
  if (input.royaltyModel === 'flat') {
    if (!Number.isSafeInteger(input.flatRateBp) || input.flatRateBp! <= 0 || input.flatRateBp! > 10000) return { error: 'invalid_flat_rate' };
    if (input.tiers && input.tiers.length > 0) return { error: 'flat_model_has_no_tiers' };
  } else {
    if (input.flatRateBp !== undefined) return { error: 'tiered_model_has_no_flat_rate' };
    if (!validateTiers(input.tiers ?? [])) return { error: 'invalid_tiers' };
  }
  if (input.minimumGuaranteedMinor !== undefined && (!Number.isSafeInteger(input.minimumGuaranteedMinor) || input.minimumGuaranteedMinor < 0)) return { error: 'invalid_tiers' };

  return withPlatform(pool, async client => {
    const t = await client.query('SELECT id, currency, (now() AT TIME ZONE timezone)::date AS today FROM tenants WHERE id = ANY($1::uuid[])', [[input.franchisorTenantId, input.franchiseeTenantId]]);
    if (t.rows.length !== 2) return { error: 'unknown_tenant' as const };
    // Royalties are worked out in the franchisee's currency and booked by both sides. Nothing here
    // converts between currencies yet, so both must use the same one.
    if (t.rows[0].currency !== t.rows[1].currency) return { error: 'currencies_differ' as const };

    const existing = await client.query(
      `SELECT 1 FROM franchise_agreements WHERE franchisor_tenant_id = $1 AND franchisee_tenant_id = $2 AND status = 'active'`,
      [input.franchisorTenantId, input.franchiseeTenantId],
    );
    if (existing.rows[0]) return { error: 'active_agreement_exists' as const };
    const startsOn = input.startsOn ?? t.rows.find(x => x.id === input.franchiseeTenantId.toLowerCase())!.today as string;
    // The same sales must not fall under two agreements.
    const overlaps = await client.query('SELECT 1 FROM franchise_agreements WHERE franchisor_tenant_id = $1 AND franchisee_tenant_id = $2 AND ends_on >= $3', [input.franchisorTenantId, input.franchiseeTenantId, startsOn]);
    if (overlaps.rows[0]) return { error: 'overlaps_earlier_agreement' as const };

    const r = await client.query(
      `INSERT INTO franchise_agreements (franchisor_tenant_id, franchisee_tenant_id, royalty_model, flat_rate_bp, minimum_guaranteed_minor, created_by, starts_on)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [input.franchisorTenantId, input.franchiseeTenantId, input.royaltyModel, input.flatRateBp ?? null, input.minimumGuaranteedMinor ?? null, admin.id, startsOn],
    );
    const agreementId = r.rows[0].id;
    const tiers: TierRow[] = [];
    if (input.royaltyModel === 'tiered') {
      let order = 0;
      for (const tier of input.tiers!) {
        const tr = await client.query(
          'INSERT INTO franchise_royalty_tiers (agreement_id, tier_order, sales_from_minor, sales_to_minor, rate_bp) VALUES ($1,$2,$3,$4,$5) RETURNING *',
          [agreementId, order++, tier.salesFromMinor, tier.salesToMinor ?? null, tier.rateBp],
        );
        tiers.push(toTier(tr.rows[0]));
      }
    }
    await F.log(client, { tenantId: input.franchisorTenantId, userId: admin.id, action: 'franchise.agreement.create', entity: 'franchise_agreement', entityId: agreementId });
    await F.log(client, { tenantId: input.franchiseeTenantId, userId: admin.id, action: 'franchise.agreement.create', entity: 'franchise_agreement', entityId: agreementId });
    return toAgreement(r.rows[0], tiers);
  });
}

// For the platform administrator, who sets agreements up and ends them.
export async function allAgreements(pool: pg.Pool) {
  return withPlatform(pool, async client => (await client.query(
    `SELECT a.id, r.name AS franchisor, e.name AS franchisee, a.status, a.starts_on AS "startsOn", a.ends_on AS "endsOn"
     FROM franchise_agreements a JOIN tenants r ON r.id = a.franchisor_tenant_id JOIN tenants e ON e.id = a.franchisee_tenant_id ORDER BY a.status, a.created_at DESC`)).rows);
}

// Sets the last day of an agreement. Royalties can still be worked out up to that day.
export async function endAgreement(pool: pg.Pool, admin: F.PgUser, id: string, endsOn: string): Promise<{ error: 'not_found' | 'agreement_ended' | 'before_start' | 'already_billed_past_that' } | { id: string; endsOn: string }> {
  return withPlatform(pool, async client => {
    const a = (await client.query('SELECT * FROM franchise_agreements WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!a) return { error: 'not_found' as const };
    if (a.status !== 'active') return { error: 'agreement_ended' as const };
    if (endsOn < a.starts_on) return { error: 'before_start' as const };
    if ((await client.query('SELECT 1 FROM royalty_statements WHERE agreement_id = $1 AND period_end > $2', [id, endsOn])).rows[0]) return { error: 'already_billed_past_that' as const };
    await client.query(`UPDATE franchise_agreements SET status = 'terminated', ends_on = $2 WHERE id = $1`, [id, endsOn]);
    for (const tenantId of [a.franchisor_tenant_id, a.franchisee_tenant_id]) await F.log(client, { tenantId, userId: admin.id, action: 'franchise.agreement.end', entity: 'franchise_agreement', entityId: id });
    return { id, endsOn };
  });
}

async function tiersFor(client: pg.PoolClient, agreementId: string): Promise<TierRow[]> {
  const r = await client.query('SELECT * FROM franchise_royalty_tiers WHERE agreement_id = $1 ORDER BY tier_order', [agreementId]);
  return r.rows.map(toTier);
}

// Either party may list: a franchisor sees every agreement where it is the franchisor, a
// franchisee sees its own (normally singular) agreement with its franchisor. RLS already
// restricts the rows returned to ones this tenant is a party to; the WHERE clause mirrors that
// explicitly rather than relying on RLS alone, same defense-in-depth style as other modules.
export async function listAgreementsForTenant(pool: pg.Pool, tenantId: string): Promise<AgreementWithRole[]> {
  const agreements = await withTenant(pool, tenantId, async client => {
    const r = await client.query(
      `SELECT * FROM franchise_agreements WHERE franchisor_tenant_id = $1 OR franchisee_tenant_id = $1 ORDER BY created_at`,
      [tenantId],
    );
    const out: Omit<AgreementWithRole, 'counterpartName'>[] = [];
    for (const row of r.rows) {
      const tiers = row.royalty_model === 'tiered' ? await tiersFor(client, row.id) : [];
      out.push({ ...toAgreement(row, tiers), role: row.franchisor_tenant_id === tenantId ? 'franchisor' : 'franchisee' });
    }
    return out;
  });
  // The other party's name (and nothing else about it) needs platform scope to read. Only ids
  // from the agreements RLS just showed this tenant are looked up.
  const counterpart = (a: { role: string; franchisorTenantId: string; franchiseeTenantId: string }) => (a.role === 'franchisor' ? a.franchiseeTenantId : a.franchisorTenantId);
  const names = await withPlatform(pool, async client =>
    new Map((await client.query('SELECT id, name FROM tenants WHERE id = ANY($1)', [agreements.map(counterpart)])).rows.map(r => [r.id as string, r.name as string])));
  return agreements.map(a => ({ ...a, counterpartName: names.get(counterpart(a)) ?? '' }));
}

// The one deliberate cross-tenant read in this codebase - see this module's header comment.
// Reuses finance's existing, already-posted definition of a real sale: the sum of credits to
// account 4000 "Food & beverage sales" (see finance.ts's postSale/autoPost), not a fresh
// re-derivation from orders.total_minor. That account is only ever credited when a payment is
// actually captured (restaurant.ts's postSale), so this figure already reflects real, settled
// sales for the period, exactly as finance's own trial balance would show it. Customer refunds
// are taken off, but only those made against a real order: a manual journal entry or a reversal
// must not let a franchisee talk its own royalty down. A manual sale that was entered by mistake and
// reversed counts for nothing either way.
async function grossSalesFor(pool: Db, franchiseeTenantId: string, periodStart: string, periodEnd: string): Promise<number> {
  return withTenant(pool, franchiseeTenantId, async client => {
    const r = await client.query(
      `SELECT GREATEST(0, COALESCE(SUM(CASE WHEN a.code = '4000' THEN jl.credit_minor ELSE -jl.debit_minor END), 0)) AS total
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN accounts a ON a.id = jl.account_id
       WHERE (a.code = '4000' OR (a.code = '4100' AND je.source = 'refund'))
         AND je.source <> 'reversal' AND NOT (je.source = 'manual' AND je.reversed_by IS NOT NULL)
         AND je.at >= ($1::date)::timestamp AT TIME ZONE (SELECT timezone FROM tenants WHERE id = $3)
         AND je.at < ($2::date + 1)::timestamp AT TIME ZONE (SELECT timezone FROM tenants WHERE id = $3)`,
      [periodStart, periodEnd, franchiseeTenantId],
    );
    return Number(r.rows[0].total);
  });
}

function royaltyForFlat(flatRateBp: number, grossSalesMinor: number): number {
  return Math.floor((grossSalesMinor * flatRateBp) / 10000);
}
function royaltyForTiers(tiers: TierRow[], grossSalesMinor: number): number {
  let royalty = 0;
  for (const t of tiers) {
    if (grossSalesMinor <= t.salesFromMinor) break;
    const upper = t.salesToMinor ?? grossSalesMinor;
    const sliceWidth = Math.min(grossSalesMinor, upper) - t.salesFromMinor;
    royalty += Math.floor((sliceWidth * t.rateBp) / 10000);
  }
  return royalty;
}

// Core computation. Only the FRANCHISOR on the agreement may trigger this - a franchisee
// computing its own royalty bill is a real business-logic boundary (not merely a permission
// string a role either has or doesn't), so it is enforced here unconditionally, independent of
// whatever permissions the caller's role happens to hold.
export async function computeRoyaltyStatement(
  pool: pg.Pool,
  ctx: { user: F.PgUser; tenantId: string },
  agreementId: string,
  month: string, // YYYY-MM
): Promise<RoyaltyStatementRow | ComputeErr> {
  const agreement = await withTenant(pool, ctx.tenantId, async client => {
    const r = await client.query('SELECT * FROM franchise_agreements WHERE id = $1', [agreementId]);
    if (!r.rows[0]) return undefined;
    return toAgreement(r.rows[0], r.rows[0].royalty_model === 'tiered' ? await tiersFor(client, agreementId) : []);
  });
  if (!agreement) return { error: 'not_found' };
  if (agreement.franchisorTenantId !== ctx.tenantId) return { error: 'forbidden' };
  // Bands and the minimum are for a calendar month. The first and last month may be shorter.
  const first = `${month}-01`, days = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate(), last = `${month}-${days}`;
  const periodStart = agreement.startsOn > first ? agreement.startsOn : first;
  const periodEnd = agreement.endsOn && agreement.endsOn < last ? agreement.endsOn : last;
  if (periodStart > periodEnd) return { error: 'outside_agreement' };
  const covered = Number(periodEnd.slice(8)) - Number(periodStart.slice(8)) + 1;

  // Auto-posting to the franchisee's ledger only happens when its plan includes finance
  // (see finance.ts's autoPost) - without that, account 4000 would simply never accumulate
  // sales and this would silently compute a royalty of zero on real sales. Checked explicitly
  // rather than letting a zero slip through unexplained.
  if (!(await F.planIncludesModule(pool, agreement.franchiseeTenantId, 'finance'))) return { error: 'franchisee_finance_module_required' };

  if (periodEnd >= await F.tenantToday(pool, agreement.franchiseeTenantId)) return { error: 'period_not_finished' };

  return withTenant(pool, ctx.tenantId, async client => {
    // Statements are permanent, so two for the same days would bill the same sales twice. The lock
    // makes simultaneous requests for one agreement take turns.
    const { ends_on: endsOn } = (await client.query('SELECT ends_on FROM franchise_agreements WHERE id = $1 FOR UPDATE', [agreementId])).rows[0];
    if (endsOn !== agreement.endsOn) return { error: 'outside_agreement' as const }; // it was ended a moment ago
    const overlap = await client.query('SELECT 1 FROM royalty_statements WHERE agreement_id = $1 AND period_start <= $3 AND period_end >= $2', [agreementId, periodStart, periodEnd]);
    if (overlap.rows[0]) return { error: 'period_already_computed' as const };

    const grossSalesMinor = await asOtherTenant(client, agreement.franchiseeTenantId, tx => grossSalesFor(tx, agreement.franchiseeTenantId, periodStart, periodEnd));
    const computedRoyaltyMinor = agreement.royaltyModel === 'flat'
      ? royaltyForFlat(agreement.flatRateBp!, grossSalesMinor)
      : royaltyForTiers(agreement.tiers, grossSalesMinor);
    const royaltyDueMinor = Math.max(computedRoyaltyMinor, Math.round((agreement.minimumGuaranteedMinor ?? 0) * covered / days));

    const r = await client.query(
      `INSERT INTO royalty_statements (agreement_id, period_start, period_end, gross_sales_minor, computed_royalty_minor, royalty_due_minor, computed_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [agreementId, periodStart, periodEnd, grossSalesMinor, computedRoyaltyMinor, royaltyDueMinor, ctx.user.id],
    );
    const statement = toStatement(r.rows[0]);
    // Booked by both sides on the last day of the period it belongs to.
    const book = (tx: pg.PoolClient, tenantId: string, dr: string, cr: string) =>
      autoPost(tx, tenantId, `Royalty ${periodStart} to ${periodEnd}`, 'royalty', `royalty:${statement.id}`, ctx.user.id, [[dr, 'dr', royaltyDueMinor], [cr, 'cr', royaltyDueMinor]], periodEnd);
    const audit = { userId: ctx.user.id, action: 'royalty.compute', entity: 'royalty_statement', entityId: statement.id };
    await book(client, ctx.tenantId, '1100', '4200');
    await F.log(client, { tenantId: ctx.tenantId, ...audit });
    await asOtherTenant(client, agreement.franchiseeTenantId, async tx => {
      await book(tx, agreement.franchiseeTenantId, '6400', '2200');
      await F.log(tx, { tenantId: agreement.franchiseeTenantId, ...audit });
    });
    return statement;
  });
}

// Either party may list: a franchisor sees every statement across all its franchisees (the
// consolidated view); a franchisee sees only its own statements.
export async function listStatementsForTenant(pool: pg.Pool, tenantId: string): Promise<StatementWithRole[]> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      `SELECT rs.*, fa.franchisor_tenant_id, p.paid_on
       FROM royalty_statements rs JOIN franchise_agreements fa ON fa.id = rs.agreement_id
       LEFT JOIN royalty_settlements p ON p.statement_id = rs.id AND p.tenant_id = $1
       WHERE fa.franchisor_tenant_id = $1 OR fa.franchisee_tenant_id = $1
       ORDER BY rs.computed_at`,
      [tenantId],
    );
    return r.rows.map(row => ({ ...toStatement(row), role: row.franchisor_tenant_id === tenantId ? 'franchisor' as const : 'franchisee' as const, paidOn: row.paid_on }));
  });
}

// Each side says for itself that the money moved, and only its own books change.
export async function settleStatement(pool: pg.Pool, ctx: { user: F.PgUser; tenantId: string }, id: string, paidOn: string, account: '1000' | '1020'): Promise<{ error: 'not_found' | 'nothing_due' | 'already_settled' | 'date_in_future' | 'before_period_end' } | { id: string; paidOn: string }> {
  return withTenant(pool, ctx.tenantId, async client => {
    const s = (await client.query('SELECT rs.*, fa.franchisor_tenant_id FROM royalty_statements rs JOIN franchise_agreements fa ON fa.id = rs.agreement_id WHERE rs.id = $1', [id])).rows[0];
    if (!s) return { error: 'not_found' as const };
    const due = Number(s.royalty_due_minor);
    if (!due) return { error: 'nothing_due' as const };
    if (paidOn > await F.tenantToday(client, ctx.tenantId)) return { error: 'date_in_future' as const };
    if (paidOn <= s.period_end) return { error: 'before_period_end' as const };
    const added = await client.query('INSERT INTO royalty_settlements (statement_id, tenant_id, paid_on, by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [id, ctx.tenantId, paidOn, ctx.user.id]);
    if (!added.rowCount) return { error: 'already_settled' as const };
    const [dr, cr] = s.franchisor_tenant_id === ctx.tenantId ? [account, '1100'] : ['2200', account];
    await autoPost(client, ctx.tenantId, `Royalty ${s.period_start} to ${s.period_end} paid`, 'royalty_paid', `royalty_paid:${id}`, ctx.user.id, [[dr, 'dr', due], [cr, 'cr', due]], paidOn);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'royalty.paid', entity: 'royalty_statement', entityId: id });
    return { id, paidOn };
  });
}
