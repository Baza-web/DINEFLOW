import { useState } from 'react';
import { Plus, Store, Trash2 } from 'lucide-react';
import { api, post } from '../lib/api';
import { count, decimals, parseMoney, words } from '../lib/format';
import { useLoad } from '../lib/hooks';
import type { Tenant } from '../lib/types';
import { Badge, check, Empty, Field, FormDialog, Loading, Page, SearchBox, Segmented, Stat, Table, toast } from '../ui/ui';

const PLANS: [string, string][] = [['street', 'Street'], ['pro', 'Pro'], ['enterprise', 'Enterprise']];
const STATUSES = ['trial', 'active', 'payment_pending', 'past_due', 'grace', 'suspended', 'cancelled', 'expired'];
const WORKING = new Set(['trial', 'active', 'grace']);

export function Platform() {
  const { data, error, reload } = useLoad(() => api<Tenant[]>('GET', '/platform/tenants'), []);
  const [search, setSearch] = useState('');
  const [doing, setDoing] = useState<'new' | 'franchise' | Tenant | null>(null);
  const rows = (data ?? []).filter(t => `${t.name} ${t.country}`.toLowerCase().includes(search.trim().toLowerCase())).reverse();
  return (
    <Page title="Restaurants" sub="Every restaurant group on DINEFLOW" actions={<>
      {data && data.length > 1 && <button className="ghost" onClick={() => setDoing('franchise')}>New franchise agreement</button>}
      <button onClick={() => setDoing('new')}><Plus aria-hidden /> Add restaurant</button>
    </>}>
      {!data ? <Loading error={error} retry={reload} /> : data.length === 0 ? <Empty icon={Store} title="No restaurants yet">Add the first one and give its owner their sign-in details.</Empty> : <>
        <div className="stats"><Stat label="Restaurants" value={count(data.length)} />{PLANS.map(([c, l]) => <Stat key={c} label={l} value={count(data.filter(t => t.plan === c).length)} />)}<Stat label="Not working" value={count(data.filter(t => !WORKING.has(t.status)).length)} /></div>
        <div className="toolbar"><SearchBox label="Search by name or country" value={search} onChange={setSearch} /></div>
        <Table caption="Restaurants" rows={rows} rowKey={t => t.id} onOpen={setDoing} cols={[
          { head: 'Restaurant', cell: t => t.name }, { head: 'Plan', cell: t => PLANS.find(p => p[0] === t.plan)?.[1] ?? t.plan ?? '–' },
          { head: 'Status', cell: t => <Badge tone={t.status === 'active' ? 'ok' : WORKING.has(t.status) ? 'info' : 'bad'}>{words(t.status)}</Badge> },
          { head: 'Country', cell: t => t.country }, { head: 'Currency', cell: t => t.currency }, { head: 'Time zone', cell: t => t.timezone },
        ]} />
      </>}
      {doing === 'new' && <NewTenant onClose={() => setDoing(null)} onDone={reload} />}
      {doing === 'franchise' && <NewAgreement tenants={data!} onClose={() => setDoing(null)} />}
      {doing && typeof doing === 'object' && <EditTenant t={doing} onClose={() => setDoing(null)} onDone={reload} />}
    </Page>
  );
}

function NewTenant({ onClose, onDone }: { onClose: () => void; onDone: () => Promise<void> }) {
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
      <Field label="Plan"><select {...bind('planCode')}>{PLANS.map(([c, l]) => <option key={c} value={c}>{l}</option>)}</select></Field>
      <div className="pair"><Field label="Country"><input maxLength={2} placeholder="LK" {...bind('country')} /></Field><Field label="Currency"><input maxLength={3} placeholder="LKR" {...bind('currency')} /></Field></div>
      <Field label="Time zone" hint="Decides when a business day starts"><select {...bind('timezone')}>{[...new Set([f.timezone, ...Intl.supportedValuesOf('timeZone')])].map(z => <option key={z}>{z}</option>)}</select></Field>
      <Field label="Owner's email"><input type="email" autoComplete="off" {...bind('ownerEmail')} /></Field>
      <Field label="Owner's first password" hint="At least 8 characters. Ask them to change it after signing in."><input type="password" autoComplete="new-password" {...bind('ownerPassword')} /></Field>
    </FormDialog>
  );
}

function EditTenant({ t, onClose, onDone }: { t: Tenant; onClose: () => void; onDone: () => Promise<void> }) {
  const [plan, setPlan] = useState(t.plan ?? '');
  const [status, setStatus] = useState(t.status);
  const stops = WORKING.has(t.status) && !WORKING.has(status);
  return (
    <FormDialog title={t.name} submit="Save changes" danger={stops} disabled={plan === t.plan && status === t.status} onClose={onClose} onSubmit={async () => {
      if (plan !== t.plan) await post(`/platform/tenants/${t.id}/subscription`, { planCode: plan });
      if (status !== t.status) await post(`/platform/tenants/${t.id}/status`, { status });
      await onDone(); toast('Changes saved');
    }}>
      <Field label="Plan"><select value={plan} onChange={e => setPlan(e.target.value)}>{PLANS.map(([c, l]) => <option key={c} value={c}>{l}</option>)}</select></Field>
      <Field label="Status"><select value={status} onChange={e => setStatus(e.target.value)}>{STATUSES.map(s => <option key={s} value={s}>{words(s)}</option>)}</select></Field>
      {stops && <p>Everyone at {t.name} loses access straight away. Their data is kept.</p>}
      <p className="muted">Account ID {t.id}</p>
    </FormDialog>
  );
}

function NewAgreement({ tenants, onClose }: { tenants: Tenant[]; onClose: () => void }) {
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
      await post('/franchise/agreements', { franchisorTenantId: franchisor, franchiseeTenantId: franchisee, royaltyModel: model, ...terms, ...(minimum.trim() ? { minimumGuaranteedMinor: check(parseMoney(minimum, places), 'Enter the minimum as an amount.') } : {}) });
      toast('Agreement created');
    }}>
      {pick('Franchisor (receives the royalty)', franchisor, setFranchisor)}{pick('Franchisee (pays it)', franchisee, setFranchisee)}
      <Segmented label="Royalty type" value={model} options={[['flat', 'One rate'], ['tiered', 'Rate by sales band']]} onChange={setModel} />
      {model === 'flat' ? <Field label="Percent of sales"><input inputMode="decimal" value={rate} onChange={e => setRate(e.target.value)} /></Field> : <>
        {tiers.map((t, i) => <div className="pair" key={i}>
          {i < tiers.length - 1 ? <Field label="Sales up to"><input inputMode="decimal" value={t.to} onChange={e => setTiers(ts => ts.map((x, j) => (j === i ? { ...x, to: e.target.value } : x)))} /></Field> : <Field label="Sales up to"><input disabled value="Everything above" /></Field>}
          <Field label="Percent"><input inputMode="decimal" value={t.rate} onChange={e => setTiers(ts => ts.map((x, j) => (j === i ? { ...x, rate: e.target.value } : x)))} /></Field>
        </div>)}
        <div className="row-buttons"><button type="button" className="link" onClick={() => setTiers(ts => [{ to: '', rate: ts[0]!.rate }, ...ts])}><Plus aria-hidden /> Add band</button>{tiers.length > 2 && <button type="button" className="link" onClick={() => setTiers(ts => ts.slice(1))}><Trash2 aria-hidden /> Remove first band</button>}</div>
      </>}
      <Field label="Minimum each period (optional)" hint="Due even when the percentage comes to less"><input inputMode="decimal" value={minimum} onChange={e => setMinimum(e.target.value)} /></Field>
    </FormDialog>
  );
}
