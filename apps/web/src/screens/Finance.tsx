import { useState } from 'react';
import { BookText, Plus, Trash2 } from 'lucide-react';
import { api, can, post } from '../lib/api';
import { addDays, dateTime, day, money, parseMoney, percent, today, words } from '../lib/format';
import { useLoad, useOnceKey, useOutlets } from '../lib/hooks';
import type { Account, BalanceSheet, JournalEntry, ProfitAndLoss, StatementRow } from '../lib/types';
import { Badge, check, Empty, Field, FormDialog, Loading, Notice, Page, Segmented, Stat, Table, Tabs, toast } from '../ui/ui';

export function Finance({ parts }: { parts: string[] }) {
  const report = can('fin.report.view'), journal = can('fin.journal.view') && can('fin.account.view');
  const tabs: [string, string][] = [...(report ? [['profit', 'Profit and loss'], ['balance', 'Balance sheet']] as [string, string][] : []), ...(journal ? [['journal', 'Journal']] as [string, string][] : []), ...(report ? [['accounts', 'Accounts']] as [string, string][] : [])];
  const tab = tabs.find(t => t[0] === parts[0])?.[0] ?? tabs[0]?.[0] ?? '';
  const [doing, setDoing] = useState<'expense' | 'entry' | 'account' | null>(null);
  const [version, setVersion] = useState(0);
  const { outletId } = useOutlets();
  const canPost = can('fin.journal.post') && can('fin.account.view');
  const done = () => setVersion(v => v + 1);
  return (
    <Page title="Finance" sub={outletId ? 'These figures are for all outlets together. Sales, stock and bills post here by themselves' : 'Sales, refunds, stock and supplier bills post here by themselves'} actions={<>
      {tab === 'journal' && canPost && <button className="ghost" onClick={() => setDoing('entry')}>Journal entry</button>}
      {tab === 'accounts' && can('fin.account.manage') && <button className="ghost" onClick={() => setDoing('account')}>Add account</button>}
      {canPost && <button onClick={() => setDoing('expense')}><Plus aria-hidden /> Record expense</button>}
    </>}>
      <Tabs base="finance" current={tab} items={tabs} />
      <div key={version}>{tab === 'profit' && <Profit />}{tab === 'balance' && <Balance />}{tab === 'journal' && <Journal />}{tab === 'accounts' && <Accounts />}</div>
      {doing === 'expense' && <Expense onClose={() => setDoing(null)} onDone={done} />}
      {doing === 'entry' && <Entry onClose={() => setDoing(null)} onDone={done} />}
      {doing === 'account' && <NewAccount onClose={() => setDoing(null)} onDone={done} />}
    </Page>
  );
}

const Lines = ({ rows }: { rows: StatementRow[] }) => <>{rows.map(r => <tr key={r.accountId}><td>{r.name}</td><td className="num">{money(r.amountMinor)}</td></tr>)}</>;
const Sum = ({ label, value, strong }: { label: string; value: number; strong?: boolean }) => <tr className={strong ? 'sum strong' : 'sum'}><th scope="row">{label}</th><td className="num">{money(value)}</td></tr>;
const Head = ({ children }: { children: string }) => <tr className="section"><th colSpan={2} scope="colgroup">{children}</th></tr>;

