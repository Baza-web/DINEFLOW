import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { withTenant, type Db } from './db.ts';
import type { Deps } from './restaurant.ts';
import * as F from './foundation.ts';
import { dateRange, isDate } from './validate.ts';
import * as FPG from './finance-pg.ts';
import type { AccountType } from './finance-pg.ts';

const MODULE = 'finance';
const TYPES = new Set<string>(['asset', 'liability', 'equity', 'revenue', 'expense']);
const minor = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export async function ensureAccounts(pool: Db, tenantId: string): Promise<void> {
  await FPG.ensureAccounts(pool, tenantId);
}

// Single entry point for writing the ledger: validates every line's account id and the
// exactly-one-side-positive rule, then the overall balance - in that order, matching the
// original in-memory behaviour exactly (a retried post under an already-used sourceKey with
// DIFFERENT, invalid lines is still rejected on validation; the idempotency short-circuit
// only ever returns an entry that was already validated and posted, never bypasses
// validation). Posted entries are never edited afterwards - the database's own triggers
// enforce this independently of this validation (finance-pg.ts / the 0007 migration), so a
// bug here can reject a post that should have succeeded, but can never corrupt the ledger.
async function postJournal(
  pool: Db,
  ctx: { user: F.PgUser; tenantId: string },
  e: { memo: string; lines: { accountId: string; debitMinor: number; creditMinor: number }[]; source: string; sourceKey?: string; reverses?: string; date?: string },
): Promise<FPG.JournalEntryRow | { error: string }> {
  if (e.lines.length < 2) return { error: 'needs_two_lines' };
  let dr = 0, cr = 0;
  for (const l of e.lines) {
    const exists = await FPG.accountExists(pool, ctx.tenantId, l.accountId);
    if (!exists || !minor(l.debitMinor) || !minor(l.creditMinor) || (l.debitMinor > 0) === (l.creditMinor > 0)) return { error: 'invalid_line' };
    dr += l.debitMinor; cr += l.creditMinor;
  }
  if (dr !== cr || dr === 0) return { error: 'unbalanced' };
  if (e.sourceKey) {
    const dup = await FPG.findEntryBySourceKey(pool, ctx.tenantId, e.sourceKey);
    if (dup) return dup;
  }
  return FPG.insertEntry(pool, ctx, e);
}

// Automatic postings only run for tenants whose plan includes finance. Call it with the client of
// the transaction that records the business event, so the event and its ledger entry are saved
// together or not at all; for the same reason a rejected entry throws rather than being ignored.
export async function autoPost(pool: Db, tenantId: string, memo: string, source: string, sourceKey: string, by: string, lines: [string, 'dr' | 'cr', number][], date?: string) {
  if (!(await F.planIncludesModule(pool, tenantId, MODULE)) || lines.every(l => l[2] === 0)) return;
  await ensureAccounts(pool, tenantId);
  const jl: { accountId: string; debitMinor: number; creditMinor: number }[] = [];
  for (const [code, side, amt] of lines) {
    if (amt === 0) continue;
    const acc = await FPG.getAccountByCode(pool, tenantId, code);
    jl.push({ accountId: acc!.id, debitMinor: side === 'dr' ? amt : 0, creditMinor: side === 'cr' ? amt : 0 });
  }
  const ctx = { user: { id: by } as F.PgUser, tenantId };
  const r = await postJournal(pool, ctx, { memo, lines: jl, source, sourceKey, date });
  if ('error' in r) throw new Error(`Automatic posting ${sourceKey} rejected: ${r.error}`);
}

// Moving to a plan with accounts starts the books with what the business has that day: stock, cash in
// the drawers, and what hotel guests owe or have paid ahead.
export async function changePlan(db: Db, admin: F.PgUser, tenantId: string, planCode: string) {
  return withTenant(db, tenantId, async client => {
    const had = await F.planIncludesModule(client, tenantId, MODULE);
    const r = await F.setTenantPlan(client, admin, tenantId, planCode);
    if ('error' in r || had || !(await F.planIncludesModule(client, tenantId, MODULE))) return r;
    await client.query('UPDATE subscriptions SET books_since = now() WHERE tenant_id = $1', [tenantId]);
    const lines = await FPG.openingLines(client, tenantId);
    const equity = lines.reduce((s, [, amount]) => s - amount, 0);
    await autoPost(client, tenantId, 'Opening balances', 'opening', `opening:${randomUUID()}`, admin.id,
      [...lines, ['3000', equity] as const].map(([code, amount]) => [code, amount > 0 ? 'dr' : 'cr', Math.abs(amount)]));
    return r;
  });
}

