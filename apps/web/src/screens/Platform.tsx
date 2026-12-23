import { useState, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, Handshake, Plus, RefreshCw, Store, Trash2 } from 'lucide-react';
import { api, post } from '../lib/api';
import { ago, count, dateTime, day, decimals, parseMoney, plural, today, words } from '../lib/format';
import { useLoad, useRoute } from '../lib/hooks';
import type { AnyAgreement, Monitor, Plan, Tenant } from '../lib/types';
import { Badge, check, Empty, Field, FormDialog, Loading, Notice, Page, SearchBox, Segmented, Stat, Table, Tabs, toast, useAct } from '../ui/ui';

const STATUSES = ['trial', 'active', 'payment_pending', 'past_due', 'grace', 'suspended', 'cancelled', 'expired'];
const WORKING = new Set(['trial', 'active', 'grace']);

const price = (p: Plan) => (p.priceUsdCents === null ? 'Not for sale' : `$${count(p.priceUsdCents / 100)} a month`);

export function Platform() {
  const at = useRoute().parts[1], tab = at === 'health' || at === 'franchise' ? at : 'restaurants';
  const { data, error, reload } = useLoad(async () => { const [tenants, plans] = await Promise.all([api<Tenant[]>('GET', '/platform/tenants'), api<Plan[]>('GET', '/platform/plans')]); return { tenants, plans }; }, []);
  const [search, setSearch] = useState('');
  const [doing, setDoing] = useState<'new' | Tenant | null>(null);
  const tabs = <Tabs base="platform" current={tab} items={[['restaurants', 'Restaurants'], ['franchise', 'Franchise agreements'], ['health', 'Health']]} />;
  if (tab === 'franchise') return <Agreements tabs={tabs} tenants={data?.tenants ?? []} />;
  if (tab === 'health') return <Health tabs={tabs} />;
  if (!data) return <Page title="Restaurants">{tabs}<Loading error={error} retry={reload} /></Page>;
  const { tenants, plans } = data;
  const rows = tenants.filter(t => `${t.name} ${t.country}`.toLowerCase().includes(search.trim().toLowerCase())).reverse();
  return (
    <Page title="Restaurants" sub="Every restaurant and hotel on DINEFLOW" actions={<button onClick={() => setDoing('new')}><Plus aria-hidden /> Add restaurant</button>}>
      {tabs}
      {tenants.length === 0 ? <Empty icon={Store} title="No restaurants yet">Add the first one and give its owner their sign-in details.</Empty> : <>
        <div className="stats">{plans.map(p => <Stat key={p.code} label={p.name} value={count(tenants.filter(t => t.plan === p.code).length)} note={price(p)} />)}<Stat label="Not working" value={count(tenants.filter(t => !WORKING.has(t.status)).length)} /></div>
        <div className="toolbar"><SearchBox label="Search by name or country" value={search} onChange={setSearch} /></div>
        <Table caption="Restaurants" rows={rows} rowKey={t => t.id} onOpen={setDoing} cols={[
          { head: 'Restaurant', cell: t => t.name }, { head: 'Plan', cell: t => plans.find(p => p.code === t.plan)?.name ?? t.plan ?? '–' },
          { head: 'Status', cell: t => <Badge tone={t.status === 'active' ? 'ok' : WORKING.has(t.status) ? 'info' : 'bad'}>{words(t.status)}</Badge> },
          { head: 'Country', cell: t => t.country }, { head: 'Currency', cell: t => t.currency }, { head: 'Time zone', cell: t => t.timezone },
        ]} />
      </>}
      {doing === 'new' && <NewTenant plans={plans} onClose={() => setDoing(null)} onDone={reload} />}
      {doing && typeof doing === 'object' && <EditTenant t={doing} plans={plans} onClose={() => setDoing(null)} onDone={reload} />}
    </Page>
  );
}

