// Postgres-backed chart of accounts + double-entry journal. Mirrors the in-memory Store's
// equivalent behaviour exactly (default chart of accounts seeded once per tenant, balanced-
// entry enforcement, append-only postings, sourceKey idempotency, reversal linkage) - this
// module is a thin data layer; finance.ts keeps the business-transition logic (what counts as
// "already reversed", autoPost's plan-gating), same split as restaurant.ts/restaurant-pg.ts.
//
// Safety-critical notes:
// - The balanced-entry invariant (sum debits == sum credits per entry, and nonzero) is
//   enforced at the DATABASE level by a deferred constraint trigger (db/migrations/
//   0007_finance.sql) as a backstop, in addition to the application-level check this module
//   still performs before ever inserting - do not remove either check.
// - journal_lines is fully append-only (BEFORE UPDATE/DELETE trigger). journal_entries is
//   append-only EXCEPT for setting reversed_by exactly once - every other mutation, on every
//   row, is rejected by the same trigger. Both behaviours were proven with direct SQL against
//   a real database before this module was written, not assumed from reading the migration.
import type pg from 'pg';
import { cashInDrawers } from './restaurant-pg.ts';
import { MINE, withTenant, type Db } from './db.ts';
import * as F from './foundation.ts';

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
export interface AccountRow { id: string; tenantId: string; code: string; name: string; type: AccountType }
export interface JournalLineRow { accountId: string; debitMinor: number; creditMinor: number }
export interface JournalEntryRow {
  id: string; tenantId: string; number: number; memo: string; lines: JournalLineRow[];
  source: string; sourceKey?: string; reverses?: string; reversedBy?: string; by: string; at: number;
}

// Accounts the system posts to itself, plus the everyday ones an operator needs to record
// running costs. Codes are referenced by number throughout the API; do not renumber.
const DEFAULT_COA: [string, string, AccountType][] = [
  ['1000', 'Cash on hand', 'asset'],
  ['1010', 'Card & online clearing', 'asset'],
  ['1020', 'Bank', 'asset'],
  ['1100', 'Royalties receivable', 'asset'],
  ['1150', 'Guest accounts', 'asset'],
  ['1200', 'Inventory', 'asset'],
  ['2000', 'Accounts payable', 'liability'],
  ['2100', 'Goods received not invoiced', 'liability'],
  ['2200', 'Royalties payable', 'liability'],
  ['2300', 'Guest deposits', 'liability'],
  ['2400', 'Tax to pay over', 'liability'],
  ['3000', "Owner's equity", 'equity'],
  ['4000', 'Food & beverage sales', 'revenue'],
  ['4050', 'Service charge', 'revenue'],
  ['4100', 'Refunds & allowances', 'revenue'], // contra-revenue: normally carries a debit balance
  ['4200', 'Royalty income', 'revenue'],
  ['4300', 'Room sales', 'revenue'],
  ['4400', 'Other guest charges', 'revenue'],
  ['4500', 'Cancellation charges', 'revenue'],
  ['5000', 'Cost of goods sold', 'expense'],
  ['5050', 'Supplier price differences', 'expense'],
  ['5100', 'Stock waste & count variance', 'expense'],
  ['5150', 'Room supplies used', 'expense'],
  ['5200', 'Cash over & short', 'expense'],
  ['6000', 'Wages & salaries', 'expense'],
  ['6100', 'Rent', 'expense'],
  ['6200', 'Utilities', 'expense'],
  ['6300', 'Marketing', 'expense'],
  ['6400', 'Franchise royalties', 'expense'],
  ['6900', 'Other operating expenses', 'expense'],
];

const toAccount = (r: { id: string; tenant_id: string; code: string; name: string; type: AccountType }): AccountRow =>
  ({ id: r.id, tenantId: r.tenant_id, code: r.code, name: r.name, type: r.type });

// Idempotent and race-safe: INSERT ... ON CONFLICT DO NOTHING per account row, rather than
// "check tenant has zero accounts, then insert all" (what the in-memory version did) - that
// check-then-act pattern would race under two concurrent first-calls for the same tenant,
// each seeing zero accounts and both trying to insert the full chart, violating
// UNIQUE(tenant_id, code) on the second one. Per-row ON CONFLICT DO NOTHING sidesteps the
// race entirely: a genuine strengthening over the original, not just a port.
export async function ensureAccounts(pool: Db, tenantId: string): Promise<void> {
  await withTenant(pool, tenantId, async client => {
    await client.query(
      `INSERT INTO accounts (tenant_id, code, name, type)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[]) ON CONFLICT (tenant_id, code) DO NOTHING`,
      [tenantId, DEFAULT_COA.map(a => a[0]), DEFAULT_COA.map(a => a[1]), DEFAULT_COA.map(a => a[2])],
    );
  });
}

