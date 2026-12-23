// Service charge and taxes: what an outlet adds to its bills, and what has come in.
import { useState } from 'react';
import { Plus, ReceiptText, Trash2 } from 'lucide-react';
import { api, post } from '../lib/api';
import { chargesOn, type Rates } from '../lib/charges';
import { day, minorPerUnit, money, percent } from '../lib/format';
import { useLoad } from '../lib/hooks';
import type { Outlet, TaxReport } from '../lib/types';
import { Totals } from '../ui/bill';
import { Period } from '../ui/period';
import { check, Empty, Field, FormDialog, Loading, Stat, Table, toast } from '../ui/ui';

const parsePercent = (text: string) => { const t = text.trim().replace(/%$/, '').trim(); return /^\d{1,3}(\.\d{1,2})?$/.test(t) && Number(t) <= 100 ? Math.round(Number(t) * 100) : undefined; };
export const chargesText = (o: Rates) => [o.serviceBp > 0 && `Service charge ${percent(o.serviceBp)}`, ...o.taxes.map(t => `${t.name} ${percent(t.bp)}${o.taxIncluded ? ' in the price' : ''}`)].filter(Boolean).join(', ');

// `rooms`: for room prices and extras instead of food and drink.
export function ChargesDialog({ outlet, rooms, onClose, onDone }: { outlet: Outlet; rooms?: boolean; onClose: () => void; onDone: () => Promise<void> }) {
  const now: Rates = rooms ? outlet.stayRates : outlet;
  const [service, setService] = useState(now.serviceBp ? String(now.serviceBp / 100) : '');
  const [taxes, setTaxes] = useState(now.taxes.map(t => ({ name: t.name, rate: String(t.bp / 100), onTop: t.onTop })));
  const [included, setIncluded] = useState(now.taxIncluded);
  const [number, setNumber] = useState(outlet.taxNumber ?? '');
  const set = (i: number, patch: object) => setTaxes(ts => ts.map((t, j) => (j === i ? { ...t, ...patch } : t)));
  const rates: Rates = { serviceBp: parsePercent(service) ?? 0, taxIncluded: included && taxes.length > 0, taxes: taxes.flatMap((t, i) => { const bp = parsePercent(t.rate); return bp && t.name.trim() ? [{ name: t.name.trim(), bp, onTop: i > 0 && t.onTop }] : []; }) };
  const price = 1000 * minorPerUnit();
  const copy = () => { setService(outlet.serviceBp ? String(outlet.serviceBp / 100) : ''); setTaxes(outlet.taxes.map(t => ({ name: t.name, rate: String(t.bp / 100), onTop: t.onTop }))); setIncluded(outlet.taxIncluded); };
  return (
    <FormDialog title={rooms ? 'Service charge and tax on rooms' : `Service charge and tax, ${outlet.name}`} submit="Save" onClose={onClose} onSubmit={async () => {
      check(!service.trim() || parsePercent(service) !== undefined, 'Enter the service charge as a percentage from 0 to 100, for example 10.');
      for (const t of taxes) { check(t.name.trim(), 'Give every tax a name, for example VAT.'); check(parsePercent(t.rate) || undefined, `Enter the rate of ${t.name.trim()}, for example 18.`); }
      check(new Set(rates.taxes.map(t => t.name.toLowerCase())).size === rates.taxes.length, 'Two taxes have the same name.');
      await post(`/outlets/${outlet.id}/${rooms ? 'stay-' : ''}charges`, { ...rates, taxNumber: number.trim() || undefined });
      await onDone(); toast(`Saved. New ${rooms ? 'bookings' : 'orders'} use this from now on`);
    }}>
      {rooms && chargesText(outlet) && !service && !taxes.length && <button type="button" className="ghost" onClick={copy}>Use the same as for food: {chargesText(outlet)}</button>}
      <Field label="Service charge %" hint={rooms ? 'On room prices and extras. Leave empty for none.' : 'Only on dine-in orders. Leave empty for none.'}><input data-autofocus inputMode="decimal" value={service} onChange={e => setService(e.target.value)} placeholder="e.g. 10" /></Field>
      {taxes.map((t, i) => (
        <fieldset key={i} className="box tax-row">
          <legend className="sr-only">Tax {i + 1}</legend>
          <div className="pair">
            <Field label="Tax"><input value={t.name} maxLength={20} onChange={e => set(i, { name: e.target.value })} placeholder="e.g. VAT" /></Field>
            <Field label="Rate %"><input inputMode="decimal" value={t.rate} onChange={e => set(i, { rate: e.target.value })} placeholder="e.g. 18" /></Field>
            <button type="button" className="icon" aria-label={`Remove ${t.name || 'this tax'}`} onClick={() => setTaxes(ts => ts.filter((_, j) => j !== i))}><Trash2 aria-hidden /></button>
          </div>
          {i > 0 && <label className="check"><input type="checkbox" checked={t.onTop} onChange={e => set(i, { onTop: e.target.checked })} /> <span>Also charged on the {i === 1 ? 'tax' : 'taxes'} above</span></label>}
        </fieldset>
      ))}
      {taxes.length < 4 && <button type="button" className="ghost" onClick={() => setTaxes(ts => [...ts, { name: '', rate: '', onTop: false }])}><Plus aria-hidden /> Add a tax</button>}
      {taxes.length > 0 && <>
        <label className="check"><input type="checkbox" checked={included} onChange={e => setIncluded(e.target.checked)} /> <span>My {rooms ? 'room and extra' : 'menu'} prices already include tax</span></label>
        <Field label="Tax registration number (optional)" hint={rooms ? 'Printed on guest bills and receipts.' : 'Printed on receipts.'}><input value={number} maxLength={40} onChange={e => setNumber(e.target.value)} /></Field>
      </>}
      {(rates.serviceBp > 0 || rates.taxes.length > 0) && <section className="box" aria-label="Example"><h3>{rooms ? 'A night at' : 'A dine-in bill for'} {money(price)}</h3><Totals bill={{ subtotalMinor: price, discountMinor: 0, discountReason: null, serviceBp: rates.serviceBp, taxIncluded: rates.taxIncluded, ...chargesOn(price, rates) }} /></section>}
      <p className="muted">Your accountant or tax office can tell you which rates apply to you. {rooms ? 'Bookings' : 'Orders'} already made do not change.</p>
    </FormDialog>
  );
}