function Agreements({ tabs, tenants }: { tabs: ReactNode; tenants: Tenant[] }) {
  const { data, error, reload } = useLoad(() => api<AnyAgreement[]>('GET', '/franchise/all-agreements'), []);
  const [doing, setDoing] = useState<'new' | AnyAgreement | null>(null);
  return (
    <Page title="Franchise agreements" sub="Who pays a royalty to whom. Both sides see it, and the franchisor works the royalty out each month." actions={tenants.length > 1 && <button onClick={() => setDoing('new')}><Plus aria-hidden /> New agreement</button>}>
      {tabs}
      {!data ? <Loading error={error} retry={reload} /> : data.length === 0 ? <Empty icon={Handshake} title="No agreements yet">Add one once both businesses are on DINEFLOW.</Empty> : <Table caption="Franchise agreements" rows={data} rowKey={a => a.id} cols={[
        { head: 'Franchisor', cell: a => a.franchisor }, { head: 'Franchisee', cell: a => a.franchisee }, { head: 'From', cell: a => day(a.startsOn) }, { head: 'Last day', cell: a => (a.endsOn ? day(a.endsOn) : '–') },
        { head: '', cell: a => a.status === 'active' && <button className="ghost small" onClick={() => setDoing(a)}>End agreement</button> },
      ]} />}
      {doing === 'new' && <NewAgreement tenants={tenants} onClose={() => setDoing(null)} onDone={reload} />}
      {doing && doing !== 'new' && <EndAgreement a={doing} onClose={() => setDoing(null)} onDone={reload} />}
    </Page>
  );
}
function EndAgreement({ a, onClose, onDone }: { a: AnyAgreement; onClose: () => void; onDone: () => Promise<void> }) {
  const [endsOn, setEndsOn] = useState(today());
  return (
    <FormDialog danger title="End this agreement?" submit="End agreement" dismiss="Keep it" onClose={onClose} onSubmit={async () => { await post(`/franchise/agreements/${a.id}/end`, { endsOn: check(endsOn, 'Choose the last day.') }); await onDone(); toast('Agreement ended'); }}>
      <p>{a.franchisee} owes {a.franchisor} no royalty on sales after the last day. Months up to then can still be worked out. This cannot be undone.</p>
      <Field label="Last day"><input data-autofocus type="date" value={endsOn} min={a.startsOn} onChange={e => setEndsOn(e.target.value)} /></Field>
    </FormDialog>
  );
}

