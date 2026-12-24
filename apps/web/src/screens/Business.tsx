import { Fragment, useState } from 'react';
import { Building2, Handshake, History, Plus } from 'lucide-react';
import { api, can, getSession, post } from '../lib/api';
import { addDays, dateTime, day, errorText, money, percent, plural, today, words } from '../lib/format';
import { loadOutlets, useLoad } from '../lib/hooks';
import { ChargesDialog, chargesText } from './Charges';
import type { Agreement, AuditRow, Outlet, RoyaltyStatement } from '../lib/types';
import { Badge, check, Empty, Field, FormDialog, Loading, Page, Stat, Table, Tabs, toast } from '../ui/ui';

// ---------- Organisation ----------
interface Company { id: string; name: string }
interface Brand { id: string; name: string; companyId: string }
type Kind = 'outlet' | 'brand' | 'company';

export function Organisation() {
  const { data, error, reload } = useLoad(async () => {
    const [companies, brands, outlets] = await Promise.all([
      can('org.company.view') ? api<Company[]>('GET', '/companies') : [], can('org.brand.view') ? api<Brand[]>('GET', '/brands') : [], api<Outlet[]>('GET', '/outlets')]);
    return { companies, brands, outlets };
  }, []);
  const [adding, setAdding] = useState<Kind | null>(null);
  const [charging, setCharging] = useState<Outlet | null>(null);
  const s = getSession()!;
  const refresh = async () => { await Promise.all([reload(), loadOutlets().catch(() => {})]); };
  return (
    <Page title="Organisation" sub={`${s.tenantName} · ${words(s.plan ?? '')} plan · ${s.currency} · ${s.timezone}`} actions={<>
      {can('org.company.create') && <button className="ghost" onClick={() => setAdding('company')}>Add company</button>}
      {can('org.brand.create') && data && data.companies.length > 0 && <button className="ghost" onClick={() => setAdding('brand')}>Add brand</button>}
      {can('org.outlet.create') && <button onClick={() => setAdding('outlet')}><Plus aria-hidden /> Add outlet</button>}
    </>}>
      {!data ? <Loading error={error} retry={reload} /> : <>
        {data.outlets.length === 0 ? <Empty icon={Building2} title="No outlets yet">An outlet is a place you sell from: a restaurant, a stall or a kitchen. Companies and brands are optional.</Empty> : (
          <Table caption="Outlets" rows={data.outlets} rowKey={o => o.id} cols={[
            { head: 'Outlet', cell: o => o.name }, { head: 'Brand', cell: o => data.brands.find(b => b.id === o.brandId)?.name ?? '–' },
            { head: 'Company', cell: o => data.companies.find(c => c.id === o.companyId)?.name ?? '–' },
            { head: 'Added to bills', cell: o => chargesText(o) || 'Nothing' },
            { head: '', cell: o => can('org.outlet.update') && <button className="ghost small" aria-label={`Service charge and tax, ${o.name}`} onClick={() => setCharging(o)}>Service charge and tax</button> },
          ]} />
        )}
        {data.companies.length > 0 && <><h2 className="gap">Companies and brands</h2>
          <Table caption="Companies and brands" rows={data.companies} rowKey={c => c.id} cols={[
            { head: 'Company', cell: c => c.name }, { head: 'Brands', cell: c => data.brands.filter(b => b.companyId === c.id).map(b => b.name).join(', ') || '–' },
            { head: 'Outlets', num: true, cell: c => data.outlets.filter(o => o.companyId === c.id).length },
          ]} /></>}
      </>}
      {adding && data && <AddPart kind={adding} parents={adding === 'brand' ? data.companies : adding === 'outlet' ? data.brands : []} onClose={() => setAdding(null)} onDone={refresh} />}
      {charging && <ChargesDialog outlet={charging} onClose={() => setCharging(null)} onDone={refresh} />}
    </Page>
  );
}

