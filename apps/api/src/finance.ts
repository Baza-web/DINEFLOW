import type { IncomingMessage, ServerResponse } from 'node:http';
import type pg from 'pg';
import type { Deps } from './restaurant.ts';
import * as F from './foundation.ts';
import type { Account, AccountType, JournalEntry, JournalLine, Store } from './store.ts';

const MODULE = 'finance';
const TYPES = new Set<string>(['asset', 'liability', 'equity', 'revenue', 'expense']);
const minor = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

const DEFAULT_COA: [string, string, AccountType][] = [
  ['1000', 'Cash on hand', 'asset'],
  ['1010', 'Card & online clearing', 'asset'],
  ['1200', 'Inventory', 'asset'],
  ['2100', 'Goods received not invoiced', 'liability'],
  ['4000', 'Food & beverage sales', 'revenue'],
  ['5000', 'Cost of goods sold', 'expense'],
];

export function ensureAccounts(store: Store, tenantId: string) {
  if (store.scoped(store.accounts, tenantId).length > 0) return;
  for (const [code, name, type] of DEFAULT_COA) {
    const a = { id: store.id('acc'), tenantId, code, name, type };
    store.accounts.set(a.id, a);
  }
}

const accountByCode = (store: Store, tenantId: string, code: string): Account | undefined =>
  store.scoped(store.accounts, tenantId).find(a => a.code === code);

// Single entry point for writing the ledger: validates balance, freezes the entry, never edits afterwards.
export function postJournal(store: Store, e: { tenantId: string; memo: string; lines: JournalLine[]; source: string; sourceKey?: string; reverses?: string; by: string }): JournalEntry | { error: string } {
  if (e.lines.length < 2) return { error: 'needs_two_lines' };
  let dr = 0, cr = 0;
  for (const l of e.lines) {
    const acc = store.scopedGet(store.accounts, e.tenantId, l.accountId);
    if (!acc || !minor(l.debitMinor) || !minor(l.creditMinor) || (l.debitMinor > 0) === (l.creditMinor > 0)) return { error: 'invalid_line' };
    dr += l.debitMinor; cr += l.creditMinor;
  }
  if (dr !== cr || dr === 0) return { error: 'unbalanced' };
  if (e.sourceKey) {
    const dup = store.scoped(store.journal, e.tenantId).find(j => j.sourceKey === e.sourceKey);
    if (dup) return dup;
  }
  const number = (store.orderSeq.get(`je|${e.tenantId}`) ?? 0) + 1;
  store.orderSeq.set(`je|${e.tenantId}`, number);
  const entry: JournalEntry = Object.freeze({ id: store.id('je'), number, at: Date.now(), ...e, lines: e.lines.map(l => Object.freeze({ ...l })) as JournalLine[] });
  store.journal.set(entry.id, entry);
  return entry;
}

// Automatic postings only run for tenants whose plan includes finance. Plan/subscription
// data moved to Postgres (foundation.ts) - the in-memory store never had it refreshed, so
// this must query real Postgres rather than the dead store.plans/store.subscriptions maps.
export async function autoPost(pool: pg.Pool, store: Store, tenantId: string, memo: string, source: string, sourceKey: string, by: string, lines: [string, 'dr' | 'cr', number][]) {
  if (!(await F.planIncludesModule(pool, tenantId, MODULE)) || lines.every(l => l[2] === 0)) return;
  ensureAccounts(store, tenantId);
  const jl = lines.filter(l => l[2] > 0).map(([code, side, amt]) => ({ accountId: accountByCode(store, tenantId, code)!.id, debitMinor: side === 'dr' ? amt : 0, creditMinor: side === 'cr' ? amt : 0 }));
  postJournal(store, { tenantId, memo, lines: jl, source, sourceKey, by });
}

