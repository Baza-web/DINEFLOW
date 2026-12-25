import { useState, type ReactNode } from 'react';
import { Banknote, CheckCircle2, ChevronRight, Circle, ClipboardCheck, CreditCard, FileWarning, PackageOpen, ReceiptText, type LucideIcon } from 'lucide-react';
import { api, can, getSession, hasModule } from '../lib/api';
import { addDays, count, day, money, percent, plural, words } from '../lib/format';
import { useLoad, useOutlets } from '../lib/hooks';
import type { Dashboard as Data, MenuItem, Occupancy } from '../lib/types';
import { DailySales, RankedBars } from '../ui/charts';
import { Loading, Page, Segmented, Stat, Table, Tabs } from '../ui/ui';
import { TaxCollected } from './Charges';

const methodName = (m: string) => ({ cash: 'Cash', card: 'Card', online: 'Online' })[m] ?? words(m);

export function Dashboard({ parts }: { parts: string[] }) {
  const { outlets } = useOutlets();
  const taxed = outlets.some(o => o.taxes.length > 0 || o.serviceBp > 0);
  const tabs = taxed && <Tabs base="dashboard" current={parts[0] === 'tax' ? 'tax' : 'sales'} items={[['sales', 'Sales'], ['tax', 'Tax and service charge']]} />;
  return parts[0] === 'tax' && taxed ? <Page title="Dashboard" sub="What your sales hold for the tax office, and in service charge">{tabs}<TaxCollected /></Page> : <Sales taxed={taxed} tabs={tabs} />;
}

function Sales({ taxed, tabs }: { taxed: boolean; tabs: ReactNode }) {
  const { outletId, outlets } = useOutlets();
  const [days, setDays] = useState<'7' | '30' | '90'>('7');
  const [asTable, setAsTable] = useState(false);
  const { data: d, error, reload } = useLoad(() => api<Data>('GET', `/reports/dashboard?days=${days}${outletId ? `&outletId=${outletId}` : ''}`), [days, outletId], 60_000);

  const picker = <Segmented label="Period" value={days} onChange={setDays} options={[['7', '7 days'], ['30', '30 days'], ['90', '90 days']]} />;
  if (!d) return <Page title="Dashboard" actions={picker}><Loading error={error} retry={reload} /></Page>;

  const started = d.current.orders > 0 || d.previous.orders > 0;
  return (
    <Page title="Dashboard" sub={`${outlets.find(o => o.id === outletId)?.name ?? getSession()?.tenantName} · ${day(d.today, { weekday: 'long', day: 'numeric', month: 'long' })}`} actions={picker}>
      {tabs}
      {!started && <GetStarted />}
      <div className="stats lead-stat">
        <Stat label="Sales today" value={money(d.todaySalesMinor)} note={plural(d.todayOrders, 'order')} />
        <Stat label={`Sales, ${days} days`} value={money(d.current.salesMinor)} now={d.current.salesMinor} before={d.previous.salesMinor} />
        <Stat label={`Orders, ${days} days`} value={count(d.current.orders)} now={d.current.orders} before={d.previous.orders} />
        <Stat label="Average order" value={d.current.averageOrderMinor === null ? '–' : money(d.current.averageOrderMinor)} now={d.current.averageOrderMinor} before={d.previous.averageOrderMinor} />
      </div>
      {hasModule('hotel') && can('hotel.booking.view') && <RoomStats outletId={outletId} today={d.today} days={Number(days)} />}
      <div className="split">
        <section className="card">
          <header className="card-head">
            <div><h2>Daily sales</h2><p className="muted">Money received, less refunds{taxed && ', without tax and service charge'}</p></div>
            <button className="link" onClick={() => setAsTable(t => !t)}>{asTable ? 'Show chart' : 'Show table'}</button>
          </header>
          {asTable
            ? <div className="scroll"><Table caption="Daily sales" rows={[...d.daily].reverse()} rowKey={r => r.date} cols={[{ head: 'Day', cell: r => day(r.date) }, { head: 'Orders', num: true, cell: r => count(r.orders) }, { head: 'Sales', num: true, cell: r => money(r.salesMinor) }]} /></div>
            : <DailySales days={d.daily} />}
        </section>
        <Attention a={d.attention} />
      </div>
      <div className="split even">
        <section className="card">
          <h2>Best sellers</h2>
          {d.topItems.length ? <RankedBars rows={d.topItems.map(i => ({ key: i.itemId, name: i.name, valueMinor: i.valueMinor, note: `${count(i.qty)} sold` }))} /> : <p className="muted">Nothing sold in this period.</p>}
        </section>
        <section className="card">
          <h2>How customers paid</h2>
          {d.byMethod.length ? <RankedBars rows={d.byMethod.map(m => ({ key: m.name, name: methodName(m.name), valueMinor: m.salesMinor }))} /> : <p className="muted">No payments in this period.</p>}
          {!outletId && d.byOutlet.length > 1 && <><h2 className="gap">By outlet</h2><RankedBars rows={d.byOutlet.map(o => ({ key: o.name, name: o.name, valueMinor: o.salesMinor }))} /></>}
        </section>
      </div>
    </Page>
  );
}