function AddPart({ kind, parents, onClose, onDone }: { kind: Kind; parents: { id: string; name: string }[]; onClose: () => void; onDone: () => Promise<void> }) {
  const [name, setName] = useState('');
  const [parent, setParent] = useState('');
  return (
    <FormDialog title={`Add ${kind === 'outlet' ? 'an' : 'a'} ${kind}`} submit={`Add ${kind}`} onClose={onClose} onSubmit={async () => {
      check(name.trim(), 'Enter a name.');
      if (kind === 'brand') check(parent, 'Choose the company it belongs to.');
      await post({ outlet: '/outlets', brand: '/brands', company: '/companies' }[kind], { name: name.trim(), ...(parent && (kind === 'brand' ? { companyId: parent } : { brandId: parent })) });
      await onDone(); toast(`${name.trim()} added`);
    }}>
      <Field label="Name"><input data-autofocus value={name} onChange={e => setName(e.target.value)} /></Field>
      {parents.length > 0 && <Field label={kind === 'brand' ? 'Company' : 'Brand (optional)'}><select value={parent} onChange={e => setParent(e.target.value)}><option value="">{kind === 'brand' ? 'Choose…' : 'None'}</option>{parents.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>}
    </FormDialog>
  );
}

// ---------- Franchise ----------
export function Franchise({ parts }: { parts: string[] }) {
  const tab = parts[0] === 'royalties' ? 'royalties' : 'agreements';
  const { data, error, reload } = useLoad(async () => {
    const [agreements, statements] = await Promise.all([api<Agreement[]>('GET', '/franchise/agreements'), can('franchise.royalty.view') ? api<RoyaltyStatement[]>('GET', '/franchise/royalty-statements') : []]);
    return { agreements, statements: statements.sort((a, b) => b.periodStart.localeCompare(a.periodStart)) };
  }, []);
  const [computing, setComputing] = useState<Agreement | null>(null);
  const [settling, setSettling] = useState<RoyaltyStatement | null>(null);
  const name = (id: string) => data?.agreements.find(a => a.id === id)?.counterpartName ?? '–';
  const due = (role: string) => data!.statements.filter(s => s.role === role && !s.paidOn).reduce((t, s) => t + s.royaltyDueMinor, 0);
  const both = new Set(data?.agreements.map(a => a.role)).size;
  return (
    <Page title="Franchise" sub="Agreements and the royalties due on them">
      <Tabs base="franchise" current={tab} items={[['agreements', 'Agreements'], ['royalties', 'Royalty statements']]} />
      {!data ? <Loading error={error} retry={reload} /> : data.agreements.length === 0 ? <Empty icon={Handshake} title="No franchise agreements">DINEFLOW sets these up between two restaurant groups. Contact your account manager to add one.</Empty> : <>
        <div className="stats">
          <Stat label="Active agreements" value={data.agreements.filter(a => a.status === 'active').length} />
          {data.agreements.some(a => a.role === 'franchisor') && <Stat label="Royalties owed to you" value={money(due('franchisor'))} />}
          {data.agreements.some(a => a.role === 'franchisee') && <Stat label="Royalties you owe" value={money(due('franchisee'))} />}
        </div>
        {tab === 'agreements' ? (
          <Table caption="Franchise agreements" rows={data.agreements} rowKey={a => a.id} cols={[
            { head: both > 1 ? 'With' : data.agreements[0]!.role === 'franchisor' ? 'Franchisee' : 'Franchisor', cell: a => a.counterpartName },
            { head: 'Royalty', cell: a => (a.royaltyModel === 'flat' ? `${percent(a.flatRateBp!)} of sales` : a.tiers.map(t => <Fragment key={t.tierOrder}>{percent(t.rateBp)} {t.salesToMinor === null ? `above ${money(t.salesFromMinor)}` : `up to ${money(t.salesToMinor)}`}<br /></Fragment>)) },
            { head: 'Minimum a month', num: true, cell: a => (a.minimumGuaranteedMinor === null ? '–' : money(a.minimumGuaranteedMinor)) },
            { head: 'From', cell: a => day(a.startsOn) },
            { head: 'Status', cell: a => (a.endsOn ? <Badge>{a.endsOn < today() ? 'Ended' : 'Ends'} {day(a.endsOn)}</Badge> : <Badge tone="ok">Active</Badge>) },
            { head: '', cell: a => a.role === 'franchisor' && can('franchise.royalty.compute') && <button className="ghost small" onClick={() => setComputing(a)}>Work out royalty</button> },
          ]} />
        ) : data.statements.length === 0 ? <Empty icon={Handshake} title="No statements yet">The franchisor works these out for each month, from the franchisee's recorded sales.</Empty> : (
          <Table caption="Royalty statements" rows={data.statements} rowKey={s => s.id} cols={[
            { head: 'Period', cell: s => `${day(s.periodStart)} to ${day(s.periodEnd)}` }, { head: 'With', cell: s => name(s.agreementId) },
            { head: 'Sales', num: true, cell: s => money(s.grossSalesMinor) },
            { head: 'Royalty due', num: true, cell: s => <>{money(s.royaltyDueMinor)}{s.royaltyDueMinor > s.computedRoyaltyMinor && <small className="muted"> minimum</small>}</> },
            { head: 'Status', cell: s => (s.paidOn ? <Badge tone="ok">{s.role === 'franchisor' ? 'Received' : 'Paid'} {day(s.paidOn)}</Badge> : s.royaltyDueMinor === 0 ? <Badge>Nothing due</Badge> : <Badge tone="warn">Not paid yet</Badge>) },
            { head: '', cell: s => !s.paidOn && s.royaltyDueMinor > 0 && can('fin.journal.post') && <button className="ghost small" onClick={() => setSettling(s)}>{s.role === 'franchisor' ? 'Money received' : 'I paid this'}</button> },
          ]} />
        )}
      </>}
      {settling && <SettleDialog s={settling} name={name(settling.agreementId)} onClose={() => setSettling(null)} onDone={reload} />}
      {computing && <ComputeDialog a={computing} onClose={() => setComputing(null)} onDone={reload} />}
    </Page>
  );
}