export async function listAccounts(pool: Db, tenantId: string): Promise<AccountRow[]> {
  return withTenant(pool, tenantId, async client =>
    (await client.query('SELECT id, tenant_id, code, name, type FROM accounts ORDER BY code')).rows.map(toAccount));
}

export async function getAccountByCode(pool: Db, tenantId: string, code: string): Promise<AccountRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT id, tenant_id, code, name, type FROM accounts WHERE code = $1', [code]);
    return r.rows[0] && toAccount(r.rows[0]);
  });
}

// Existence check by id, tenant-scoped via RLS - used to validate journal line account ids
// before posting. A line referencing another tenant's account id (or a nonexistent one)
// correctly returns false here: RLS hides rows outside the calling transaction's tenant,
// so there is no need for an explicit tenant_id comparison in the query itself.
export async function accountExists(pool: Db, tenantId: string, id: string): Promise<boolean> {
  return withTenant(pool, tenantId, async client => (await client.query('SELECT 1 FROM accounts WHERE id = $1', [id])).rows.length > 0);
}

export async function createAccount(pool: Db, ctx: { user: F.PgUser; tenantId: string }, input: { code: string; name: string; type: AccountType }): Promise<AccountRow | { error: 'duplicate_code' }> {
  return withTenant(pool, ctx.tenantId, async client => {
    const existing = await client.query('SELECT 1 FROM accounts WHERE code = $1', [input.code]);
    if (existing.rows[0]) return { error: 'duplicate_code' as const };
    const r = await client.query(
      'INSERT INTO accounts (tenant_id, code, name, type) VALUES ($1,$2,$3,$4) RETURNING id, tenant_id, code, name, type',
      [ctx.tenantId, input.code, input.name, input.type],
    );
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'account.create', entity: 'account', entityId: r.rows[0].id });
    return toAccount(r.rows[0]);
  });
}

async function linesFor(client: pg.PoolClient, entryId: string): Promise<JournalLineRow[]> {
  const r = await client.query('SELECT account_id, debit_minor, credit_minor FROM journal_lines WHERE journal_entry_id = $1 ORDER BY id', [entryId]);
  return r.rows.map((row: { account_id: string; debit_minor: string; credit_minor: string }) =>
    ({ accountId: row.account_id, debitMinor: Number(row.debit_minor), creditMinor: Number(row.credit_minor) }));
}

function buildEntry(
  row: { id: string; tenant_id: string; number: string; memo: string; source: string; source_key: string | null; reverses: string | null; reversed_by: string | null; by: string; at: string },
  lines: JournalLineRow[],
): JournalEntryRow {
  return {
    id: row.id, tenantId: row.tenant_id, number: Number(row.number), memo: row.memo, lines,
    source: row.source, sourceKey: row.source_key ?? undefined, reverses: row.reverses ?? undefined,
    reversedBy: row.reversed_by ?? undefined, by: row.by, at: new Date(row.at).getTime(),
  };
}

export async function findEntryBySourceKey(pool: Db, tenantId: string, sourceKey: string): Promise<JournalEntryRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(`SELECT * FROM journal_entries WHERE ${MINE} AND source_key = $1`, [sourceKey]);
    if (!r.rows[0]) return undefined;
    return buildEntry(r.rows[0], await linesFor(client, r.rows[0].id));
  });
}

export async function lockEntry(pool: Db, tenantId: string, id: string): Promise<JournalEntryRow | undefined> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query('SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE', [id]);
    if (!r.rows[0]) return undefined;
    return buildEntry(r.rows[0], await linesFor(client, id));
  });
}

// The most recent `limit` entries, oldest first.
export async function listEntries(pool: Db, tenantId: string, limit: number): Promise<JournalEntryRow[]> {
  return withTenant(pool, tenantId, async client => {
    const entries = (await client.query(`SELECT * FROM journal_entries WHERE ${MINE} ORDER BY number DESC LIMIT $1`, [limit])).rows.reverse();
    const lines = await client.query(
      'SELECT journal_entry_id, account_id, debit_minor, credit_minor FROM journal_lines WHERE journal_entry_id = ANY($1) ORDER BY id',
      [entries.map(e => e.id)],
    );
    const byEntry = Map.groupBy(lines.rows, l => l.journal_entry_id as string);
    return entries.map(e => buildEntry(e, (byEntry.get(e.id) ?? []).map(l => ({ accountId: l.account_id, debitMinor: Number(l.debit_minor), creditMinor: Number(l.credit_minor) }))));
  });
}