export async function financeRoutes(d: Deps, req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  const { store, authorize, send, readJson, str } = d;
  const route = `${req.method} ${path}`;
  const deny = (c: { status: number; error: string }) => { send(res, c.status, { error: c.error }); return true; };
  const bad = (error = 'invalid_input') => { send(res, 400, { error }); return true; };

  if (route === 'GET /accounts') {
    const c = await authorize(req, MODULE, 'fin.account.view');
    if ('error' in c) return deny(c);
    ensureAccounts(store, c.tenantId);
    send(res, 200, store.scoped(store.accounts, c.tenantId));
    return true;
  }
  if (route === 'POST /accounts') {
    const c = await authorize(req, MODULE, 'fin.account.manage');
    if ('error' in c) return deny(c);
    ensureAccounts(store, c.tenantId);
    const b = await readJson(req);
    const code = str(b.code), name = str(b.name), type = str(b.type);
    if (!code || !name || !type || !TYPES.has(type)) return bad();
    if (accountByCode(store, c.tenantId, code)) return bad('duplicate_code');
    const a = { id: store.id('acc'), tenantId: c.tenantId, code, name, type: type as AccountType };
    store.accounts.set(a.id, a);
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'account.create', entity: 'account', entityId: a.id });
    send(res, 201, a);
    return true;
  }
  if (route === 'GET /journal') {
    const c = await authorize(req, MODULE, 'fin.journal.view');
    if ('error' in c) return deny(c);
    send(res, 200, store.scoped(store.journal, c.tenantId));
    return true;
  }
  if (route === 'POST /journal') {
    const c = await authorize(req, MODULE, 'fin.journal.post');
    if ('error' in c) return deny(c);
    ensureAccounts(store, c.tenantId);
    const b = await readJson(req);
    const memo = str(b.memo);
    if (!memo || !Array.isArray(b.lines)) return bad();
    const lines = (b.lines as Record<string, unknown>[]).map(l => ({ accountId: String(l?.accountId), debitMinor: (l?.debitMinor ?? 0) as number, creditMinor: (l?.creditMinor ?? 0) as number }));
    const key = str(b.idempotencyKey);
    const r = postJournal(store, { tenantId: c.tenantId, memo, lines, source: 'manual', sourceKey: key && `manual:${key}`, by: c.user.id });
    if ('error' in r) return bad(r.error);
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'journal.post', entity: 'journal', entityId: r.id });
    send(res, 201, r);
    return true;
  }
  const rev = /^POST \/journal\/([^/]+)\/reverse$/.exec(route);
  if (rev) {
    const c = await authorize(req, MODULE, 'fin.journal.reverse');
    if ('error' in c) return deny(c);
    const orig = store.scopedGet(store.journal, c.tenantId, rev[1]!);
    if (!orig) { send(res, 404, { error: 'not_found' }); return true; }
    if (orig.reversedBy || orig.reverses) return bad('already_reversed');
    const r = postJournal(store, { tenantId: c.tenantId, memo: `Reversal of #${orig.number}`, lines: orig.lines.map(l => ({ accountId: l.accountId, debitMinor: l.creditMinor, creditMinor: l.debitMinor })), source: 'reversal', reverses: orig.id, by: c.user.id });
    if ('error' in r) return bad(r.error);
    // The original is replaced by a frozen copy that records the link; amounts are never altered.
    store.journal.set(orig.id, Object.freeze({ ...orig, reversedBy: r.id }));
    store.log({ tenantId: c.tenantId, userId: c.user.id, action: 'journal.reverse', entity: 'journal', entityId: orig.id });
    send(res, 201, r);
    return true;
  }
  if (route === 'GET /reports/trial-balance') {
    const c = await authorize(req, MODULE, 'fin.report.view');
    if ('error' in c) return deny(c);
    ensureAccounts(store, c.tenantId);
    const totals = new Map<string, { dr: number; cr: number }>();
    for (const j of store.scoped(store.journal, c.tenantId)) for (const l of j.lines) {
      const t = totals.get(l.accountId) ?? { dr: 0, cr: 0 };
      t.dr += l.debitMinor; t.cr += l.creditMinor; totals.set(l.accountId, t);
    }
    const rows = store.scoped(store.accounts, c.tenantId).sort((a, b) => a.code.localeCompare(b.code)).map(a => {
      const t = totals.get(a.id) ?? { dr: 0, cr: 0 };
      return { accountId: a.id, code: a.code, name: a.name, type: a.type, debitMinor: t.dr, creditMinor: t.cr };
    });
    const debitMinor = rows.reduce((s, r) => s + r.debitMinor, 0);
    const creditMinor = rows.reduce((s, r) => s + r.creditMinor, 0);
    send(res, 200, { rows, debitMinor, creditMinor, balanced: debitMinor === creditMinor });
    return true;
  }
  return false;
}