function ComputeDialog({ a, onClose, onDone }: { a: Agreement; onClose: () => void; onDone: () => Promise<void> }) {
  const last = addDays(today().slice(0, 8) + '01', -1).slice(0, 7);
  const [month, setMonth] = useState(a.endsOn && a.endsOn.slice(0, 7) < last ? a.endsOn.slice(0, 7) : last);
  return (
    <FormDialog title={`Royalty from ${a.counterpartName}`} submit="Create statement" onClose={onClose} onSubmit={async () => {
      check(/^\d{4}-\d\d$/.test(month), 'Choose the month.');
      const s = await post<RoyaltyStatement>(`/franchise/agreements/${a.id}/royalty-statements`, { month });
      await onDone(); toast(`Royalty due: ${money(s.royaltyDueMinor)}`);
    }}>
      <p className="muted">Uses sales recorded in {a.counterpartName}'s books, less refunds. It is added to both sides' accounts and cannot be changed later.</p>
      <Field label="Month" hint="If the agreement starts or ends during the month, only its days are counted and the minimum is smaller."><input data-autofocus type="month" value={month} min={a.startsOn.slice(0, 7)} max={last} onChange={e => setMonth(e.target.value)} placeholder="2026-11" /></Field>
    </FormDialog>
  );
}

function SettleDialog({ s, name, onClose, onDone }: { s: RoyaltyStatement; name: string; onClose: () => void; onDone: () => Promise<void> }) {
  const [paidOn, setPaidOn] = useState(today());
  const [account, setAccount] = useState('1020');
  const got = s.role === 'franchisor';
  return (
    <FormDialog title={got ? `Royalty received from ${name}` : `Royalty paid to ${name}`} submit={got ? 'Record it as received' : 'Record it as paid'} onClose={onClose} onSubmit={async () => {
      await post(`/franchise/royalty-statements/${s.id}/paid`, { paidOn: check(paidOn, 'Choose the day.'), account }); await onDone(); toast(got ? 'Recorded as received' : 'Recorded as paid');
    }}>
      <p><strong>{money(s.royaltyDueMinor)}</strong> for {day(s.periodStart)} to {day(s.periodEnd)}. This goes into your own books only and cannot be undone. It moves no money.</p>
      <div className="pair"><Field label="Day"><input type="date" value={paidOn} min={addDays(s.periodEnd, 1)} max={today()} onChange={e => setPaidOn(e.target.value)} /></Field>
        <Field label={got ? 'Paid into' : 'Paid from'}><select value={account} onChange={e => setAccount(e.target.value)}><option value="1020">Bank</option><option value="1000">Cash</option></select></Field></div>
    </FormDialog>
  );
}