// What the hourly monitor found. It reports and never changes anything.
function Health({ tabs }: { tabs: ReactNode }) {
  const { data, error, reload } = useLoad(() => api<Monitor>('GET', '/platform/monitor'), [], 60_000);
  const { busy, act } = useAct();
  const last = data?.runs[0];
  const about = (code: string) => data?.checks.find(c => c.code === code)?.about ?? words(code);
  return (
    <Page title="Health" sub="Every hour, sales, stock, bookings and guest bills are compared with the books of every restaurant" actions={<button className="ghost" disabled={busy} onClick={() => act(async () => { await api('POST', '/platform/monitor'); await reload(); }, 'Checked')}><RefreshCw aria-hidden /> {busy ? 'Checking…' : 'Check now'}</button>}>
      {tabs}
      {!data ? <Loading error={error} retry={reload} /> : !last ? <Empty icon={RefreshCw} title="Not checked yet">The first check runs when the server starts.</Empty> : <>
        {Date.now() - last.at > 2 * 3_600_000 && <Notice>The last check was {ago(last.at)}. It should run every hour, so the server's background work may have stopped.</Notice>}
        <div className="stats"><Stat label="Problems now" value={count(last.problems.length)} /><Stat label="Restaurants checked" value={count(last.tenants)} note={plural(last.checks, 'check')} /><Stat label="Last check" value={ago(last.at)} note={`Took ${last.tookMs < 1000 ? 'under a second' : plural(Math.round(last.tookMs / 1000), 'second')}`} /></div>
        {last.problems.length > 0 && <section className="group"><h2>To look into</h2><Table caption="Problems" rows={last.problems} rowKey={p => p.check + p.tenantId} cols={[{ head: 'Restaurant', cell: p => p.tenant }, { head: 'This should hold, but does not', cell: p => about(p.check) }, { head: 'Example', cell: p => p.example }, { head: 'Found', num: true, cell: p => count(p.count) }]} /></section>}
        <section className="group"><h2>What is checked</h2><ul className="checked card">{data.checks.map(c => { const bad = last.problems.some(p => p.check === c.code); return <li key={c.code} className={bad ? 'bad' : undefined}>{bad ? <AlertTriangle aria-label="Problem" /> : <CheckCircle2 aria-label="Fine" />}{c.about}</li>; })}</ul></section>
        <section className="group"><h2>Earlier checks</h2><Table caption="Earlier checks" rows={data.runs.slice(1, 13)} rowKey={r => String(r.at)} cols={[{ head: 'When', cell: r => dateTime(r.at) }, { head: 'Result', cell: r => (r.problems.length ? <Badge tone="bad">{plural(r.problems.length, 'problem')}</Badge> : <Badge tone="ok">All fine</Badge>) }, { head: 'Restaurants', num: true, cell: r => count(r.tenants) }]} /></section>
      </>}
    </Page>
  );
}

function NewTenant({ plans, onClose, onDone }: { plans: Plan[]; onClose: () => void; onDone: () => Promise<void> }) {
  const [f, setF] = useState({ name: '', country: '', currency: '', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, planCode: 'street', ownerEmail: '', ownerPassword: '' });
  const bind = (k: keyof typeof f) => ({ value: f[k], onChange: (e: { target: { value: string } }) => setF(s => ({ ...s, [k]: e.target.value })) });
  return (
    <FormDialog title="Add a restaurant" submit="Add restaurant" onClose={onClose} onSubmit={async () => {
      const country = f.country.trim().toUpperCase(), currency = f.currency.trim().toUpperCase();
      check(f.name.trim(), 'Enter the restaurant group name.'); check(/^[A-Z]{2}$/.test(country), 'Enter the country as two letters, for example LK.');
      check(Intl.supportedValuesOf('currency').includes(currency), 'Enter the currency as three letters, for example LKR.');
      check(/^\S+@\S+\.\S+$/.test(f.ownerEmail.trim()), "Enter the owner's email address."); check(f.ownerPassword.length >= 8, 'Use a password of at least 8 characters.');
      await post('/platform/tenants', { ...f, name: f.name.trim(), ownerEmail: f.ownerEmail.trim(), country, currency }); await onDone(); toast(`${f.name.trim()} is ready to use`);
    }}>
      <Field label="Restaurant group name" hint="The owner types this name to sign in"><input data-autofocus {...bind('name')} /></Field>
      <Field label="Plan"><select {...bind('planCode')}>{plans.map(p => <option key={p.code} value={p.code}>{p.name}, {price(p)}</option>)}</select></Field>
      <div className="pair"><Field label="Country"><input maxLength={2} placeholder="LK" {...bind('country')} /></Field><Field label="Currency"><input maxLength={3} placeholder="LKR" {...bind('currency')} /></Field></div>
      <Field label="Time zone" hint="Decides when a business day starts"><select {...bind('timezone')}>{[...new Set([f.timezone, ...Intl.supportedValuesOf('timeZone')])].map(z => <option key={z}>{z}</option>)}</select></Field>
      <Field label="Owner's email"><input type="email" autoComplete="off" {...bind('ownerEmail')} /></Field>
      <Field label="Owner's first password" hint="At least 8 characters. Ask them to change it after signing in."><input type="password" autoComplete="new-password" {...bind('ownerPassword')} /></Field>
    </FormDialog>
  );
}

function EditTenant({ t, plans, onClose, onDone }: { t: Tenant; plans: Plan[]; onClose: () => void; onDone: () => Promise<void> }) {
  const [plan, setPlan] = useState(t.plan ?? '');
  const [status, setStatus] = useState(t.status);
  const [owner, setOwner] = useState<string | null>(null);
  const stops = WORKING.has(t.status) && !WORKING.has(status);
  return <>
    <FormDialog title={t.name} submit="Save changes" danger={stops} disabled={plan === t.plan && status === t.status} onClose={onClose} onSubmit={async () => {
      if (plan !== t.plan) await post(`/platform/tenants/${t.id}/subscription`, { planCode: plan });
      if (status !== t.status) await post(`/platform/tenants/${t.id}/status`, { status });
      await onDone(); toast('Changes saved');
    }}>
      <Field label="Plan"><select value={plan} onChange={e => setPlan(e.target.value)}>{plans.map(p => <option key={p.code} value={p.code}>{p.name}, {price(p)}</option>)}</select></Field>
      <Field label="Status"><select value={status} onChange={e => setStatus(e.target.value)}>{STATUSES.map(s => <option key={s} value={s}>{words(s)}</option>)}</select></Field>
      {stops && <p>Everyone at {t.name} loses access straight away. Their data is kept.</p>}
      {t.owners.map(email => <p key={email}>Owner: {email} <button type="button" className="link" onClick={() => setOwner(email)}>Give a new password</button></p>)}
      <p className="muted">Account ID {t.id}</p>
    </FormDialog>
    {owner && <OwnerPassword t={t} email={owner} onClose={() => setOwner(null)} />}
  </>;
}

function OwnerPassword({ t, email, onClose }: { t: Tenant; email: string; onClose: () => void }) {
  const [password, setPassword] = useState('');
  return (
    <FormDialog title="New password for the owner" submit="Set password" onClose={onClose} onSubmit={async () => { await post(`/platform/tenants/${t.id}/owner-password`, { email, password }); toast('Password set'); }}>
      <p>First make sure that you are really talking to the owner of {t.name}. {email} is signed out everywhere and signs in with this password.</p>
      <Field label="New password" hint="At least 8 characters. Ask them to change it after signing in."><input data-autofocus type="password" autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)} /></Field>
    </FormDialog>
  );
}

