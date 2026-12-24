import { useEffect, useState } from 'react';
import { Armchair, ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { api, can, post } from '../lib/api';
import { addDays, day, minuteOfDay, money, parseWhole, plural, today, words } from '../lib/format';
import { chooseOutlet, go, goBackTo, useLoad, useNow, useOnceKey, useOutlets, useRoute } from '../lib/hooks';
import type { DiningTable, Reservation } from '../lib/types';
import { GuestFields, guestBody, NEW_GUEST } from '../ui/guest';
import { CodeDialog, guestLink } from '../ui/qr';
import { Badge, check, Dialog, Empty, Field, FormDialog, Loading, Notice, Page, Table, Tabs, toast, useAct } from '../ui/ui';
import { useStartOrder } from './Pos';

const STATUS: Record<Reservation['status'], [string, 'warn' | 'info' | 'ok' | 'neutral' | 'bad']> = { booked: ['Booked', 'info'], seated: ['Seated', 'ok'], done: ['Finished', 'neutral'], cancelled: ['Cancelled', 'bad'], no_show: ['Did not come', 'bad'] };
const people = (n: number) => plural(n, 'person', 'people');
const mayOrder = () => can('pos.order.create') && can('menu.item.view');
const forParty = (r: Reservation) => ({ outletId: r.outletId, table: r.table, seated: { reservationId: r.id, outletId: r.outletId, table: r.table, name: r.guest.name } });
const openOf = (r: Reservation) => r.orders.filter(o => o.status !== 'completed' && o.status !== 'cancelled').length;
// 19:00, or the next quarter hour once that has passed today.
function startTime(date: string) {
  if (date > today()) return '19:00';
  const next = Math.min(Math.ceil((minuteOfDay() + 1) / 15) * 15, 1439);
  return next <= 1140 ? '19:00' : `${Math.floor(next / 60)}:${String(next % 60).padStart(2, '0')}`;
}
interface Start { tableId?: string; date: string }

export function Tables({ parts }: { parts: string[] }) {
  const manage = can('dining.reservation.manage'), setUp = can('dining.table.manage');
  const tabs: [string, string][] = [['floor', 'Now'], ['bookings', 'Reservations'], ...(setUp ? [['setup', 'Set up tables']] as [string, string][] : [])];
  const tab = tabs.find(t => t[0] === parts[0])?.[0] ?? 'floor';
  const { outlets: all, outletId: chosen } = useOutlets();
  // Whoever cannot add tables is only offered places that have some.
  const { data: withTables } = useLoad(() => (setUp ? Promise.resolve([]) : api<string[]>('GET', '/dining/outlets')), []);
  const outlets = setUp || !withTables?.length ? all : all.filter(o => withTables.includes(o.id));
  const outletId = outlets.some(o => o.id === chosen) ? chosen : '';
  const outlet = outletId || (outlets.length === 1 ? outlets[0]!.id : '');
  useNow(60_000); // notices midnight
  const now = today();
  const [date, setDate] = useState('');
  // A scanned reservation says which day it is on.
  const wanted = useRoute().query.get('day') ?? '';
  const shown = tab === 'bookings' ? wanted || date || now : now;
  const asked = `${outlet}|${shown}`;
  const [got, setGot] = useState('');
  const { data: tables, error, reload } = useLoad(() => (outlet ? api<DiningTable[]>('GET', `/dining/tables?outletId=${outlet}`) : Promise.resolve([])), [outlet], 15_000);
  const list = useLoad(async () => { const r = outlet ? await api<Reservation[]>('GET', `/dining/reservations?outletId=${outlet}&date=${shown}`) : []; setGot(asked); return r; }, [outlet, shown], 15_000);
  const [booking, setBooking] = useState<Start | null>(null);
  const [editing, setEditing] = useState<DiningTable | 'new' | null>(null);

  // Moved to another day, or an old link: nothing to show, and it must not open by itself later.
  const lost = !!parts[1] && got === asked && !!list.data && !list.data.some(r => r.id === parts[1]);
  useEffect(() => { if (lost) goBackTo(`tables/${tab}`); }, [lost]);

  if (!outlet) return <Page title="Which outlet?" sub="Tables belong to one outlet."><div className="tiles">{outlets.map(o => <button key={o.id} className="tile" onClick={() => chooseOutlet(o.id)}><span>{o.name}</span></button>)}</div></Page>;
  const refresh = async () => { await Promise.all([reload(), list.reload()]); };
  const open = (id: string) => go(`tables/${tab}/${id}`);
  const active = (tables ?? []).filter(t => t.active);
  const picked = list.data?.find(r => r.id === parts[1]);
  return (
    <Page title="Tables" sub={outlets.find(o => o.id === outlet)?.name} actions={tab === 'setup' ? <button onClick={() => setEditing('new')}><Plus aria-hidden /> Add a table</button> : manage && active.length > 0 && <button onClick={() => setBooking({ date: shown })}><Plus aria-hidden /> New reservation</button>}>
      <Tabs base="tables" current={tab} items={tabs} />
      {(error || list.error) && tables && list.data && <Notice>{error ?? list.error}</Notice>}
      {!tables || !list.data ? <Loading error={error ?? list.error} retry={refresh} />
        : tables.length === 0 ? <Empty icon={Armchair} title="No tables yet" action={setUp && tab !== 'setup' ? <button onClick={() => setEditing('new')}><Plus aria-hidden /> Add a table</button> : undefined}>{setUp ? 'Add each table with its name and how many it seats. Reservations then pick the best fit.' : 'Ask a manager to add them.'}</Empty>
          : tab === 'floor' ? <Floor tables={active} list={list.data} outlet={outlet} open={open} onBook={manage ? id => setBooking({ tableId: id, date: now }) : undefined} onChange={refresh} />
            : tab === 'bookings' ? <Day date={shown} setDate={d => { setDate(d); if (wanted) goBackTo('tables/bookings'); }} list={list.data} open={open} />
              : <Table caption="Tables" rows={tables} rowKey={t => t.id} onOpen={setEditing} cols={[{ head: 'Table', cell: t => t.label }, { head: 'Area', cell: t => t.area }, { head: 'Seats', num: true, cell: t => t.seats }, { head: 'In use', cell: t => (t.active ? <Badge tone="ok">Yes</Badge> : <Badge>Put away</Badge>) }]} />}
      {picked && got === asked && <ReservationPanel key={picked.id} r={picked} tables={active} onClose={() => { if (wanted) setDate(wanted); goBackTo(`tables/${tab}`); }} onChange={refresh} />}
      {booking && <NewReservation outlet={outlet} tables={active} start={booking} onClose={() => setBooking(null)} onDone={refresh} />}
      {editing && <EditTable outlet={outlet} t={editing === 'new' ? undefined : editing} areas={[...new Set((tables ?? []).map(t => t.area))]} onClose={() => setEditing(null)} onDone={refresh} />}
    </Page>
  );
}

// ---------- The floor now ----------
function Floor({ tables, list, outlet, open, onBook, onChange }: { tables: DiningTable[]; list: Reservation[]; outlet: string; open: (id: string) => void; onBook?: (tableId: string) => void; onChange: () => Promise<void> }) {
  const { busy, act } = useAct();
  const { start, ask } = useStartOrder();
  const free = tables.filter(t => !t.seatedId && !t.openOrders).length;
  const waiting = list.filter(r => r.status === 'booked');
  return <>
    {ask}
    <p className="muted lead">{free} of {plural(tables.length, 'table')} free. {waiting.length ? `${plural(waiting.length, 'reservation')} still to come today, ${people(waiting.reduce((s, r) => s + r.party, 0))}.` : 'No more reservations today.'}</p>
    {[...new Set(tables.map(t => t.area))].map(area => (
      <section className="group" key={area}><h2>{area}</h2><div className="rooms">
        {tables.filter(t => t.area === area).map(t => {
          const party = list.find(r => r.id === t.seatedId), next = waiting.find(r => r.tableId === t.id);
          const used = !!party || t.openOrders > 0;
          const others = party ? t.openOrders - openOf(party) : t.openOrders;
          return (
            <article key={t.id} className={`room ${used ? 'used' : ''}`}>
              <header><h3>{t.label}</h3><Badge tone={used ? 'info' : 'ok'}>{used ? 'In use' : 'Free'}</Badge></header>
              <p>{party ? <button className="link" onClick={() => open(party.id)}>{party.guest.name}, {people(party.party)}</button> : t.openOrders ? `Walk-in guests, ${plural(t.openOrders, 'open order')}` : `Seats ${t.seats}`}</p>
              {party && others > 0 && <p>{plural(others, 'open order')} from other guests</p>}
              <p className="muted">{next ? <button className="link" onClick={() => open(next.id)}>{next.time} {next.guest.name}, {people(next.party)}</button> : 'Nothing else today'}</p>
              <div className="row-buttons">
                {party && mayOrder() && <button className="small" onClick={() => start(forParty(party))}>Take order</button>}
                {!used && next && onBook && <button className="small" disabled={busy} onClick={() => act(async () => { try { await post(`/dining/reservations/${next.id}/seat`); } finally { await onChange(); } }, `${next.guest.name} is at table ${t.label}`)}>Seat {next.guest.name.split(' ')[0]}</button>}
                {!party && mayOrder() && <button className="ghost small" onClick={() => start({ outletId: outlet, table: t.label })}>{t.openOrders ? 'Add an order' : 'Walk-in order'}</button>}
                {!used && !next && onBook && <button className="ghost small" onClick={() => onBook(t.id)}>Reserve</button>}
              </div>
              {!party && used && next && <small className="muted">{next.guest.name} can be seated once the open order is finished.</small>}
            </article>
          );
        })}
      </div></section>
    ))}
  </>;
}

// ---------- One day's reservations ----------
function Day({ date, setDate, list, open }: { date: string; setDate: (d: string) => void; list: Reservation[]; open: (id: string) => void }) {
  const expected = list.filter(r => r.status !== 'cancelled' && r.status !== 'no_show');
  return <>
    <div className="toolbar">
      <button className="ghost" aria-label="Day before" onClick={() => setDate(addDays(date, -1))}><ChevronLeft aria-hidden /></button>
      <input type="date" aria-label="Day" value={date} onChange={e => e.target.value && setDate(e.target.value)} />
      <button className="ghost" aria-label="Day after" onClick={() => setDate(addDays(date, 1))}><ChevronRight aria-hidden /></button>
      {date !== today() && <button className="ghost" onClick={() => setDate('')}>Today</button>}
      <span className="muted">{day(date, { weekday: 'long', day: 'numeric', month: 'long' })}: {plural(expected.length, 'reservation')}, {people(expected.reduce((s, r) => s + r.party, 0))}</span>
    </div>
    {list.length === 0 ? <Empty icon={Armchair} title="No reservations for this day" /> : (
      <Table caption={`Reservations for ${day(date)}`} rows={list} rowKey={r => r.id} onOpen={r => open(r.id)} cols={[
        { head: 'Time', cell: r => r.time }, { head: 'Guest', cell: r => r.guest.name }, { head: 'People', num: true, cell: r => r.party }, { head: 'Table', cell: r => r.table }, { head: 'Phone', cell: r => r.guest.phone ?? '–' },
        { head: 'Note', cell: r => (r.note ? <span className="clip" title={r.note}>{r.note}</span> : '–') }, { head: 'Status', cell: r => <Badge tone={STATUS[r.status][1]}>{STATUS[r.status][0]}</Badge> },
      ]} />
    )}
  </>;
}

const LENGTHS: [number, string][] = [[60, '1 hour'], [90, '1½ hours'], [120, '2 hours'], [150, '2½ hours'], [180, '3 hours'], [240, '4 hours']];
const dayName = (d: string) => day(d, { weekday: 'long', day: 'numeric', month: 'long' });
interface FreeTable { id: string; label: string; area: string; seats: number }

function NewReservation({ outlet, tables, start, onClose, onDone }: { outlet: string; tables: DiningTable[]; start: Start; onClose: () => void; onDone: () => Promise<void> }) {
  const [date, setDate] = useState(start.date < today() ? today() : start.date);
  const [time, setTime] = useState(startTime(start.date));
  const [party, setParty] = useState('2');
  const [minutes, setMinutes] = useState(120);
  const [tableId, setTable] = useState(start.tableId ?? '');
  const [guest, setGuest] = useState(NEW_GUEST);
  const [note, setNote] = useState('');
  const n = parseWhole(party) ?? 0;
  const ready = !!date && !!time && n > 0;
  const { data: free, error } = useLoad(() => (ready ? api<FreeTable[]>('GET', `/dining/free?outletId=${outlet}&date=${date}&time=${time}&party=${n}&minutes=${minutes}`) : Promise.resolve([])), [date, time, n, minutes]);
  const body = { outletId: outlet, date, time, party: n, minutes, tableId: tableId || undefined, note: note.trim() || undefined };
  const once = useOnceKey(JSON.stringify([body, guest]));
  const best = free?.[0];
  return (
    <FormDialog title="New reservation" submit="Reserve" onClose={onClose} onSubmit={async () => {
      check(date && time, 'Choose a day and time.'); check(n > 0, 'Enter how many people are coming.');
      const r = await post<Reservation>('/dining/reservations', { ...body, guest: guestBody(guest), idempotencyKey: once.key() });
      once.done(); await onDone(); toast(`Table ${r.table} is reserved for ${r.guest.name}, ${dayName(r.date)} at ${r.time}`);
    }}>
      <div className="pair"><Field label="Day"><input type="date" value={date} min={today()} onChange={e => setDate(e.target.value)} /></Field><Field label="Time"><input type="time" value={time} step={300} onChange={e => setTime(e.target.value)} /></Field></div>
      <div className="pair"><Field label="People"><input data-autofocus inputMode="numeric" value={party} onChange={e => setParty(e.target.value)} /></Field><Field label="Keep the table for"><select value={minutes} onChange={e => setMinutes(Number(e.target.value))}>{LENGTHS.map(([m, l]) => <option key={m} value={m}>{l}</option>)}</select></Field></div>
      {error && <Notice>{error}</Notice>}
      <Field label="Table" hint={ready && free && !tableId && !best ? 'No free table seats that many then. Try another time, or choose one yourself and add chairs.' : undefined}>
        <select value={tableId} onChange={e => setTable(e.target.value)}><option value="">{best ? `Best fit: ${best.label}, seats ${best.seats}` : 'Best fit'}</option>{tables.map(t => <option key={t.id} value={t.id}>{t.label}, {t.area}, seats {t.seats}</option>)}</select>
      </Field>
      <GuestFields value={guest} onChange={setGuest} />
      <Field label="Note (optional)"><input value={note} maxLength={300} onChange={e => setNote(e.target.value)} placeholder="e.g. birthday, high chair, nut allergy" /></Field>
    </FormDialog>
  );
}

// ---------- One reservation ----------
function ReservationPanel({ r, tables, onClose, onChange }: { r: Reservation; tables: DiningTable[]; onClose: () => void; onChange: () => Promise<void> }) {
  const { busy, act } = useAct();
  const { start, ask } = useStartOrder();
  const at = tables.find(t => t.id === r.tableId);
  const blocked = r.status !== 'booked' || !at ? '' : at.seatedId ? 'Another party is still at this table.' : at.openOrders ? 'Walk-in guests are still at this table. Finish their order first, or choose another table.' : '';
  const [sub, setSub] = useState<'change' | 'cancel' | 'no-show' | 'link' | null>(null);
  const manage = can('dining.reservation.manage');
  const step = (what: string, done: string) => act(async () => { try { await post(`/dining/reservations/${r.id}/${what}`); } finally { await onChange(); } }, done);
  const live = r.status === 'booked' || r.status === 'seated';
  return (
    <Dialog side title={`${r.guest.name}, table ${r.table}`} onClose={onClose}>
      <div className="form-body">
        <p className="badges"><Badge tone={STATUS[r.status][1]}>{STATUS[r.status][0]}</Badge></p>
        <dl className="facts"><dt>When</dt><dd>{day(r.date, { weekday: 'short', day: 'numeric', month: 'short' })}, {r.time}, for {r.minutes % 60 ? plural(r.minutes, 'minute') : plural(r.minutes / 60, 'hour')}</dd><dt>People</dt><dd>{r.party}{r.party > r.seats && <span className="muted"> (table seats {r.seats})</span>}</dd>{r.guest.phone && <><dt>Phone</dt><dd><a href={`tel:${r.guest.phone}`}>{r.guest.phone}</a></dd></>}</dl>
        {r.note && <Notice tone="info">{r.note}</Notice>}
        {r.orders.length > 0 && <section><h3>Orders</h3><ul className="lines">{r.orders.map(o => <li key={o.id}><div><span>{can('pos.order.view') ? <a href={`#/orders/all/${o.id}`}>Order #{o.number}</a> : `Order #${o.number}`}</span><small>{words(o.status)}</small></div><strong>{money(o.totalMinor)}</strong></li>)}</ul></section>}
      </div>
      <footer className="stack">
        {manage && r.date === today() && blocked && <Notice>{blocked}</Notice>}
        {r.status === 'booked' && manage && r.date === today() && <button className="big" disabled={busy || !!blocked} onClick={() => step('seat', `${r.guest.name} is at table ${r.table}`)}>Seat now</button>}
        {r.status === 'seated' && mayOrder() && <button className="big" onClick={() => start(forParty(r))}>Take order</button>}
        <div className="row-buttons">
          {r.status === 'booked' && <button className="ghost" onClick={() => setSub('link')}>Guest’s link</button>}
          {r.status === 'seated' && manage && <button className="ghost" disabled={busy} onClick={() => step('finish', `Table ${r.table} is free`)}>They have left</button>}
          {live && manage && <button className="ghost" onClick={() => setSub('change')}>Change</button>}
          {r.status === 'booked' && manage && r.date <= today() && <button className="ghost bad" onClick={() => setSub('no-show')}>Did not come</button>}
          {r.status === 'booked' && manage && <button className="ghost bad" onClick={() => setSub('cancel')}>Cancel</button>}
        </div>
      </footer>
      {ask}
      {sub === 'link' && <CodeDialog title={`Table for ${r.guest.name}`} link={guestLink(r.code)} onClose={() => setSub(null)}><p>Send this to {r.guest.name}. It shows the day and time, and a code to show on arrival: scan it to open this reservation.</p></CodeDialog>}
      {sub === 'change' && <ChangeReservation r={r} tables={tables} onClose={() => setSub(null)} onDone={onChange} />}
      {(sub === 'cancel' || sub === 'no-show') && <FormDialog danger title={sub === 'cancel' ? 'Cancel this reservation?' : 'Did they not come?'} submit={sub === 'cancel' ? 'Cancel reservation' : 'Mark as not come'} dismiss="Keep it" onClose={() => setSub(null)} onSubmit={async () => { await post(`/dining/reservations/${r.id}/${sub}`); await onChange(); toast(`Table ${r.table} is free again`); }}>
        <p>Table {r.table} becomes free at {r.time}. This cannot be undone.</p>
      </FormDialog>}
    </Dialog>
  );
}

function ChangeReservation({ r, tables, onClose, onDone }: { r: Reservation; tables: DiningTable[]; onClose: () => void; onDone: () => Promise<void> }) {
  const [f, setF] = useState({ date: r.date, time: r.time, party: String(r.party), minutes: r.minutes, tableId: r.tableId, note: r.note ?? '' });
  const set = (patch: Partial<typeof f>) => setF(s => ({ ...s, ...patch }));
  const atTable = r.status === 'seated';
  const lengths = LENGTHS.some(l => l[0] === r.minutes) ? LENGTHS : [[r.minutes, plural(r.minutes, 'minute')] as [number, string], ...LENGTHS];
  return (
    <FormDialog title="Change reservation" submit="Save changes" onClose={onClose} onSubmit={async () => {
      const party = check(parseWhole(f.party) || undefined, 'Enter how many people are coming.');
      check(f.date && f.time, 'Choose a day and time.');
      await post(`/dining/reservations/${r.id}/change`, { ...(f.date !== r.date && { date: f.date }), ...(f.time !== r.time && { time: f.time }), minutes: f.minutes, party, tableId: f.tableId, note: f.note.trim() });
      await onDone(); toast(f.date !== r.date ? `Moved to ${dayName(f.date)} at ${f.time}` : 'Reservation changed');
    }}>
      {!atTable && <div className="pair"><Field label="Day"><input type="date" min={today()} value={f.date} onChange={e => set({ date: e.target.value })} /></Field><Field label="Time"><input type="time" step={300} value={f.time} onChange={e => set({ time: e.target.value })} /></Field></div>}
      <div className="pair"><Field label="People"><input inputMode="numeric" value={f.party} onChange={e => set({ party: e.target.value })} /></Field><Field label="Keep the table for"><select value={f.minutes} onChange={e => set({ minutes: Number(e.target.value) })}>{lengths.map(([m, l]) => <option key={m} value={m}>{l}</option>)}</select></Field></div>
      <Field label="Table" hint={atTable && r.orders.length ? 'Their open orders move with them' : undefined}><select data-autofocus value={f.tableId} onChange={e => set({ tableId: e.target.value })}>{!tables.some(t => t.id === r.tableId) && <option value={r.tableId}>{r.table}</option>}{tables.map(t => <option key={t.id} value={t.id}>{t.label}, {t.area}, seats {t.seats}</option>)}</select></Field>
      <Field label="Note (optional)"><input value={f.note} maxLength={300} onChange={e => set({ note: e.target.value })} /></Field>
    </FormDialog>
  );
}

function EditTable({ outlet, t, areas, onClose, onDone }: { outlet: string; t?: DiningTable; areas: string[]; onClose: () => void; onDone: () => Promise<void> }) {
  const [label, setLabel] = useState(t?.label ?? '');
  const [area, setArea] = useState(t?.area ?? areas[0] ?? 'Main');
  const [seats, setSeats] = useState(String(t?.seats ?? 4));
  const [active, setActive] = useState(t?.active ?? true);
  return (
    <FormDialog title={t ? `Table ${t.label}` : 'Add a table'} submit={t ? 'Save changes' : 'Add table'} onClose={onClose} onSubmit={async () => {
      await post(`/dining/tables${t ? `/${t.id}` : ''}`, { outletId: outlet, label: check(label.trim(), 'Enter a table name or number.'), area: area.trim() || 'Main', seats: check(parseWhole(seats) || undefined, 'Enter how many it seats.'), active });
      await onDone(); toast(t ? 'Table saved' : `Table ${label.trim()} added`);
    }}>
      <div className="pair"><Field label="Name or number"><input data-autofocus value={label} maxLength={20} onChange={e => setLabel(e.target.value)} /></Field><Field label="Seats"><input inputMode="numeric" value={seats} onChange={e => setSeats(e.target.value)} /></Field></div>
      <Field label="Area" hint="For example Main, Terrace or Rooftop"><input value={area} maxLength={40} list="areas" onChange={e => setArea(e.target.value)} /></Field>
      <datalist id="areas">{areas.map(a => <option key={a} value={a} />)}</datalist>
      {t && <label className="check"><input type="checkbox" checked={active} onChange={e => setActive(e.target.checked)} /> <span>In use. Turn off to put the table away; its history is kept.</span></label>}
    </FormDialog>
  );
}