// Room income is counted by the night, not when the guest pays, so it stands apart from the sales above.
function RoomStats({ outletId, today, days }: { outletId: string; today: string; days: number }) {
  const { data: r } = useLoad(() => api<Occupancy>('GET', `/hotel/report?from=${addDays(today, 1 - days)}&to=${today}${outletId ? `&outletId=${outletId}` : ''}`), [outletId, today, days], 60_000);
  if (!r?.rooms) return null;
  const tonight = r.daily.at(-1)!;
  return (
    <div className="stats">
      <Stat label="Rooms sold tonight" value={`${tonight.sold} of ${r.rooms}`} note={<a href="#/rooms">See rooms</a>} />
      <Stat label={`Room income, ${days} nights`} value={money(r.revenueMinor)} />
      <Stat label={`Occupancy, ${days} nights`} value={percent(Math.round((r.occupancyBp ?? 0) / 10) * 10)} />
      <Stat label="Average price a night" value={r.averageRateMinor === null ? '–' : money(r.averageRateMinor)} />
    </div>
  );
}

function Attention({ a }: { a: Data['attention'] }) {
  const rows: [number | null, string, string, LucideIcon, string][] = [
    [a.openOrders, plural(a.openOrders, 'open order'), 'orders/open', ReceiptText, 'pos.order.view'],
    [a.pendingPayments, `${plural(a.pendingPayments, 'payment')} to confirm`, 'orders/open', CreditCard, 'pos.order.view'],
    [a.lowStock, `${plural(a.lowStock ?? 0, 'ingredient')} running low`, 'inventory/stock?low=1', PackageOpen, 'inv.ingredient.view'],
    [a.ordersToApprove, `${plural(a.ordersToApprove ?? 0, 'purchase order')} to approve`, 'purchasing/orders', ClipboardCheck, 'proc.po.view'],
    [a.overdueInvoices, `${plural(a.overdueInvoices ?? 0, 'supplier invoice')} overdue`, 'purchasing/invoices', FileWarning, 'proc.po.view'],
    [a.openShifts, `${plural(a.openShifts ?? 0, 'cash drawer')} open`, 'cash', Banknote, 'pos.shift.view'],
  ];
  const due = rows.filter(r => r[0] && can(r[4]));
  return (
    <section className="card">
      <h2>Needs attention</h2>
      {due.length === 0 ? <p className="all-clear"><CheckCircle2 aria-hidden /> All clear</p> : (
        <ul className="todo">{due.map(([, text, href, Icon]) => <li key={text}><a href={`#/${href}`}><Icon aria-hidden /><span>{text}</span><ChevronRight aria-hidden /></a></li>)}</ul>
      )}
    </section>
  );
}

function GetStarted() {
  const { outlets } = useOutlets();
  const { data: menu } = useLoad(() => (can('menu.item.view') ? api<MenuItem[]>('GET', '/menu/items') : Promise.resolve([])), []);
  if (!menu) return null;
  const steps: [boolean, string, string][] = [[outlets.length > 0, 'Add your outlet', 'organisation'], [menu.length > 0, 'Add what you sell', 'menu'], [false, 'Take your first order', 'pos']];
  return (
    <section className="card start">
      <h2>Get started</h2>
      <ol>{steps.map(([done, text, href]) => <li key={href} className={done ? 'done' : ''}>{done ? <><CheckCircle2 aria-label="Done" />{text}</> : <><Circle aria-hidden /><a href={`#/${href}`}>{text}</a></>}</li>)}</ol>
    </section>
  );
}