function Profit() {
  const now = today();
  const month = now.slice(0, 8) + '01';
  const lastEnd = addDays(month, -1);
  const presets: Record<string, [string, string]> = { month: [month, now], last: [lastEnd.slice(0, 8) + '01', lastEnd], year: [now.slice(0, 5) + '01-01', now] };
  const [range, setRange] = useState<[string, string]>(presets.month!);
  const [from, to] = range;
  const valid = !!from && !!to && from <= to;
  const { data: p, error, reload } = useLoad(() => (valid ? api<ProfitAndLoss>('GET', `/reports/profit-and-loss?from=${from}&to=${to}`) : Promise.resolve(undefined)), [from, to]);
  const chosen = Object.keys(presets).find(k => presets[k]!.join() === range.join()) ?? '';
  const share = (v: number) => (p && p.revenueMinor > 0 ? `${percent(Math.round((v * 1000) / p.revenueMinor) * 10)} of sales` : undefined);
  return <>
    <div className="toolbar">
      <Segmented label="Period" value={chosen} options={[['month', 'This month'], ['last', 'Last month'], ['year', 'This year']]} onChange={k => setRange(presets[k]!)} />
      <input type="date" aria-label="From" value={from} max={to} onChange={e => setRange([e.target.value, to])} /><span>to</span><input type="date" aria-label="To" value={to} min={from} onChange={e => setRange([from, e.target.value])} />
    </div>
    {!valid ? <Notice>Choose a start date that is on or before the end date.</Notice> : !p ? <Loading error={error} retry={reload} /> : <>
      <div className="stats"><Stat label="Sales, less refunds" value={money(p.revenueMinor)} /><Stat label="Gross profit" value={money(p.grossProfitMinor)} note={share(p.grossProfitMinor)} /><Stat label="Net profit" value={money(p.netProfitMinor)} note={share(p.netProfitMinor)} /></div>
      <div className="table-wrap statement"><table><caption>Profit and loss, {day(p.from)} to {day(p.to)}</caption><tbody>
        <Head>Sales</Head><Lines rows={p.revenue} /><Sum label="Sales, less refunds" value={p.revenueMinor} />
        <Head>Cost of sales</Head><Lines rows={p.costOfSales} /><Sum label="Gross profit" value={p.grossProfitMinor} />
        <Head>Running costs</Head><Lines rows={p.expenses} /><Sum label="Total running costs" value={p.expensesMinor} />
        <Sum strong label={p.netProfitMinor < 0 ? 'Net loss' : 'Net profit'} value={p.netProfitMinor} />
      </tbody></table></div>
    </>}
  </>;
}

function Balance() {
  const [asOf, setAsOf] = useState(today());
  const { data: b, error, reload } = useLoad(() => api<BalanceSheet>('GET', `/reports/balance-sheet?asOf=${asOf}`), [asOf]);
  return <>
    <div className="toolbar"><label className="inline">As of <input type="date" value={asOf} onChange={e => e.target.value && setAsOf(e.target.value)} /></label></div>
    {!b ? <Loading error={error} retry={reload} /> : <>
      {!b.balanced && <Notice>The balance sheet does not balance. Contact support before relying on these figures.</Notice>}
      <div className="table-wrap statement"><table><caption>Balance sheet at {day(b.asOf)}</caption><tbody>
        <Head>What the business has</Head><Lines rows={b.assets} /><Sum strong label="Total assets" value={b.assetsMinor} />
        <Head>What it owes</Head><Lines rows={b.liabilities} /><Sum label="Total liabilities" value={b.liabilitiesMinor} />
        <Head>Owner's share</Head><Lines rows={b.equity} /><tr><td>Profit to date</td><td className="num">{money(b.earningsMinor)}</td></tr><Sum label="Total equity" value={b.equityMinor} />
        <Sum strong label="Liabilities and equity" value={b.liabilitiesMinor + b.equityMinor} />
      </tbody></table></div>
    </>}
  </>;
}

const useAccounts = () => useLoad(() => api<Account[]>('GET', '/accounts'), []);