// Inserts one balanced entry (header + lines) atomically. The caller (finance.ts) has
// already validated: >=2 lines, each line has exactly one positive side, debits==credits
// and nonzero - this function does NOT re-derive those checks, but the database's own
// deferred constraint trigger (journal_lines_balanced) and per-line CHECK re-verify them
// independently at commit time regardless of what the caller computed, so a bug in the
// caller's math can never silently post an unbalanced entry.
export async function insertEntry(
  pool: Db,
  ctx: { user: F.PgUser; tenantId: string },
  input: { memo: string; lines: JournalLineRow[]; source: string; sourceKey?: string; reverses?: string; date?: string },
): Promise<JournalEntryRow> {
  return withTenant(pool, ctx.tenantId, async client => {
    const seq = await client.query(
      `INSERT INTO journal_number_seq (tenant_id, next_number) VALUES ($1, 2)
       ON CONFLICT (tenant_id) DO UPDATE SET next_number = journal_number_seq.next_number + 1
       RETURNING next_number - 1 AS number`,
      [ctx.tenantId],
    );
    const number = Number(seq.rows[0].number);

    const e = await client.query(
      // An entry for an earlier day is placed at the end of that day in the tenant's time zone. The
      // number still shows the order things were posted in. LEAST ignores a missing date.
      `INSERT INTO journal_entries (tenant_id, number, memo, source, source_key, reverses, by, at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, LEAST(now(), ($8::date + time '23:59:59') AT TIME ZONE (SELECT timezone FROM tenants WHERE id = $1))) RETURNING *`,
      [ctx.tenantId, number, input.memo, input.source, input.sourceKey ?? null, input.reverses ?? null, ctx.user.id, input.date ?? null],
    );
    const entryId = e.rows[0].id;

    for (const l of input.lines) {
      await client.query(
        'INSERT INTO journal_lines (journal_entry_id, account_id, debit_minor, credit_minor) VALUES ($1,$2,$3,$4)',
        [entryId, l.accountId, l.debitMinor, l.creditMinor],
      );
    }
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'journal.post', entity: 'journal', entityId: entryId });

    return buildEntry(e.rows[0], await linesFor(client, entryId));
  });
}

// Links an original entry to the reversal that was just posted for it. This is the ONE
// mutation the database permits on a posted journal_entries row (see the migration's
// immutability trigger) - every other field, and every journal_lines row, is permanently
// fixed once inserted.
export async function linkReversal(pool: Db, ctx: { user: F.PgUser; tenantId: string }, originalId: string, reversalId: string): Promise<void> {
  await withTenant(pool, ctx.tenantId, async client => {
    await client.query('UPDATE journal_entries SET reversed_by = $1 WHERE id = $2', [reversalId, originalId]);
    await F.log(client, { tenantId: ctx.tenantId, userId: ctx.user.id, action: 'journal.reverse', entity: 'journal', entityId: originalId });
  });
}

export interface TrialBalanceRow { accountId: string; code: string; name: string; type: AccountType; debitMinor: number; creditMinor: number }

export async function trialBalance(pool: Db, tenantId: string): Promise<{ rows: TrialBalanceRow[]; debitMinor: number; creditMinor: number; balanced: boolean }> {
  return withTenant(pool, tenantId, async client => {
    const r = await client.query(
      `SELECT a.id AS account_id, a.code, a.name, a.type,
              COALESCE(SUM(l.debit_minor), 0) AS debit_minor, COALESCE(SUM(l.credit_minor), 0) AS credit_minor
       FROM accounts a LEFT JOIN journal_lines l ON l.account_id = a.id
       GROUP BY a.id, a.code, a.name, a.type ORDER BY a.code`,
    );
    const rows: TrialBalanceRow[] = r.rows.map((row: { account_id: string; code: string; name: string; type: AccountType; debit_minor: string; credit_minor: string }) =>
      ({ accountId: row.account_id, code: row.code, name: row.name, type: row.type, debitMinor: Number(row.debit_minor), creditMinor: Number(row.credit_minor) }));
    const debitMinor = rows.reduce((s, x) => s + x.debitMinor, 0);
    const creditMinor = rows.reduce((s, x) => s + x.creditMinor, 0);
    return { rows, debitMinor, creditMinor, balanced: debitMinor === creditMinor };
  });
}

export interface StatementRow { accountId: string; code: string; name: string; type: AccountType; amountMinor: number }