export const TaxCollected = () => <Period>{(from, to) => <Collected key={from + to} from={from} to={to} />}</Period>;
function Collected({ from, to }: { from: string; to: string }) {
  const { data, error, reload } = useLoad(() => api<TaxReport>('GET', `/reports/tax?from=${from}&to=${to}`), [from, to]);
  if (!data) return <Loading error={error} retry={reload} />;
  const total = (f: (o: TaxReport['outlets'][number]) => number) => data.outlets.reduce((s, o) => s + f(o), 0);
  const names = [...new Set(data.outlets.flatMap(o => o.taxes.map(t => `${t.name} ${percent(t.bp)}`)))];
  if (!data.outlets.length) return <Empty icon={ReceiptText} title="No sales in this period">Choose another period.</Empty>;
  return <>
    <div className="stats"><Stat label="Tax" value={money(total(o => o.taxMinor))} /><Stat label="Service charge" value={money(total(o => o.serviceMinor))} /><Stat label="Sales without both" value={money(total(o => o.salesMinor))} /></div>
    <Table caption={`Tax and service charge, ${day(data.from)} to ${day(data.to)}`} rows={data.outlets} rowKey={o => o.outletId + o.rooms} cols={[
      { head: 'Outlet', cell: o => <>{o.name}{o.rooms && ', rooms'}{o.taxNumber && <small className="muted"> {o.taxNumber}</small>}</> },
      { head: 'Sales', num: true, cell: o => money(o.salesMinor) }, { head: 'Service charge', num: true, cell: o => money(o.serviceMinor) },
      ...names.map(n => ({ head: n, num: true, cell: (o: TaxReport['outlets'][number]) => money(o.taxes.find(t => `${t.name} ${percent(t.bp)}` === n)?.minor ?? 0) })),
      { head: 'Total', num: true, cell: o => money(o.totalMinor) },
    ]} />
    <p className="muted">Orders count on the day the money was received, less refunds.{data.outlets.some(o => o.rooms) && ' Room bills count on the day of the night or extra, whether or not they are paid yet.'}</p>
  </>;
}