function NewAgreement({ tenants, onClose, onDone }: { tenants: Tenant[]; onClose: () => void; onDone: () => Promise<void> }) {
  const [startsOn, setStartsOn] = useState(today());
  const [franchisor, setFranchisor] = useState('');
  const [franchisee, setFranchisee] = useState('');
  const [model, setModel] = useState<'flat' | 'tiered'>('flat');
  const [rate, setRate] = useState('5');
  const [tiers, setTiers] = useState([{ to: '', rate: '6' }, { to: '', rate: '4' }]);
  const [minimum, setMinimum] = useState('');
  const bp = (v: string) => check(/^\d{1,3}(\.\d{1,2})?$/.test(v.trim()) && Number(v) <= 100 && Math.round(Number(v) * 100), 'Enter each rate as a percentage, for example 5 or 4.5.');
  const places = decimals(tenants.find(t => t.id === franchisor)?.currency);
  const pick = (label: string, v: string, set: (v: string) => void) => <Field label={label}><select value={v} onChange={e => set(e.target.value)}><option value="">Choose…</option>{tenants.map(t => <option key={t.id} value={t.id}>{t.name} ({t.currency})</option>)}</select></Field>;
  return (
    <FormDialog title="New franchise agreement" submit="Create agreement" onClose={onClose} onSubmit={async () => {
      check(franchisor && franchisee, 'Choose both sides.'); check(franchisor !== franchisee, 'Choose two different restaurants.');
      let from = 0;
      const terms = model === 'flat' ? { flatRateBp: bp(rate) } : { tiers: tiers.map((t, i) => {
        const last = i === tiers.length - 1;
        const to = last ? undefined : check(parseMoney(t.to, places), 'Enter where each band ends.');
        check(last || to! > from, 'Each band must end higher than the one before.');
        const tier = { salesFromMinor: from, ...(to === undefined ? {} : { salesToMinor: to }), rateBp: bp(t.rate) };
        from = to ?? from;
        return tier;
      }) };
      await post('/franchise/agreements', { franchisorTenantId: franchisor, franchiseeTenantId: franchisee, royaltyModel: model, startsOn: check(startsOn, 'Choose the first day.'), ...terms, ...(minimum.trim() ? { minimumGuaranteedMinor: check(parseMoney(minimum, places), 'Enter the minimum as an amount.') } : {}) });
      await onDone(); toast('Agreement created');
    }}>
      {pick('Franchisor (receives the royalty)', franchisor, setFranchisor)}{pick('Franchisee (pays it)', franchisee, setFranchisee)}
      <Field label="First day" hint="Sales count from this day"><input type="date" value={startsOn} onChange={e => setStartsOn(e.target.value)} /></Field>
      <Segmented label="Royalty type" value={model} options={[['flat', 'One rate'], ['tiered', 'Rate by sales band']]} onChange={setModel} />
      {model === 'flat' ? <Field label="Percent of sales"><input inputMode="decimal" value={rate} onChange={e => setRate(e.target.value)} /></Field> : <>
        {tiers.map((t, i) => <div className="pair" key={i}>
          {i < tiers.length - 1 ? <Field label="Sales in a month up to"><input inputMode="decimal" value={t.to} onChange={e => setTiers(ts => ts.map((x, j) => (j === i ? { ...x, to: e.target.value } : x)))} /></Field> : <Field label="Sales in a month up to"><input disabled value="Everything above" /></Field>}
          <Field label="Percent"><input inputMode="decimal" value={t.rate} onChange={e => setTiers(ts => ts.map((x, j) => (j === i ? { ...x, rate: e.target.value } : x)))} /></Field>
        </div>)}
        <div className="row-buttons"><button type="button" className="link" onClick={() => setTiers(ts => [{ to: '', rate: ts[0]!.rate }, ...ts])}><Plus aria-hidden /> Add band</button>{tiers.length > 2 && <button type="button" className="link" onClick={() => setTiers(ts => ts.slice(1))}><Trash2 aria-hidden /> Remove first band</button>}</div>
      </>}
      <Field label="Minimum each month (optional)" hint="Due even when the percentage comes to less"><input inputMode="decimal" value={minimum} onChange={e => setMinimum(e.target.value)} /></Field>
    </FormDialog>
  );
}