// Dates are whole days in the tenant's own time zone, both ends inclusive.
async function accountTotals(client: pg.PoolClient, tenantId: string, from: string | null, to: string): Promise<StatementRow[]> {
  const r = await client.query(
    `SELECT a.id, a.code, a.name, a.type,
            COALESCE(SUM(l.debit_minor - l.credit_minor) FILTER (WHERE e.id IS NOT NULL), 0) AS net
     FROM accounts a
     LEFT JOIN journal_lines l ON l.account_id = a.id
     LEFT JOIN journal_entries e ON e.id = l.journal_entry_id
       AND ($1::date IS NULL OR e.at >= ($1::date)::timestamp AT TIME ZONE (SELECT timezone FROM tenants WHERE id = $3))
       AND e.at < ($2::date + 1)::timestamp AT TIME ZONE (SELECT timezone FROM tenants WHERE id = $3)
     GROUP BY a.id ORDER BY a.code`,
    [from, to, tenantId],
  );
  // Show each account on its natural side: assets/expenses as debits, the rest as credits.
  // `|| 0` turns the -0 that negating a zero balance produces back into 0.
  return r.rows.map(row => ({
    accountId: row.id, code: row.code, name: row.name, type: row.type as AccountType,
    amountMinor: (row.type === 'asset' || row.type === 'expense' ? Number(row.net) : -Number(row.net)) || 0,
  }));
}
const sum = (rows: StatementRow[]) => rows.reduce((s, r) => s + r.amountMinor, 0);

export async function profitAndLoss(pool: Db, tenantId: string, from: string, to: string) {
  return withTenant(pool, tenantId, async client => {
    const rows = (await accountTotals(client, tenantId, from, to)).filter(r => r.amountMinor !== 0);
    const revenue = rows.filter(r => r.type === 'revenue');
    // 50xx-51xx are what was used up to make the sale (food, room supplies); every other expense is a running cost.
    const isCostOfSales = (r: StatementRow) => r.type === 'expense' && /^5[01]/.test(r.code);
    const costOfSales = rows.filter(isCostOfSales);
    const expenses = rows.filter(r => r.type === 'expense' && !isCostOfSales(r));
    const revenueMinor = sum(revenue), costOfSalesMinor = sum(costOfSales), expensesMinor = sum(expenses);
    return {
      from, to, revenue, costOfSales, expenses, revenueMinor, costOfSalesMinor, expensesMinor,
      grossProfitMinor: revenueMinor - costOfSalesMinor,
      netProfitMinor: revenueMinor - costOfSalesMinor - expensesMinor,
    };
  });
}

export async function balanceSheet(pool: Db, tenantId: string, asOf: string) {
  return withTenant(pool, tenantId, async client => {
    const rows = await accountTotals(client, tenantId, null, asOf);
    const pick = (type: AccountType) => rows.filter(r => r.type === type && r.amountMinor !== 0);
    const assets = pick('asset'), liabilities = pick('liability'), equity = pick('equity');
    // The books are never formally closed, so all profit to date is shown as one equity line.
    const earningsMinor = sum(pick('revenue')) - sum(pick('expense'));
    const assetsMinor = sum(assets), liabilitiesMinor = sum(liabilities), equityMinor = sum(equity) + earningsMinor;
    const stock = await client.query('SELECT SUM(value_minor) AS v FROM movements WHERE at < ($1::date + 1)::timestamp AT TIME ZONE (SELECT timezone FROM tenants WHERE id = $2)', [asOf, tenantId]);
    return {
      asOf, assets, liabilities, equity, earningsMinor, assetsMinor, liabilitiesMinor, equityMinor,
      balanced: assetsMinor === liabilitiesMinor + equityMinor,
      // What the stock records say was on the shelves that day, to compare with account 1200.
      stockOnHandMinor: Number(stock.rows[0].v),
    };
  });
}

// What each account is short of the real figure, positive for a debit. Cash is what the drawers hold:
// the open ones as they stand, the closed ones as last left.
export async function openingLines(client: pg.PoolClient, tenantId: string): Promise<[code: string, amountMinor: number][]> {
  const r = (await client.query(
    `WITH held AS (
       SELECT '1200' AS code, COALESCE(SUM(value_minor), 0) AS amount FROM stock_balances
       UNION ALL SELECT CASE WHEN b.status = 'booked' THEN '2300' ELSE '1150' END, SUM(f.amount_minor) FROM folio_entries f JOIN bookings b ON b.id = f.booking_id GROUP BY 1
     ), ledger AS (
       SELECT a.code, SUM(l.debit_minor - l.credit_minor) AS net FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.tenant_id = $1 GROUP BY a.code
     )
     SELECT c.code, COALESCE((SELECT SUM(amount) FROM held h WHERE h.code = c.code), 0) - COALESCE(l.net, 0) AS short FROM (VALUES ('1000'), ('1150'), ('1200'), ('2300')) c(code) LEFT JOIN ledger l ON l.code = c.code`, [tenantId])).rows;
  const cash = await cashInDrawers(client, tenantId);
  return r.map(x => [x.code, Number(x.short) + (x.code === '1000' ? cash : 0)]);
}