function Journal() {
  const { data: accounts } = useAccounts();
  const { data, error, reload } = useLoad(async () => (await api<JournalEntry[]>('GET', '/journal')).reverse(), []);
  const [reversing, setReversing] = useState<JournalEntry | null>(null);
  if (!data || !accounts) return <Loading error={error} retry={reload} />;
  if (!data.length) return <Empty icon={BookText} title="No entries yet">Take a payment or record an expense and it appears here.</Empty>;
  const name = (id: string) => accounts.find(a => a.id === id)?.name ?? '–';
  return <>
    {data.length === 500 && <p className="muted">Latest 500 entries</p>}
    <Table caption="Journal" rows={data} rowKey={e => e.id} cols={[
      { head: 'Entry', cell: e => e.number }, { head: 'Date', cell: e => dateTime(e.at) },
      { head: 'Description', cell: e => <>{e.memo}{e.reversedBy && <> <Badge>Reversed</Badge></>}</> },
      { head: 'Debit', cell: e => e.lines.filter(l => l.debitMinor).map((l, i) => <div className="split-line" key={i}><span>{name(l.accountId)}</span> <span>{money(l.debitMinor)}</span></div>) },
      { head: 'Credit', cell: e => e.lines.filter(l => l.creditMinor).map((l, i) => <div className="split-line" key={i}><span>{name(l.accountId)}</span> <span>{money(l.creditMinor)}</span></div>) },
      { head: '', cell: e => e.source === 'manual' && !e.reversedBy && can('fin.journal.reverse') && <button className="ghost small" onClick={() => setReversing(e)}>Reverse</button> },
    ]} />
    {reversing && <FormDialog danger title={`Reverse entry ${reversing.number}?`} submit="Reverse entry" onClose={() => setReversing(null)} onSubmit={async () => { await post(`/journal/${reversing.id}/reverse`); await reload(); toast('Entry reversed'); }}>
      <p>“{reversing.memo}” stays in the journal, and a second entry cancels it out.</p>
    </FormDialog>}
  </>;
}

interface TrialRow { accountId: string; code: string; name: string; type: string; debitMinor: number; creditMinor: number }
function Accounts() {
  const { data, error, reload } = useLoad(() => api<{ rows: TrialRow[] }>('GET', '/reports/trial-balance'), []);
  if (!data) return <Loading error={error} retry={reload} />;
  const net = (r: TrialRow) => r.debitMinor - r.creditMinor;
  const total = data.rows.reduce((s, r) => s + Math.max(0, net(r)), 0);
  return <Table caption="Accounts and balances" rows={data.rows} rowKey={r => r.accountId} cols={[
    { head: 'Code', cell: r => r.code }, { head: 'Account', cell: r => r.name }, { head: 'Type', cell: r => words(r.type) },
    { head: 'Debit', num: true, cell: r => (net(r) > 0 ? money(net(r)) : '–') }, { head: 'Credit', num: true, cell: r => (net(r) < 0 ? money(-net(r)) : '–') },
  ]} foot={<tfoot><tr><th colSpan={3} scope="row">Total</th><td className="num" data-label="Debit">{money(total)}</td><td className="num" data-label="Credit">{money(data.rows.reduce((s, r) => s + Math.max(0, -net(r)), 0))}</td></tr></tfoot>} />;
}