// ---------- Activity ----------
const ACTIONS: Record<string, string> = {
  'auth.login': 'Signed in', 'auth.refused': 'Sign-in refused, wrong password', 'order.old_price': 'Sent an order taken without internet at an older price', 'order.create': 'Placed an order', 'order.preparing': 'Started an order', 'order.ready': 'Marked an order ready', 'order.completed': 'Completed an order', 'order.cancelled': 'Cancelled an order', 'order.discount': 'Discounted an order',
  'payment.create': 'Took a payment', 'payment.verify': 'Confirmed a payment', 'payment.refund': 'Refunded a payment', 'payment.void': 'Dropped a card payment', 'order.offline': 'Sent an order taken without internet', 'shift.late_sale': 'Added a late cash sale to a closed drawer', 'shift.cash': 'Moved cash in or out of a drawer', 'shift.open': 'Opened a cash drawer', 'shift.close': 'Closed a cash drawer', 'ticket.preparing': 'Started a kitchen ticket', 'ticket.ready': 'Finished a kitchen ticket',
  'menu.item.create': 'Added a menu item', 'menu.item.update': 'Edited a menu item', 'menu.item.price': 'Changed a price', 'menu.option.save': 'Changed menu options', 'menu.option.remove': 'Removed menu options', 'ingredient.create': 'Added an ingredient', 'recipe.set': 'Changed a recipe',
  'stock.receipt': 'Received stock', 'stock.adjustment': 'Adjusted stock', 'stock.count': 'Counted stock', 'stock.transfer': 'Transferred stock', 'supplier.create': 'Added a supplier', 'po.create': 'Raised a purchase order', 'po.approve': 'Approved a purchase order', 'po.receive': 'Received a delivery', 'po.cancel': 'Cancelled a purchase order',
  'invoice.create': 'Entered a supplier invoice', 'invoice.pay': 'Paid a supplier invoice', 'invoice.pay_undo': 'Undid a supplier payment', 'invoice.credit': 'Recorded a supplier credit', 'invoice.money_back': 'Recorded money back from a supplier', 'invoice.cancel': 'Cancelled a supplier invoice', 'po.receive_undo': 'Cancelled a delivery', 'stock.receipt_undo': 'Took back a stock receipt',
  'shift.cash_undo': 'Undid cash put in or taken out', 'shift.recount': 'Corrected a drawer count', 'qr.rooms': 'Changed the codes in the rooms', 'room.request_done': 'Did what a guest asked for', 'folio.undo': 'Undid a line on a guest bill', 'folio.method': 'Corrected how a guest paid', 'booking.check_in_undo': 'Undid a check-in', 'journal.post': 'Posted a journal entry', 'journal.reverse': 'Reversed a journal entry', 'account.create': 'Added an account',
  'user.create': 'Added a person', 'user.deactivate': "Turned off someone's access", 'user.reactivate': "Turned on someone's access", 'user.password_reset': "Reset someone's password", 'user.password_change': 'Changed their password', 'role.create': 'Created a role',
  'company.create': 'Added a company', 'brand.create': 'Added a brand', 'outlet.create': 'Added an outlet', 'outlet.stay_charges': 'Changed service charge and tax on rooms', 'outlet.charges': 'Changed service charge or tax', 'order.no_service': 'Took the service charge off an order', 'royalty.compute': 'Worked out a royalty', 'tenant.create': 'Set up this account', 'tenant.status': 'Changed the account status', 'tenant.subscription': 'Changed the plan', 'royalty.paid': 'Recorded a royalty as paid', 'franchise.agreement.create': 'Created a franchise agreement', 'franchise.agreement.end': 'Ended a franchise agreement',
};
export function Activity() {
  const { data, error, reload } = useLoad(() => api<AuditRow[]>('GET', '/audit'), []);
  const [older, setOlder] = useState<AuditRow[]>([]);
  const [end, setEnd] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!data) return <Page title="Activity"><Loading error={error} retry={reload} /></Page>;
  const rows = [...data, ...older];
  async function more() {
    setBusy(true);
    try { const next = await api<AuditRow[]>('GET', `/audit?before=${rows.at(-1)!.id}`); setOlder(o => [...o, ...next]); setEnd(next.length < 50); } catch (e) { toast(errorText(e), true); } finally { setBusy(false); }
  }
  return (
    <Page title="Activity" sub="Everything your team has done. This record cannot be changed.">
      {rows.length === 0 ? <Empty icon={History} title="No activity yet" /> : <Table caption="Activity" rows={rows} rowKey={r => String(r.id)} cols={[
        { head: 'When', cell: r => dateTime(r.at) }, { head: 'Who', cell: r => r.email ?? 'DINEFLOW staff' }, { head: 'What', cell: r => ACTIONS[r.action] ?? words(r.action.replaceAll('.', ' ')) },
      ]} />}
      {data.length === 50 && !end && <p className="center"><button className="ghost" disabled={busy} onClick={more}>{busy ? 'Loading…' : 'Show older'}</button></p>}
      <p className="sr-only" aria-live="polite">{plural(rows.length, 'entry', 'entries')} shown</p>
    </Page>
  );
}