export async function financeRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const { pool, authorize, send, readJson, str } = d;
  const path = url.pathname;
  const route = `${req.method} ${path}`;
  const deny = (c: { status: number; error: string }) => { send(res, c.status, { error: c.error }); return true; };
  const bad = (error = 'invalid_input') => { send(res, 400, { error }); return true; };

  if (route === 'GET /accounts') {
    const c = await authorize(req, MODULE, 'fin.account.view');
    if ('error' in c) return deny(c);
    await ensureAccounts(pool, c.tenantId);
    send(res, 200, await FPG.listAccounts(pool, c.tenantId));
    return true;
  }
  if (route === 'POST /accounts') {
    const c = await authorize(req, MODULE, 'fin.account.manage');
    if ('error' in c) return deny(c);
    await ensureAccounts(pool, c.tenantId);
    const b = await readJson(req);
    const code = str(b.code), name = str(b.name), type = str(b.type);
    if (!code || !name || !type || !TYPES.has(type)) return bad();
    const r = await FPG.createAccount(pool, c, { code, name, type: type as AccountType });
    if ('error' in r) return bad(r.error);
    send(res, 201, r);
    return true;
  }
  if (route === 'GET /journal') {
    const c = await authorize(req, MODULE, 'fin.journal.view');
    if ('error' in c) return deny(c);
    send(res, 200, await FPG.listEntries(pool, c.tenantId, 500));
    return true;
  }
  if (route === 'POST /journal') {
    const c = await authorize(req, MODULE, 'fin.journal.post');
    if ('error' in c) return deny(c);
    await ensureAccounts(pool, c.tenantId);
    const b = await readJson(req);
    const memo = str(b.memo);
    if (!memo || !Array.isArray(b.lines) || (b.date !== undefined && !isDate(b.date))) return bad();
    const date = b.date as string | undefined;
    if (date && date > await F.tenantToday(pool, c.tenantId)) return bad('date_in_future');
    const lines = (b.lines as Record<string, unknown>[]).map(l => ({ accountId: String(l?.accountId), debitMinor: (l?.debitMinor ?? 0) as number, creditMinor: (l?.creditMinor ?? 0) as number }));
    const key = str(b.idempotencyKey);
    const r = await postJournal(pool, c, { memo, lines, source: 'manual', sourceKey: key && `manual:${key}`, date });
    if ('error' in r) return bad(r.error);
    send(res, 201, r);
    return true;
  }
  const rev = /^POST \/journal\/([^/]+)\/reverse$/.exec(route);
  if (rev) {
    const c = await authorize(req, MODULE, 'fin.journal.reverse');
    if ('error' in c) return deny(c);
    const r = await withTenant(pool, c.tenantId, async tx => {
      const orig = await FPG.lockEntry(tx, c.tenantId, rev[1]!);
      if (!orig) return { error: 'not_found' };
      // Sales, stock and supplier entries mirror a record elsewhere; undoing only the ledger side
      // would make the two disagree. Those are corrected with a refund, a count and so on.
      if (orig.source !== 'manual' && orig.source !== 'reversal') return { error: 'only_manual_entries' };
      if (orig.reversedBy || orig.reverses) return { error: 'already_reversed' };
      const reversal = await postJournal(tx, c, {
        memo: `Reversal of #${orig.number}`,
        lines: orig.lines.map(l => ({ accountId: l.accountId, debitMinor: l.creditMinor, creditMinor: l.debitMinor })),
        source: 'reversal', reverses: orig.id,
      });
      if (!('error' in reversal)) await FPG.linkReversal(tx, c, orig.id, reversal.id);
      return reversal;
    });
    if ('error' in r) { send(res, r.error === 'not_found' ? 404 : 400, { error: r.error }); return true; }
    send(res, 201, r);
    return true;
  }
  if (route === 'GET /reports/trial-balance') {
    const c = await authorize(req, MODULE, 'fin.report.view');
    if ('error' in c) return deny(c);
    await ensureAccounts(pool, c.tenantId);
    send(res, 200, await FPG.trialBalance(pool, c.tenantId));
    return true;
  }
  if (route === 'GET /reports/profit-and-loss') {
    const c = await authorize(req, MODULE, 'fin.report.view');
    if ('error' in c) return deny(c);
    const range = dateRange(url);
    if (!range) return bad('invalid_period');
    send(res, 200, await FPG.profitAndLoss(pool, c.tenantId, range.from, range.to));
    return true;
  }
  if (route === 'GET /reports/balance-sheet') {
    const c = await authorize(req, MODULE, 'fin.report.view');
    if ('error' in c) return deny(c);
    const asOf = url.searchParams.get('asOf');
    if (!isDate(asOf)) return bad('invalid_period');
    send(res, 200, await FPG.balanceSheet(pool, c.tenantId, asOf));
    return true;
  }
  return false;
}