function Expense({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { data: accounts, error, reload } = useAccounts();
  const [account, setAccount] = useState('');
  const [amount, setAmount] = useState('');
  const [from, setFrom] = useState('1020');
  const [memo, setMemo] = useState('');
  const [date, setDate] = useState(today());
  const once = useOnceKey(JSON.stringify([account, amount, from, memo, date]));
  return (
    <FormDialog title="Record an expense" submit="Record expense" disabled={!accounts} onClose={onClose} onSubmit={async () => {
      const minor = check(parseMoney(amount) || undefined, 'Enter an amount, for example 25000.00.');
      const paid = accounts!.find(a => a.code === from)!;
      await post('/journal', { idempotencyKey: once.key(), date: date || undefined, memo: memo.trim() || accounts!.find(a => a.id === account)?.name, lines: [{ accountId: check(account, 'Choose what it was for.'), debitMinor: minor }, { accountId: paid.id, creditMinor: minor }] });
      once.done(); onDone(); toast('Expense recorded');
    }}>
      {!accounts ? <Loading error={error} retry={reload} /> : <>
        <Field label="What was it for"><select data-autofocus value={account} onChange={e => setAccount(e.target.value)}><option value="">Choose…</option>{accounts.filter(a => a.type === 'expense' && a.code >= '6000').map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
        <div className="pair"><Field label="Amount"><input inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></Field>
          <Field label="Paid from"><select value={from} onChange={e => setFrom(e.target.value)}><option value="1020">Bank</option><option value="1000">Cash</option></select></Field></div>
        <Field label="Date" hint="The day the cost belongs to"><input type="date" value={date} max={today()} onChange={e => setDate(e.target.value)} /></Field>
        <Field label="Note (optional)"><input value={memo} maxLength={200} onChange={e => setMemo(e.target.value)} placeholder="e.g. December rent" /></Field>
        <p className="muted">Buying food? Use Purchasing or Inventory so stock is updated too. Paid from an open cash drawer? Record it on the Cash drawer screen.</p>
      </>}
    </FormDialog>
  );
}

function Entry({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { data: accounts, error, reload } = useAccounts();
  const [memo, setMemo] = useState('');
  const blank = { accountId: '', debit: '', credit: '' };
  const [lines, setLines] = useState([blank, blank]);
  const set = (i: number, patch: object) => setLines(ls => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const [date, setDate] = useState(today());
  const once = useOnceKey(JSON.stringify([memo, lines, date]));
  const sum = (k: 'debit' | 'credit') => lines.reduce((s, l) => s + (parseMoney(l[k]) ?? 0), 0);
  return (
    <FormDialog title="Journal entry" submit="Post entry" disabled={!accounts} onClose={onClose} onSubmit={async () => {
      check(memo.trim(), 'Describe the entry.');
      const body = lines.filter(l => l.accountId || l.debit || l.credit).map(l => {
        check(l.accountId, 'Choose an account on every line.');
        check(!!l.debit !== !!l.credit, 'Each line needs either a debit or a credit.');
        const minor = check(parseMoney(l.debit || l.credit) || undefined, 'Enter amounts like 1500.00.');
        return { accountId: l.accountId, ...(l.debit ? { debitMinor: minor } : { creditMinor: minor }) };
      });
      check(body.length > 1 && sum('debit') === sum('credit'), `Debits (${money(sum('debit'))}) and credits (${money(sum('credit'))}) must be equal.`);
      await post('/journal', { idempotencyKey: once.key(), memo: memo.trim(), date: date || undefined, lines: body });
      once.done(); onDone(); toast('Entry posted');
    }}>
      {!accounts ? <Loading error={error} retry={reload} /> : <>
        <Field label="Description"><input data-autofocus value={memo} maxLength={200} onChange={e => setMemo(e.target.value)} /></Field>
        <Field label="Date"><input type="date" value={date} max={today()} onChange={e => setDate(e.target.value)} /></Field>
        {lines.map((l, i) => (
          <div className="po-line" key={i}>
            <Field label="Account"><select value={l.accountId} onChange={e => set(i, { accountId: e.target.value })}><option value="">Choose…</option>{accounts.map(a => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select></Field>
            <Field label="Debit"><input inputMode="decimal" value={l.debit} onChange={e => set(i, { debit: e.target.value, credit: '' })} /></Field>
            <Field label="Credit"><input inputMode="decimal" value={l.credit} onChange={e => set(i, { credit: e.target.value, debit: '' })} /></Field>
            {lines.length > 2 && <button type="button" className="icon" aria-label="Remove this line" onClick={() => setLines(ls => ls.filter((_, j) => j !== i))}><Trash2 aria-hidden /></button>}
          </div>
        ))}
        <button type="button" className="link" onClick={() => setLines(ls => [...ls, blank])}><Plus aria-hidden /> Add line</button>
        <dl className="totals"><dt>Debits</dt><dd>{money(sum('debit'))}</dd><dt>Credits</dt><dd>{money(sum('credit'))}</dd></dl>
      </>}
    </FormDialog>
  );
}

function NewAccount({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState('expense');
  return (
    <FormDialog title="Add an account" submit="Add account" onClose={onClose} onSubmit={async () => { await post('/accounts', { code: check(code.trim(), 'Enter a code.'), name: check(name.trim(), 'Enter a name.'), type }); onDone(); toast(`${name.trim()} added`); }}>
      <div className="pair"><Field label="Code" hint="Running costs use 6000 and above"><input data-autofocus inputMode="numeric" value={code} onChange={e => setCode(e.target.value)} placeholder="6500" /></Field>
        <Field label="Type"><select value={type} onChange={e => setType(e.target.value)}>{['asset', 'liability', 'equity', 'revenue', 'expense'].map(t => <option key={t} value={t}>{words(t)}</option>)}</select></Field></div>
      <Field label="Name"><input value={name} onChange={e => setName(e.target.value)} /></Field>
    </FormDialog>
  );
}
