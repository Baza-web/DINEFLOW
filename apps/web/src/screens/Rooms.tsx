import { Fragment, useEffect, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { BedDouble, ChevronLeft, ChevronRight, Plus, Printer, QrCode, Sparkles, Trash2 } from 'lucide-react';
import { api, can, getSession, hasModule, post } from '../lib/api';
import { chargesOn, NO_CHARGES } from '../lib/charges';
import { addDays, count, dateTime, day, errorText, money, moneyInput, parseMoney, parseWhole, percent, plural } from '../lib/format';
import { chooseOutlet, go, goBackTo, loadOutlets, useLoad, useOnceKey, useOutlets } from '../lib/hooks';
import type { Booking, FreeType, HotelSetup, Ingredient, Occupancy, Room, RoomType } from '../lib/types';
import { DailySales } from '../ui/charts';
import { GuestFields, guestBody, NEW_GUEST } from '../ui/guest';
import { RoomAsks } from '../ui/guests';
import { CodeDialog, guestLink, PrintSheet, Qr } from '../ui/qr';
import { ChargesDialog, chargesText } from './Charges';
import { Badge, check, Dialog, Empty, Field, FormDialog, Loading, Notice, Page, SearchBox, Segmented, Stat, Table, Tabs, toast, UndoDialog, useAct } from '../ui/ui';

const STATUS: Record<Booking['status'], [string, 'warn' | 'info' | 'ok' | 'neutral' | 'bad']> = { booked: ['Booked', 'info'], in_house: ['Checked in', 'ok'], checked_out: ['Checked out', 'neutral'], cancelled: ['Cancelled', 'bad'], no_show: ['Did not arrive', 'bad'] };
const METHODS: ['cash' | 'card' | 'bank', string][] = [['cash', 'Cash'], ['card', 'Card'], ['bank', 'Bank transfer']];
const short = (iso: string) => day(iso, { day: 'numeric', month: 'short' });
const written = (text: string) => text.replace(/\d{4}-\d\d-\d\d/, short);
// What the guest still owes, or below zero what can really be paid back to them.
const leftOf = (b: Booking) => (b.dueMinor < 0 ? 0 - b.refundableMinor : b.dueMinor);
const lastMethod = (b: Booking) => b.entries.filter(e => e.kind === 'payment' && !e.undone && !e.undoes).at(-1)?.method ?? 'cash';
// What of the rooms and extras on a bill is service charge and tax.
const chargesIn = (b: Booking) => [...(b.stay.serviceMinor ? [[`Service charge ${percent(b.stayRates.serviceBp)}`, b.stay.serviceMinor] as const] : []), ...b.stay.taxes.filter(t => t.minor).map(t => [`${t.name} ${percent(t.bp)}`, t.minor] as const)];
const nightsOf = (b: Booking) => plural(b.nights.length, 'night');
interface Start { roomId?: string; arrival?: string }

export function Rooms({ parts }: { parts: string[] }) {
  const manage = can('hotel.room.manage'), report = can('report.sales.view');
  const view = can('hotel.booking.view');
  const tabs: [string, string][] = [...(view ? [['today', 'Today'], ['calendar', 'Calendar']] as [string, string][] : []), ['cleaning', 'Housekeeping'], ...(manage ? [['prices', 'Rooms and prices']] as [string, string][] : []), ...(view && report ? [['report', 'Occupancy']] as [string, string][] : [])];
  const tab = tabs.find(t => t[0] === parts[0])?.[0] ?? tabs[0]![0];
  const { outlets, outletId } = useOutlets();
  const { data: all, error, reload } = useLoad(() => api<HotelSetup>('GET', '/hotel/setup'), [], 20_000);
  const [version, setVersion] = useState(0);
  const [booking, setBooking] = useState<Start | null>(null);
  const [adding, setAdding] = useState(false);
  if (!all) return <Page title="Rooms"><Loading error={error} retry={reload} /></Page>;

  // Restaurants of the same business have no rooms, so only places that do are offered.
  const hotels = [...new Set(all.types.map(t => t.outletId))];
  const hotel = hotels.includes(outletId) ? outletId : hotels.length === 1 ? hotels[0]! : '';
  if (!hotels.length) return (
    <Page title="Rooms">
      <Empty icon={BedDouble} title="No rooms yet" action={manage && outlets.length > 0 ? <button onClick={() => setAdding(true)}><Plus aria-hidden /> Add a room type</button> : undefined}>Start with a kind of room, such as Deluxe or Family, and its price a night. Then add the room numbers.</Empty>
      {adding && <TypeDialog outletId={outletId || outlets[0]!.id} onClose={() => setAdding(false)} onDone={reload} />}
    </Page>
  );
  if (!hotel) return <Page title="Which hotel?"><div className="tiles">{outlets.filter(o => hotels.includes(o.id)).map(o => <button key={o.id} className="tile" onClick={() => chooseOutlet(o.id)}><span>{o.name}</span></button>)}</div></Page>;

  const s: HotelSetup = { today: all.today, types: all.types.filter(t => t.outletId === hotel), rooms: all.rooms.filter(r => r.outletId === hotel) };
  const refresh = async () => { await reload(); setVersion(v => v + 1); };
  const open = (id: string) => go(`rooms/${tab}/${id}`);
  const book = view && can('hotel.booking.manage') && s.rooms.length > 0;
  return (
    <Page title="Rooms" sub={`${outlets.find(o => o.id === hotel)?.name ?? ''} · ${day(s.today, { weekday: 'long', day: 'numeric', month: 'long' })}`} actions={book && <button onClick={() => setBooking({})}><Plus aria-hidden /> New booking</button>}>
      <Tabs base="rooms" current={tab} items={tabs} />
      {error && <Notice>{error}</Notice>}
      {!s.rooms.length && tab !== 'prices' ? <Empty icon={BedDouble} title="No room numbers yet" action={manage && <a className="button" href="#/rooms/prices">Add room numbers</a>}>Each room needs a number before it can be booked.</Empty> : <>
        {(tab === 'today' || tab === 'cleaning') && <RoomAsks hotel={hotel} />}
        {tab === 'today' && <Today version={version} hotel={hotel} s={s} open={open} />}
        {tab === 'calendar' && <Calendar version={version} hotel={hotel} s={s} open={open} onBook={book ? setBooking : undefined} />}
        {tab === 'cleaning' && <Cleaning s={s} scanned={parts[1] === 'room' ? parts[2] : undefined} onChange={refresh} />}
        {tab === 'prices' && <Prices hotel={hotel} s={s} onChange={refresh} />}
        {tab === 'report' && <Report hotel={hotel} today={s.today} />}
      </>}
      {view && parts[1] && parts[1] !== 'room' && <BookingPanel key={parts[1]} id={parts[1]} s={s} onClose={() => goBackTo(`rooms/${tab}`)} onChange={refresh} />}
      {booking && <NewBooking hotel={hotel} s={s} start={booking} onClose={() => setBooking(null)} onDone={async b => { setBooking(null); await refresh(); open(b.id); }} />}
    </Page>
  );
}

// ---------- Today ----------
function Today({ hotel, s, version, open }: { hotel: string; s: HotelSetup; version: number; open: (id: string) => void }) {
  const [search, setSearch] = useState('');
  const q = search.trim();
  const { data, error, reload } = useLoad(() => api<Booking[]>('GET', `/hotel/bookings?outletId=${hotel}&${q ? `q=${encodeURIComponent(q)}` : `from=${s.today}&to=${s.today}`}`), [hotel, s.today, q, version], 15_000);
  const live = (data ?? []).filter(b => b.status === 'booked' || b.status === 'in_house');
  const missed = live.filter(b => b.status === 'booked' && b.arrival < s.today), arriving = live.filter(b => b.status === 'booked' && b.arrival === s.today), staying = live.filter(b => b.status === 'in_house' && b.departure > s.today), leaving = live.filter(b => b.status === 'in_house' && b.departure <= s.today);
  const room = (b: Booking) => s.rooms.find(r => r.id === b.roomId);
  const list = (title: string, rows: Booking[], none: string, when: (b: Booking) => string) => (
    <section className="group"><h2>{title} <span className="muted">{rows.length}</span></h2>
      {rows.length === 0 ? <p className="muted">{none}</p> : <Table caption={title} rows={rows} rowKey={b => b.id} onOpen={b => open(b.id)} cols={[
        { head: 'Guest', cell: b => b.guest.name }, { head: 'Room', cell: b => b.roomNumber }, { head: 'Stay', cell: when },
        { head: 'Room state', cell: b => (b.status === 'booked' ? room(b)?.occupied ? <Badge tone="bad">Last guest still in</Badge> : room(b)?.housekeeping === 'clean' ? <Badge tone="ok">Ready</Badge> : <Badge tone="warn">Needs cleaning</Badge> : <Badge tone={STATUS[b.status][1]}>{STATUS[b.status][0]}</Badge>) },
        { head: 'Left to pay', num: true, cell: b => money(leftOf(b)) },
      ]} />}
    </section>
  );
  const usable = s.rooms.filter(r => r.inService), taken = usable.filter(r => r.occupied).length;
  return <>
    <div className="stats"><Stat label="Rooms taken now" value={`${taken} of ${usable.length}`} note={usable.length ? `${Math.round((taken / usable.length) * 100)}% full` : undefined} /><Stat label="Still to arrive" value={data && !q ? arriving.length : '–'} /><Stat label="Leaving today" value={data && !q ? leaving.length : '–'} /><Stat label="Rooms to clean" value={usable.filter(r => r.housekeeping === 'dirty').length} /></div>
    <div className="toolbar"><SearchBox label="Guest, phone, room or booking number" value={search} onChange={setSearch} /></div>
    {!data ? <Loading error={error} retry={reload} /> : q ? (data.length === 0 ? <Empty icon={BedDouble} title="No matching bookings" /> : (
      <Table caption="Bookings found" rows={data} rowKey={b => b.id} onOpen={b => open(b.id)} cols={[
        { head: 'Booking', cell: b => `#${b.number}` }, { head: 'Guest', cell: b => b.guest.name }, { head: 'Room', cell: b => b.roomNumber }, { head: 'Stay', cell: b => `${short(b.arrival)} to ${short(b.departure)}` },
        { head: 'Status', cell: b => <Badge tone={STATUS[b.status][1]}>{STATUS[b.status][0]}</Badge> }, { head: 'Left to pay', num: true, cell: b => money(leftOf(b)) }]} />
    )) : <>
      {error && <Notice>{error}</Notice>}
      {missed.length > 0 && list('Should have arrived', missed, '', b => `${nightsOf(b)} from ${short(b.arrival)}`)}
      {list('Arriving today', arriving, 'Nobody else is due today.', b => `${nightsOf(b)}, until ${short(b.departure)}`)}
      {list('Leaving', leaving, 'Nobody else is due to leave today.', b => (b.departure < s.today ? `Was due to leave ${short(b.departure)}` : `${nightsOf(b)}, since ${short(b.arrival)}`))}
      {list('Staying', staying, 'Nobody is staying on.', b => `Until ${short(b.departure)}`)}
    </>}
  </>;
}

// ---------- Calendar ----------
const SPAN = 14;
function Calendar({ hotel, s, version, open, onBook }: { hotel: string; s: HotelSetup; version: number; open: (id: string) => void; onBook?: (s: Start) => void }) {
  const [from, setFrom] = useState(s.today);
  const { data, error, reload } = useLoad(() => api<Booking[]>('GET', `/hotel/bookings?outletId=${hotel}&from=${from}&to=${addDays(from, SPAN - 1)}`), [hotel, from, version], 20_000);
  const days = Array.from({ length: SPAN }, (_, i) => addDays(from, i));
  // The guest there now or due comes before one who has already left a room that was sold again.
  const at = (roomId: string, d: string) => (data ?? []).filter(b => b.roomId === roomId && b.arrival <= d && b.departure > d && b.status in { booked: 1, in_house: 1, checked_out: 1 }).sort(a => (a.status === 'checked_out' ? 1 : -1))[0];
  const weekend = (d: string) => [0, 6].includes(new Date(d).getUTCDay());
  return <>
    <div className="toolbar">
      <button className="ghost" aria-label="Two weeks earlier" onClick={() => setFrom(addDays(from, -SPAN))}><ChevronLeft aria-hidden /></button>
      <button className="ghost" onClick={() => setFrom(s.today)}>Today</button>
      <button className="ghost" aria-label="Two weeks later" onClick={() => setFrom(addDays(from, SPAN))}><ChevronRight aria-hidden /></button>
      <input type="date" aria-label="Start from" value={from} onChange={e => e.target.value && setFrom(e.target.value)} />
      <span className="legend"><i className="booked" /> Booked <i className="in_house" /> Checked in <i className="checked_out" /> Left</span>
    </div>
    {!data ? <Loading error={error} retry={reload} /> : <>
      {error && <Notice>{error}</Notice>}
      <div className="table-wrap calendar"><table>
        <caption className="sr-only">Rooms and bookings from {day(from)}</caption>
        <thead><tr><th scope="col">Room</th>{days.map(d => <th key={d} scope="col" className={d === s.today ? 'now' : weekend(d) ? 'weekend' : undefined}>{day(d, { weekday: 'short' })}<br /><b>{day(d, { day: 'numeric' })}</b>{(d === from || d.endsWith('-01')) && ` ${day(d, { month: 'short' })}`}</th>)}</tr></thead>
        <tbody>{s.types.map(t => <Fragment key={t.id}>
          <tr className="type"><th scope="colgroup" colSpan={SPAN + 1}><span>{t.name}</span></th></tr>
          {s.rooms.filter(r => r.roomTypeId === t.id).map(r => {
            const cells = [];
            for (let i = 0; i < SPAN;) {
              const d = days[i]!, b = at(r.id, d);
              if (!b) { cells.push(<td key={d}>{onBook && r.inService && d >= s.today && <button aria-label={`Book room ${r.number} from ${day(d)}`} onClick={() => onBook({ roomId: r.id, arrival: d })}><Plus aria-hidden /></button>}</td>); i++; continue; }
              let n = 1; while (i + n < SPAN && at(r.id, days[i + n]!) === b) n++;
              cells.push(<td key={d} colSpan={n}><button className={`stay ${b.status}`} onClick={() => open(b.id)} title={`${b.guest.name}, ${short(b.arrival)} to ${short(b.departure)}`}><span>{b.guest.name}</span></button></td>); i += n;
            }
            return <tr key={r.id}><th scope="row">{r.number}{!r.inService && <small>Closed</small>}</th>{cells}</tr>;
          })}
        </Fragment>)}</tbody>
      </table></div>
    </>}
  </>;
}

// ---------- Housekeeping ----------
function Cleaning({ s, scanned, onChange }: { s: HotelSetup; scanned?: string; onChange: () => Promise<void> }) {
  const { busy, act } = useAct();
  const may = can('hotel.housekeeping.update');
  const rank = (r: Room) => (r.housekeeping === 'clean' ? 2 : r.occupied ? 1 : 0);
  // The room whose code was just scanned comes first.
  const rooms = s.rooms.filter(r => r.inService).sort((a, b) => Number(b.id === scanned) - Number(a.id === scanned) || rank(a) - rank(b));
  const dirty = rooms.filter(r => r.housekeeping === 'dirty').length;
  const set = (r: Room, status: 'clean' | 'dirty') => act(async () => { try { await post(`/hotel/rooms/${r.id}/housekeeping`, { status }); } finally { await onChange(); } }, `Room ${r.number} is ${status === 'clean' ? 'clean' : 'marked for cleaning'}`);
  return <>
    <p className="muted lead">{dirty ? `${plural(dirty, 'room')} to clean. Empty rooms come first, so the next guest can go in.` : 'Every room is clean.'}</p>
    <div className="rooms">{rooms.map(r => (
      <article key={r.id} className={`room ${r.housekeeping}${r.id === scanned ? ' scanned' : ''}`} aria-current={r.id === scanned ? 'true' : undefined}>
        <header><h2>{r.number}</h2><Badge tone={r.housekeeping === 'clean' ? 'ok' : 'warn'}>{r.housekeeping === 'clean' ? 'Clean' : 'To clean'}</Badge></header>
        <p className="muted">{s.types.find(t => t.id === r.roomTypeId)?.name} · {r.occupied ? 'Guest staying' : 'Empty'}</p>
        {may && (r.housekeeping === 'dirty' ? <button disabled={busy} onClick={() => set(r, 'clean')}><Sparkles aria-hidden /> Mark clean</button> : <button className="ghost" disabled={busy} onClick={() => set(r, 'dirty')}>Needs cleaning</button>)}
      </article>
    ))}</div>
  </>;
}

// ---------- Rooms and prices ----------
function Prices({ hotel, s, onChange }: { hotel: string; s: HotelSetup; onChange: () => Promise<void> }) {
  const [doing, setDoing] = useState<{ what: 'type' | 'rooms' | 'rate' | 'charges' | 'codes'; type?: RoomType } | null>(null);
  const { busy, act } = useAct();
  const outlet = useOutlets().outlets.find(o => o.id === hotel), added = outlet && chargesText(outlet.stayRates);
  const close = () => setDoing(null);
  return <>
    <div className="toolbar"><button className="ghost" onClick={() => setDoing({ what: 'type' })}><Plus aria-hidden /> Add a room type</button>
      {outlet && can('org.outlet.update') && <button className="ghost" onClick={() => setDoing({ what: 'charges' })}>Service charge and tax</button>}
      {s.rooms.length > 0 && <button className="ghost" onClick={() => setDoing({ what: 'codes' })}><QrCode aria-hidden /> Codes in the rooms</button>}</div>
    <p className="muted">{!added ? 'No service charge or tax is added to these prices.' : outlet.stayRates.taxIncluded && !outlet.stayRates.serviceBp ? `Prices include ${added.replaceAll(' in the price', '')}.` : `Added to these prices: ${added}.`}</p>
    <div className="cards">{s.types.map(t => {
      const rooms = s.rooms.filter(r => r.roomTypeId === t.id);
      return (
        <section className="card" key={t.id}>
          <header className="card-head"><div><h2>{t.name}</h2><p className="muted">Sleeps {t.sleeps} · {plural(rooms.length, 'room')}</p></div><button className="ghost small" onClick={() => setDoing({ what: 'type', type: t })}>Edit</button></header>
          <dl className="totals"><dt>A night</dt><dd>{money(t.rateMinor)}</dd>{t.weekendRateMinor !== null && <><dt>Friday and Saturday nights</dt><dd>{money(t.weekendRateMinor)}</dd></>}
            {t.rates.map(r => <Fragment key={r.id}><dt>{r.name}, {short(r.firstNight)} to {short(r.lastNight)} <button className="link" disabled={busy} onClick={() => act(async () => { await post(`/hotel/rates/${r.id}/remove`); await onChange(); }, `${r.name} price removed`)}>Remove</button></dt><dd>{money(r.rateMinor)}</dd></Fragment>)}</dl>
          {rooms.length > 0 && <ul className="room-chips" aria-label={`${t.name} rooms`}>{rooms.map(r => <li key={r.id}><button className={r.inService ? 'ghost small' : 'ghost small closed'} disabled={busy} aria-label={r.inService ? `Close room ${r.number}` : `Open room ${r.number} again`}
            onClick={() => act(async () => { await post(`/hotel/rooms/${r.id}`, { inService: !r.inService }); await onChange(); }, r.inService ? `Room ${r.number} is closed and cannot be booked` : `Room ${r.number} can be booked again`)}>{r.number}</button></li>)}</ul>}
          {rooms.length > 0 && <p className="muted">Tap a room to close it for repairs, or to open it again.</p>}
          <div className="row-buttons"><button className="ghost" onClick={() => setDoing({ what: 'rooms', type: t })}>Add rooms</button><button className="ghost" onClick={() => setDoing({ what: 'rate', type: t })}>Price for certain dates</button></div>
        </section>
      );
    })}</div>
    {doing?.what === 'type' && <TypeDialog outletId={hotel} type={doing.type} onClose={close} onDone={onChange} />}
    {doing?.what === 'charges' && outlet && <ChargesDialog rooms outlet={outlet} onClose={close} onDone={loadOutlets} />}
    {doing?.what === 'codes' && <RoomCodes hotel={hotel} onClose={close} />}
    {doing?.what === 'rooms' && <RoomsDialog type={doing.type!} onClose={close} onDone={onChange} />}
    {doing?.what === 'rate' && <RateDialog type={doing.type!} today={s.today} onClose={close} onDone={onChange} />}
  </>;
}

interface RoomCode { id: string; code: string; roomId: string; room: string; type: string }
function RoomCodes({ hotel, onClose }: { hotel: string; onClose: () => void }) {
  const { outlets } = useOutlets();
  const { data, error, reload } = useLoad(() => api<{ on: boolean; serviceOutletId: string | null; codes: RoomCode[] }>('GET', `/qr/rooms/${hotel}`), [hotel]);
  const { busy, act } = useAct();
  const [printing, setPrinting] = useState<RoomCode[] | null>(null);
  const [renewing, setRenewing] = useState<RoomCode | null>(null);
  const save = (to: { on: boolean; serviceOutletId: string | null }, done: string) => act(async () => { await post(`/qr/rooms/${hotel}`, to); await reload(); }, done);
  return (
    <Dialog side title="Codes in the rooms" onClose={onClose}>
      <div className="form-body">
        {!data ? <Loading error={error} retry={reload} /> : <>
          <p>A code in each room lets the guest staying there ask for housekeeping and order to the room, from their own phone. Nothing is made until your staff accept it, and the code does nothing while the room is empty.</p>
          <fieldset disabled={busy}>
            <Segmented label="Codes in the rooms" value={data.on ? 'on' : 'off'} options={[['off', 'Off'], ['on', 'On']]} onChange={v => (v === 'on') !== data.on && void save({ on: v === 'on', serviceOutletId: data.serviceOutletId }, v === 'on' ? 'Room codes switched on' : 'Room codes switched off')} />
            {data.on && <Field label="Food and drink come from" hint="Orders from rooms go to this outlet’s kitchen, at its prices, service charge and tax."><select value={data.serviceOutletId ?? ''} onChange={e => void save({ on: true, serviceOutletId: e.target.value || null }, 'Saved')}><option value="">Nowhere: requests only</option>{outlets.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select></Field>}
          </fieldset>
          {data.on && <ul className="pays">{data.codes.map(c => (
            <li key={c.id}><div><span>Room {c.room}</span><small>{c.type}</small></div>
              <a className="button ghost small" href={guestLink(c.code)} target="_blank" rel="noreferrer">Try it<span className="sr-only"> as a guest, room {c.room}</span></a>
              <button className="ghost small" aria-label={`Print room ${c.room}`} onClick={() => setPrinting([c])}>Print</button>
              <button className="ghost small" aria-label={`New code for room ${c.room}`} onClick={() => setRenewing(c)}>New code</button>
            </li>))}</ul>}
        </>}
      </div>
      {data?.on && data.codes.length > 0 && <footer><button className="big" onClick={() => setPrinting(data.codes)}><Printer aria-hidden /> Print all</button></footer>}
      {renewing && <FormDialog danger title={`New code for room ${renewing.room}?`} submit="Make a new code" onClose={() => setRenewing(null)} onSubmit={async () => { await post(`/qr/codes/${renewing.id}/renew`); await reload(); toast('New code made. Print it and replace the old one.'); }}>
        <p>Do this if someone is misusing a photo of it. The printed code stops working at once.</p>
      </FormDialog>}
      {printing && <PrintSheet onDone={() => setPrinting(null)}>{printing.map(c => (
        <article key={c.id}><h1>{getSession()?.tenantName}</h1><Qr text={guestLink(c.code)} label="" /><h2>Room {c.room}</h2><p>{data?.serviceOutletId ? 'Scan to order to your room or ask housekeeping' : 'Scan to ask housekeeping'}</p></article>
      ))}</PrintSheet>}
    </Dialog>
  );
}

function TypeDialog({ outletId, type, onClose, onDone }: { outletId: string; type?: RoomType; onClose: () => void; onDone: () => Promise<void> }) {
  const [name, setName] = useState(type?.name ?? '');
  const [sleeps, setSleeps] = useState(String(type?.sleeps ?? 2));
  const [rate, setRate] = useState(type ? moneyInput(type.rateMinor) : '');
  const [weekend, setWeekend] = useState(type?.weekendRateMinor != null ? moneyInput(type.weekendRateMinor) : '');
  const [supplies, setSupplies] = useState((type?.supplies ?? []).map(x => ({ ingredientId: x.ingredientId, qty: String(x.qty) })));
  const stock = hasModule('inventory') && can('inv.ingredient.view');
  const { data: items } = useLoad(() => (stock ? api<Ingredient[]>('GET', '/ingredients') : Promise.resolve([])), []);
  const edit = (i: number, patch: Partial<{ ingredientId: string; qty: string }>) => setSupplies(l => l.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <FormDialog title={type ? `Edit ${type.name}` : 'Add a room type'} submit={type ? 'Save changes' : 'Add room type'} onClose={onClose} onSubmit={async () => {
      await post(`/hotel/room-types${type ? `/${type.id}` : ''}`, {
        outletId, name: check(name.trim(), 'Enter a name.'), sleeps: check(parseWhole(sleeps) || undefined, 'Enter how many people it sleeps.'), rateMinor: check(parseMoney(rate), 'Enter the price a night.'),
        weekendRateMinor: weekend.trim() ? check(parseMoney(weekend), 'Enter the weekend price as an amount.') : null,
        supplies: supplies.map(x => ({ ingredientId: check(x.ingredientId, 'Choose an item on every supplies line.'), qty: check(parseWhole(x.qty) || undefined, 'Enter whole quantities for supplies.') })),
      });
      await onDone(); toast(type ? 'Room type saved' : `${name.trim()} added. Now add its room numbers`);
    }}>
      <div className="pair"><Field label="Name"><input data-autofocus value={name} maxLength={60} onChange={e => setName(e.target.value)} placeholder="e.g. Deluxe" /></Field><Field label="Sleeps"><input inputMode="numeric" value={sleeps} onChange={e => setSleeps(e.target.value)} /></Field></div>
      <div className="pair"><Field label="Price a night"><input inputMode="decimal" value={rate} onChange={e => setRate(e.target.value)} /></Field><Field label="Friday and Saturday nights (optional)"><input inputMode="decimal" value={weekend} onChange={e => setWeekend(e.target.value)} /></Field></div>
      {type && <p className="muted">Bookings already made keep the price they were given.</p>}
      {stock && <fieldset><legend>Used from stock at each cleaning</legend>
        {supplies.map((x, i) => { const unit = items?.find(k => k.id === x.ingredientId)?.unit; return (
          <div className="recipe-line" key={i}><select aria-label="Item" value={x.ingredientId} onChange={e => edit(i, { ingredientId: e.target.value })}><option value="">Choose…</option>{items?.map(k => <option key={k.id} value={k.id}>{k.name}</option>)}</select>
            <input aria-label="Quantity" inputMode="numeric" value={x.qty} onChange={e => edit(i, { qty: e.target.value })} /><span className="muted">{unit}</span><button type="button" className="icon" aria-label="Remove line" onClick={() => setSupplies(l => l.filter((_, j) => j !== i))}><Trash2 aria-hidden /></button></div>); })}
        <button type="button" className="link" onClick={() => setSupplies(l => [...l, { ingredientId: '', qty: '1' }])}><Plus aria-hidden /> Add soap, water or other supplies</button>
      </fieldset>}
    </FormDialog>
  );
}

// "101-110, 201" -> 101 … 110, 201
function roomNumbers(text: string): string[] {
  return text.split(/[\s,]+/).filter(Boolean).flatMap(p => {
    const m = /^(\d+)-(\d+)$/.exec(p);
    if (!m) return [p];
    const [a, b] = [Number(m[1]), Number(m[2])];
    check(b >= a && b - a < 200, `“${p}” is not a range of rooms.`);
    return Array.from({ length: b - a + 1 }, (_, i) => String(a + i));
  });
}
function RoomsDialog({ type, onClose, onDone }: { type: RoomType; onClose: () => void; onDone: () => Promise<void> }) {
  const [text, setText] = useState('');
  return (
    <FormDialog title={`Add ${type.name} rooms`} submit="Add rooms" onClose={onClose} onSubmit={async () => {
      const numbers = roomNumbers(text);
      check(numbers.length, 'Enter at least one room number.');
      const r = await post<{ added: number }>('/hotel/rooms', { roomTypeId: type.id, numbers });
      await onDone(); toast(`${plural(r.added, 'room')} added`);
    }}>
      <Field label="Room numbers" hint="For example 101-110, 201"><input data-autofocus value={text} onChange={e => setText(e.target.value)} /></Field>
    </FormDialog>
  );
}
function RateDialog({ type, today, onClose, onDone }: { type: RoomType; today: string; onClose: () => void; onDone: () => Promise<void> }) {
  const [name, setName] = useState('');
  const [first, setFirst] = useState(today);
  const [last, setLast] = useState(addDays(today, 6));
  const [rate, setRate] = useState('');
  return (
    <FormDialog title={`${type.name}: price for certain dates`} submit="Add price" onClose={onClose} onSubmit={async () => {
      check(first && last && first <= last, 'The last night must be on or after the first.');
      await post('/hotel/rates', { roomTypeId: type.id, name: check(name.trim(), 'Give it a name, for example High season.'), firstNight: first, lastNight: last, rateMinor: check(parseMoney(rate), 'Enter the price a night.') });
      await onDone(); toast('Price added');
    }}>
      <Field label="Name"><input data-autofocus value={name} maxLength={60} onChange={e => setName(e.target.value)} placeholder="e.g. High season" /></Field>
      <div className="pair"><Field label="First night"><input type="date" value={first} onChange={e => setFirst(e.target.value)} /></Field><Field label="Last night"><input type="date" value={last} min={first} onChange={e => setLast(e.target.value)} /></Field></div>
      <Field label="Price a night" hint={`Instead of ${money(type.rateMinor)}. New bookings only`}><input inputMode="decimal" value={rate} onChange={e => setRate(e.target.value)} /></Field>
    </FormDialog>
  );
}

// ---------- Occupancy ----------
function Report({ hotel, today }: { hotel: string; today: string }) {
  const [view, setView] = useState<'past' | 'ahead'>('past');
  const [from, to] = view === 'past' ? [addDays(today, -30), addDays(today, -1)] : [today, addDays(today, 29)];
  const { data: r, error, reload } = useLoad(() => api<Occupancy>('GET', `/hotel/report?outletId=${hotel}&from=${from}&to=${to}`), [hotel, from, to]);
  return <>
    <div className="toolbar"><Segmented label="Period" value={view} options={[['past', 'Last 30 nights'], ['ahead', 'Next 30 nights']]} onChange={setView} /></div>
    {!r ? <Loading error={error} retry={reload} /> : <>
      <div className="stats"><Stat label="Occupancy" value={r.occupancyBp === null ? '–' : percent(Math.round(r.occupancyBp / 10) * 10)} note={`${count(r.sold)} of ${count(r.rooms * r.daily.length)} nights`} /><Stat label="Average income a night" value={r.averageRateMinor === null ? '–' : money(r.averageRateMinor)} /><Stat label="Income per room a night" value={r.revenuePerRoomMinor === null ? '–' : money(r.revenuePerRoomMinor)} note="Empty rooms included" /><Stat label={view === 'past' ? 'Room income' : 'Booked so far'} value={money(r.revenueMinor)} /></div>
      <section className="card"><h2>Room income by night</h2><DailySales unit="room" days={r.daily.map(d => ({ date: d.date, salesMinor: d.revenueMinor, orders: d.sold }))} /></section>
    </>}
  </>;
}

// ---------- New booking ----------
function NewBooking({ hotel, s, start, onClose, onDone }: { hotel: string; s: HotelSetup; start: Start; onClose: () => void; onDone: (b: Booking) => Promise<void> }) {
  const [arrival, setArrival] = useState(start.arrival ?? s.today);
  const [departure, setDeparture] = useState(addDays(start.arrival ?? s.today, 1));
  const [people, setPeople] = useState('2');
  const [typeId, setType] = useState(s.rooms.find(r => r.id === start.roomId)?.roomTypeId ?? '');
  const [roomId, setRoom] = useState(start.roomId ?? '');
  const [taken, setTaken] = useState(''); // the number of a chosen room that is not free on the new dates
  const [guest, setGuest] = useState(NEW_GUEST);
  const [rate, setRate] = useState('');
  const [source, setSource] = useState('direct');
  const [note, setNote] = useState('');
  const ok = !!arrival && !!departure && departure > arrival;
  const { data: free, error, reload } = useLoad(() => (ok ? api<FreeType[]>('GET', `/hotel/availability?outletId=${hotel}&arrival=${arrival}&departure=${departure}`) : Promise.resolve([])), [arrival, departure]);
  const n = parseWhole(people) ?? 0;
  const type = free?.find(t => t.roomTypeId === typeId);
  useEffect(() => {
    if (!ok || !roomId || !type || type.rooms.some(r => r.id === roomId)) return;
    setTaken(s.rooms.find(r => r.id === roomId)?.number ?? ''); setRoom('');
  }, [free]);
  const nights = type?.nights.length ?? 0;
  const stayRates = useOutlets().outlets.find(o => o.id === hotel)?.stayRates ?? NO_CHARGES;
  const own = rate.trim() ? parseMoney(rate) : undefined;
  const body = { outletId: hotel, roomTypeId: typeId, roomId: roomId || undefined, arrival, departure, guestsCount: n, note: note.trim() || undefined, source, rateMinor: own };
  const once = useOnceKey(JSON.stringify([body, guest]));
  return (
    <FormDialog title="New booking" submit="Book" onClose={onClose} onSubmit={async () => {
      check(ok, 'Choose a leaving date after the arrival date.'); check(n > 0, 'Enter how many people are coming.'); check(typeId, 'Choose a room.');
      check(!rate.trim() || own !== undefined, 'Enter the special price as an amount.');
      const b = await post<Booking>('/hotel/bookings', { ...body, guest: guestBody(guest), idempotencyKey: once.key() }).catch(async e => { await reload(); throw e; });
      once.done(); toast(`Booking #${b.number}, room ${b.roomNumber}`); await onDone(b);
      return 'handled';
    }}>
      <div className="pair thirds">
        <Field label="Arrives"><input type="date" value={arrival} min={s.today} onChange={e => { setArrival(e.target.value); if (e.target.value && e.target.value >= departure) setDeparture(addDays(e.target.value, 1)); }} /></Field>
        <Field label="Leaves"><input type="date" value={departure} min={arrival && addDays(arrival, 1)} onChange={e => setDeparture(e.target.value)} /></Field>
        <Field label="People"><input inputMode="numeric" value={people} onChange={e => setPeople(e.target.value)} /></Field>
      </div>
      {error && <Notice>{error}</Notice>}
      <fieldset><legend>Room</legend><div className="choices">{free?.map(t => {
        const full = t.rooms.length === 0, small = n > t.sleeps;
        return <label key={t.roomTypeId} className={full || small ? 'choice off' : 'choice'}><input type="radio" name="type" checked={typeId === t.roomTypeId} disabled={full || small} onChange={() => { setType(t.roomTypeId); setRoom(''); setTaken(''); }} /><span><strong>{t.name}</strong><small>{full ? 'Fully booked on these dates' : small ? `Sleeps ${t.sleeps}` : `Sleeps ${t.sleeps} · ${t.rooms.length} free`}</small></span><b>{money(t.totalMinor)}</b></label>;
      })}</div></fieldset>
      {type && type.rooms.length > 0 && <Field label="Room number" hint={taken && `Room ${taken} is taken on some of these nights`}><select value={roomId} onChange={e => { setRoom(e.target.value); setTaken(''); }}><option value="">Any free room</option>{type.rooms.map(r => <option key={r.id} value={r.id}>{r.number}</option>)}</select></Field>}
      <GuestFields value={guest} onChange={setGuest} email />
      <div className="pair">
        <Field label="Booked through"><select value={source} onChange={e => setSource(e.target.value)}>{[['direct', 'Direct'], ['phone', 'Phone'], ['walk-in', 'Walk-in'], ['agent', 'Travel agent'], ['online', 'Online travel site'], ['company', 'Company']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        {can('hotel.rate.override') && <Field label="Special price a night (optional)"><input inputMode="decimal" value={rate} onChange={e => setRate(e.target.value)} /></Field>}
      </div>
      <Field label="Note (optional)"><input value={note} maxLength={500} onChange={e => setNote(e.target.value)} placeholder="e.g. late arrival, baby cot" /></Field>
      {type && nights > 0 && <p className="amount-due"><span>{plural(nights, 'night')}</span><strong>{money(own !== undefined ? chargesOn(own, stayRates).totalMinor * nights : type.totalMinor)}</strong></p>}
      {type && nights > 0 && chargesText(stayRates) && <p className="muted">{stayRates.taxIncluded && !stayRates.serviceBp ? 'Includes' : 'With'} {chargesText(stayRates)}</p>}
    </FormDialog>
  );
}

// ---------- One booking ----------
type Sub = 'link' | 'undo-check-in' | 'pay' | 'settle' | 'charge' | 'off' | 'back' | 'change' | 'early' | 'late' | 'cancel' | 'no-show' | null;
function BookingPanel({ id, s, onClose, onChange }: { id: string; s: HotelSetup; onClose: () => void; onChange: () => Promise<void> }) {
  const { data: b, error, reload } = useLoad(() => api<Booking>('GET', `/hotel/bookings/${id}`), [id], 15_000);
  const { busy, act } = useAct();
  const { nameOf, outlets } = useOutlets();
  const [sub, setSub] = useState<Sub>(null);
  const [fixing, setFixing] = useState<Line | null>(null);
  const refresh = async () => { await Promise.all([reload(), onChange()]); };
  if (!b) return <Dialog side title="Booking" onClose={onClose}><div className="form-body"><Loading error={error} retry={reload} /></div></Dialog>;
  const step = (what: string, done: string, body?: object) => act(async () => { try { await post(`/hotel/bookings/${id}/${what}`, body); } finally { await refresh(); } }, done);
  const manage = can('hotel.booking.manage'), pay = can('hotel.folio.payment'), adjust = can('hotel.folio.adjust');
  const inHouse = b.status === 'in_house', booked = b.status === 'booked', early = inHouse && s.today < b.departure && !(s.today === b.arrival && b.nights.length === 1);
  const toCome = b.nights.filter(n => !n.charged);
  const live = booked || inHouse;
  const close = () => setSub(null);
  const left = leftOf(b), paid = 0 - b.entries.reduce((sum, e) => (e.kind === 'payment' || e.kind === 'refund' ? sum + e.amountMinor : sum), 0);
  const late = inHouse && s.today > b.departure;
  const leavesOn = s.today > b.arrival ? s.today : addDays(b.arrival, 1);
  // Nights not used come off the bill, and what was paid for them goes back.
  const backIfEarly = Math.max(0, Math.min(paid, b.nights.reduce((sum, n) => (n.night >= leavesOn ? sum + n.totalMinor : sum), 0) - b.dueMinor));
  const stuck = !inHouse || early ? '' : left > 0 && !pay ? `${money(left)} has to be paid first. Ask someone who takes payments.` : left < 0 && !adjust ? `${money(-left)} has to be paid back first. Ask a manager to do it.` : '';
  const leave = () => (left > 0 ? setSub('settle') : left < 0 ? setSub('back') : (setSub(null), void step('check-out', `${b.guest.name} checked out`, { leftOnTime: late })));
  return (
    <Dialog side title={`Room ${b.roomNumber}, ${b.guest.name}`} onClose={onClose}>
      <div className="form-body">
        {error && <Notice>{error}</Notice>}
        <p className="badges"><Badge tone={STATUS[b.status][1]}>{STATUS[b.status][0]}</Badge>{live && left === 0 && <Badge tone="ok">Paid</Badge>}</p>
        <dl className="facts"><dt>Stay</dt><dd>{day(b.arrival, { weekday: 'short', day: 'numeric', month: 'short' })} to {day(b.departure, { weekday: 'short', day: 'numeric', month: 'short' })}, {nightsOf(b)}</dd><dt>Room</dt><dd>{b.roomTypeName}, {plural(b.guestsCount, 'person', 'people')}</dd>
          {(b.guest.phone || b.guest.email) && <><dt>Contact</dt><dd>{b.guest.phone && <a href={`tel:${b.guest.phone}`}>{b.guest.phone}</a>}{b.guest.phone && b.guest.email && <br />}{b.guest.email && <a href={`mailto:${b.guest.email}`}>{b.guest.email}</a>}</dd></>}<dt>Booking</dt><dd>#{b.number}, {b.source}</dd></dl>
        {b.note && <Notice tone="info">{b.note}</Notice>}
        {b.closedReason && <p className="muted">Reason: {b.closedReason}</p>}
        <section><h3>Bill</h3>
          <ul className="lines plain">
            {b.entries.filter(e => !e.undoes).map(e => <li key={e.id}><div><span>{e.orderId && can('pos.order.view') ? <a href={`#/orders/all/${e.orderId}`}>{e.description}</a> : written(e.description)}</span><small>{dateTime(e.at)}</small></div>{e.undone ? <><s>{money(Math.abs(e.amountMinor))}</s><Badge>Undone</Badge></> : <><strong>{e.amountMinor < 0 ? '−' : ''}{money(Math.abs(e.amountMinor))}</strong>{adjust && (e.method || (live && (e.kind === 'extra' || e.kind === 'adjustment'))) && <button className="ghost small" onClick={() => setFixing(e)}>{e.method ? 'Correct' : 'Undo'}</button>}</>}</li>)}
            {live && toCome.length > 0 && <li className="muted"><div><span>{plural(toCome.length, b.entries.some(e => e.kind === 'night') ? 'more night' : 'night')}</span><small>Added to the bill after each night</small></div><strong>{money(b.toComeMinor)}</strong></li>}
            {!live && !b.entries.length && <li className="muted">Nothing was charged.</li>}
          </ul>
          <dl className="totals"><dt>Total</dt><dd>{money(left + paid)}</dd>{chargesIn(b).length > 0 && <dt className="wide">Rooms and extras include {chargesIn(b).map(([label, minor]) => `${label}, ${money(minor)}`).join(' and ')}</dt>}<dt>Paid</dt><dd>{money(paid)}</dd><dt className="big">{left < 0 ? 'To give back' : live ? 'Left to pay for the stay' : 'Left to pay'}</dt><dd className="big">{money(Math.abs(left))}</dd></dl>
        </section>
      </div>
      <footer className="stack">
        {booked && manage && s.today >= b.arrival && s.today <= b.departure && <button className="big" disabled={busy} onClick={() => step('check-in', `${b.guest.name} checked in to room ${b.roomNumber}`)}>Check in</button>}
        {manage && stuck && <Notice>{stuck}</Notice>}
        {inHouse && manage && <button className="big" disabled={busy || !!stuck} onClick={() => (early ? setSub('early') : late ? setSub('late') : leave())}>{early ? 'Leaving early' : left > 0 && pay ? 'Take payment and check out' : left < 0 && adjust ? 'Pay back before checkout' : 'Check out'}</button>}
        <div className="row-buttons">
          {live && left > 0 && pay && <button className="ghost" onClick={() => setSub('pay')}>{booked ? 'Take a deposit' : 'Take payment'}</button>}
          {inHouse && can('hotel.folio.charge') && <button className="ghost" onClick={() => setSub('charge')}>Add a charge</button>}
          {live && manage && <button className="ghost" onClick={() => setSub('change')}>Change stay</button>}
          {inHouse && adjust && b.dueMinor > 0 && <button className="ghost" onClick={() => setSub('off')}>Take something off</button>}
          {adjust && b.refundableMinor > 0 && <button className="ghost" onClick={() => setSub('back')}>Pay back</button>}
          <button className="ghost" onClick={() => window.print()}><Printer aria-hidden /> Print bill</button>
          {live && <button className="ghost" onClick={() => setSub('link')}><QrCode aria-hidden /> Guest’s link</button>}
          {inHouse && manage && !b.nights.some(n => n.charged) && !b.entries.some(e => !e.method && !e.undone && !e.undoes) && <button className="ghost bad" onClick={() => setSub('undo-check-in')}>Undo check-in</button>}
          {booked && manage && s.today >= b.arrival && <button className="ghost bad" onClick={() => setSub('no-show')}>Did not arrive</button>}
          {booked && manage && <button className="ghost bad" onClick={() => setSub('cancel')}>Cancel booking</button>}
        </div>
      </footer>
      {(sub === 'pay' || sub === 'settle' || sub === 'back') && <MoneyDialog b={b} kind={sub} late={late} onClose={close} onDone={refresh} />}
      {fixing && <FixDialog b={b} e={fixing} live={live} onClose={() => setFixing(null)} onDone={refresh} />}
      {sub === 'undo-check-in' && <FormDialog danger title="Undo the check-in?" submit="Undo check-in" onClose={close} onSubmit={async () => { try { await post(`/hotel/bookings/${id}/undo-check-in`); } finally { await refresh(); } toast('Check-in undone'); }}>
        <p>Room {b.roomNumber} is empty again and {b.guest.name} is back to “Booked”. What they paid stays on the booking.</p>
      </FormDialog>}
      {(sub === 'charge' || sub === 'off') && <LineDialog b={b} kind={sub} onClose={close} onDone={refresh} />}
      {sub === 'change' && <ChangeDialog b={b} s={s} onClose={close} onDone={refresh} />}
      {sub === 'early' && <FormDialog title="Leaving early?" submit="Shorten the stay" onClose={close} onSubmit={async () => { await post(`/hotel/bookings/${id}/change`, { departure: leavesOn }); await refresh(); toast('Stay shortened. Check the bill, then check out'); }}>
        <p>{b.guest.name} is booked until {day(b.departure)}. Shortening the stay takes the nights they do not use off the bill. To charge for them anyway, add a charge afterwards.</p>
        {backIfEarly > 0 && <p>{money(backIfEarly)} then has to be paid back before checkout.{!adjust && ' Only a manager can do that.'}</p>}
      </FormDialog>}
      {sub === 'late' && <FormDialog title="Did they leave on time?" submit="Yes, on time" onClose={close} onSubmit={async () => { leave(); return 'handled'; }}>
        <p>{b.guest.name} was due to leave on {day(b.departure)}. If they stayed longer, change the leaving date so the extra nights are charged.</p>
        <button type="button" className="ghost" onClick={() => setSub('change')}>No, they stayed longer</button>
      </FormDialog>}
      {sub === 'link' && <CodeDialog title={`Booking #${b.number}`} link={guestLink(b.code)} onClose={close}><p>Send this to {b.guest.name}. It shows their booking and what is left to pay, and a code to show at reception: scan it to open this booking.</p></CodeDialog>}
      {(sub === 'cancel' || sub === 'no-show') && <CloseDialog b={b} kind={sub} onClose={close} onDone={refresh} />}
      <Bill b={b} hotel={nameOf(b.outletId)} taxNumber={outlets.find(o => o.id === b.outletId)?.taxNumber} />
    </Dialog>
  );
}

function MoneyDialog({ b, kind, late, onClose, onDone }: { b: Booking; kind: 'pay' | 'settle' | 'back'; late: boolean; onClose: () => void; onDone: () => Promise<void> }) {
  const back = kind === 'back';
  const [amount, setAmount] = useState(back ? (b.status === 'booked' || b.status === 'in_house' ? moneyInput(b.refundableMinor) : '') : kind === 'pay' && b.status === 'booked' ? '' : moneyInput(b.dueMinor));
  const [method, setMethod] = useState(back ? lastMethod(b) : 'cash');
  const [reason, setReason] = useState('');
  const once = useOnceKey(JSON.stringify([b.id, kind, amount, method, reason, b.entries.length]));
  return (
    <FormDialog title={back ? 'Pay back the guest' : kind === 'settle' ? 'Settle the bill' : b.status === 'booked' ? 'Take a deposit' : 'Take payment'} submit={back ? 'Pay back' : kind === 'settle' ? 'Paid, check out' : 'Record payment'} danger={back} onClose={onClose} onSubmit={async () => {
      const amountMinor = check(parseMoney(amount) || undefined, 'Enter an amount.');
      check(!back || amountMinor <= b.refundableMinor, `Only ${money(b.refundableMinor)} can be paid back.`);
      check(back || amountMinor <= b.dueMinor, `Only ${money(b.dueMinor)} is left to pay.`);
      check(kind !== 'settle' || amountMinor === b.dueMinor, `The whole ${money(b.dueMinor)} has to be paid before checkout. For part of it, use “Take payment”.`);
      try {
        await post(`/hotel/bookings/${b.id}/${back ? 'refunds' : 'payments'}`, { idempotencyKey: once.key(), amountMinor, method, ...(back && { reason: check(reason.trim(), 'Say why, so it can be checked later.') }) });
        once.done();
      } finally { if (kind !== 'settle') await onDone(); }
      // The money is recorded by now, so a checkout that fails must not look like a payment that failed.
      if (kind === 'settle') try { await post(`/hotel/bookings/${b.id}/check-out`, { leftOnTime: late }); } catch (e) {
        const now = await api<Booking>('GET', `/hotel/bookings/${b.id}`).catch(() => undefined);
        if (!now || now.dueMinor <= 0) { onClose(); toast(`${money(amountMinor)} is recorded, but they are not checked out. ${errorText(e)}`, true, 9000); return 'handled'; }
        setAmount(moneyInput(now.dueMinor));
        throw new Error(`${money(amountMinor)} is recorded. ${money(now.dueMinor)} was added to the bill since. Take that too, then check out.`);
      } finally { await onDone(); }
      toast(back ? `${money(amountMinor)} paid back` : kind === 'settle' ? `${b.guest.name} checked out` : `${money(amountMinor)} recorded`);
    }}>
      {!back && <p className="amount-due"><span>Left to pay</span><strong>{money(b.dueMinor)}</strong></p>}
      <Method label={back ? 'Pay back by' : 'Paid by'} value={method} onChange={setMethod} back={back} />
      <Field label="Amount"><input data-autofocus inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></Field>
      {back && <Field label="Reason"><input value={reason} maxLength={200} onChange={e => setReason(e.target.value)} placeholder="e.g. shorter stay" /></Field>}
    </FormDialog>
  );
}

type Line = Booking['entries'][number];
function FixDialog({ b, e, live, onClose, onDone }: { b: Booking; e: Line; live: boolean; onClose: () => void; onDone: () => Promise<void> }) {
  const others = METHODS.filter(([m]) => m !== e.method);
  const [to, setTo] = useState<string>(e.method ? others[0]![0] : 'gone');
  const back = e.kind === 'refund';
  return (
    <UndoDialog title={e.method ? `Correct this ${back ? 'refund' : 'payment'}` : 'Undo this?'} submit={to === 'gone' ? 'Undo' : 'Correct'} done={to === 'gone' ? 'Undone' : 'Corrected'} onClose={onClose}
      run={async reason => { try { await post(`/hotel/bookings/${b.id}/undo`, { entryId: e.id, reason, ...(to !== 'gone' && { method: to }) }); } finally { await onDone(); } }}>
      <p><strong>{written(e.description)}, {money(Math.abs(e.amountMinor))}</strong></p>
      {e.method && <Field label="What is right?"><select value={to} onChange={x => setTo(x.target.value)}>{others.map(([m, label]) => <option key={m} value={m}>{back ? 'It was paid back by' : 'It was paid by'} {label.toLowerCase()}</option>)}{live && <option value="gone">{back ? 'It was never paid back' : 'It was not paid on this booking'}</option>}</select></Field>}
      {to === 'gone' && <p>{e.method ? 'Use this when it was written down by mistake. If money really has to go back to the guest, use “Pay back” instead.' : 'It comes off the bill, with any service charge and tax in it.'}</p>}
    </UndoDialog>
  );
}

function Method({ label, value, onChange, back }: { label: string; value: 'cash' | 'card' | 'bank'; onChange: (m: 'cash' | 'card' | 'bank') => void; back: boolean }) {
  return <div className="field"><span>{label}</span><Segmented label={label} value={value} options={METHODS} onChange={onChange} />
    {(value !== 'cash' || back) && <small>{value === 'cash' ? 'Taken out of the cash drawer.' : back ? 'This only records it. Send the money on your card terminal or from your bank.' : 'This only records it. Check the money has arrived first.'}</small>}</div>;
}

function LineDialog({ b, kind, onClose, onDone }: { b: Booking; kind: 'charge' | 'off'; onClose: () => void; onDone: () => Promise<void> }) {
  const [text, setText] = useState('');
  const [amount, setAmount] = useState('');
  const off = kind === 'off', price = parseMoney(amount), charges = price && chargesText(b.stayRates) ? chargesOn(price, b.stayRates) : undefined;
  const once = useOnceKey(JSON.stringify([b.id, kind, text, amount, b.entries.length]));
  return (
    <FormDialog title={off ? 'Take something off the bill' : 'Add a charge'} submit={off ? 'Take off' : 'Add to bill'} onClose={onClose} onSubmit={async () => {
      const amountMinor = check(parseMoney(amount) || undefined, 'Enter an amount.');
      await post(`/hotel/bookings/${b.id}/${off ? 'adjustments' : 'charges'}`, { idempotencyKey: once.key(), amountMinor, [off ? 'reason' : 'description']: check(text.trim(), off ? 'Say why, so it can be checked later.' : 'Say what it is for.') });
      once.done(); await onDone(); toast(off ? `${money(amountMinor)} taken off` : `${money(chargesOn(amountMinor, b.stayRates).totalMinor)} added`);
    }}>
      {!off && <div className="chips">{['Laundry', 'Minibar', 'Airport transfer', 'Spa', 'Extra bed'].map(x => <button type="button" key={x} onClick={() => setText(x)}>{x}</button>)}</div>}
      <Field label={off ? 'Reason' : 'What for'}><input data-autofocus value={text} maxLength={100} onChange={e => setText(e.target.value)} placeholder={off ? 'e.g. air conditioning did not work' : undefined} /></Field>
      <Field label={off ? 'Amount' : 'Price'} hint={charges && (off ? 'Service charge and tax in it come off too.' : charges.totalMinor === price ? `Includes ${chargesText(b.stayRates)}` : `${money(charges.totalMinor)} with ${chargesText(b.stayRates)}`)}><input inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></Field>
    </FormDialog>
  );
}

function ChangeDialog({ b, s, onClose, onDone }: { b: Booking; s: HotelSetup; onClose: () => void; onDone: () => Promise<void> }) {
  const [arrival, setArrival] = useState(b.arrival);
  const [departure, setDeparture] = useState(b.departure);
  const [roomId, setRoom] = useState(b.roomId);
  const [reprice, setReprice] = useState(false);
  const [taken, setTaken] = useState('');
  const ok = !!arrival && departure > arrival;
  const mayPrice = can('hotel.rate.override');
  const { data: free, reload } = useLoad(() => (ok ? api<FreeType[]>('GET', `/hotel/availability?outletId=${b.outletId}&arrival=${b.status === 'in_house' ? s.today : arrival}&departure=${departure > s.today ? departure : addDays(s.today, 1)}`) : Promise.resolve([])), [arrival, departure]);
  const typeOf = (id: string) => s.rooms.find(r => r.id === id)?.roomTypeId;
  useEffect(() => { setReprice(typeOf(roomId) !== b.roomTypeId); }, [roomId]);
  useEffect(() => {
    if (!free || roomId === b.roomId || free.some(t => t.rooms.some(r => r.id === roomId))) return;
    setTaken(s.rooms.find(r => r.id === roomId)?.number ?? ''); setRoom(b.roomId);
  }, [free]);
  // Nights already charged keep their price. Undefined while a price is not known.
  const prices = new Map(free?.find(t => t.roomTypeId === typeOf(roomId))?.nights.map(n => [n.night, n.rateMinor]));
  let price: number | undefined = 0;
  for (let d = arrival; ok && price !== undefined && d < departure; d = addDays(d, 1)) {
    const was = b.nights.find(n => n.night === d), rate = was && (was.charged || !reprice) ? was.rateMinor : prices.get(d);
    price = rate === undefined ? undefined : price + chargesOn(rate, b.stayRates).totalMinor;
  }
  const change = price === undefined ? undefined : price - b.nights.reduce((sum, n) => sum + n.totalMinor, 0);
  return (
    <FormDialog title="Change stay" submit="Save changes" onClose={onClose} disabled={!ok || (arrival === b.arrival && departure === b.departure && roomId === b.roomId)} onSubmit={async () => {
      const was = b.dueMinor;
      const now = await post<Booking>(`/hotel/bookings/${b.id}/change`, { arrival, departure, roomId, reprice }).catch(async e => { await reload(); throw e; });
      await onDone();
      toast(now.dueMinor === was ? 'Stay changed. The price is the same' : `Stay changed. ${money(Math.abs(now.dueMinor - was))} ${now.dueMinor > was ? 'more' : 'less'} to pay`, false, 6000);
    }}>
      <div className="pair"><Field label="Arrives"><input type="date" value={arrival} min={s.today} disabled={b.status === 'in_house'} onChange={e => setArrival(e.target.value)} /></Field><Field label="Leaves"><input data-autofocus type="date" value={departure} min={addDays(arrival || s.today, 1)} onChange={e => setDeparture(e.target.value)} /></Field></div>
      <Field label="Room" hint={taken && `Room ${taken} is taken on some of these nights`}><select value={roomId} onChange={e => { setRoom(e.target.value); setTaken(''); }}><option value={b.roomId}>{b.roomNumber}, {b.roomTypeName} (now)</option>{free?.filter(t => t.rooms.length > 0).map(t => <optgroup key={t.roomTypeId} label={t.name}>{t.rooms.filter(r => r.id !== b.roomId).map(r => <option key={r.id} value={r.id}>{r.number}{!r.clean && ' (needs cleaning)'}</option>)}</optgroup>)}</select></Field>
      {typeOf(roomId) !== b.roomTypeId && mayPrice && <label className="check"><input type="checkbox" checked={reprice} onChange={e => setReprice(e.target.checked)} /> <span>Charge the new room's price. Turn this off to keep the old price.</span></label>}
      {change !== undefined && <p className="amount-due"><span>{change === 0 ? 'The price stays the same' : change > 0 ? 'More to pay' : 'Less to pay'}</span>{change !== 0 && <strong>{money(Math.abs(change))}</strong>}</p>}
      {b.status === 'in_house' && roomId !== b.roomId && <p className="muted">Room {b.roomNumber} will be marked for cleaning.</p>}
    </FormDialog>
  );
}

function CloseDialog({ b, kind, onClose, onDone }: { b: Booking; kind: 'cancel' | 'no-show'; onClose: () => void; onDone: () => Promise<void> }) {
  const paid = 0 - b.balanceMinor, mayPayBack = can('hotel.folio.adjust');
  const [reason, setReason] = useState('');
  const [keep, setKeep] = useState(moneyInput(kind === 'no-show' || !mayPayBack ? paid : 0));
  const [method, setMethod] = useState(lastMethod(b));
  const back = paid - (parseMoney(keep) ?? 0);
  return (
    <FormDialog danger title={kind === 'cancel' ? `Cancel booking #${b.number}?` : 'Guest did not arrive?'} submit={kind === 'cancel' ? 'Cancel booking' : 'Close booking'} dismiss="Keep booking" onClose={onClose} onSubmit={async () => {
      const keepMinor = paid > 0 ? check(parseMoney(keep), 'Enter how much to keep, or 0.') : 0;
      check(keepMinor <= paid, `The guest has only paid ${money(paid)}.`);
      await post(`/hotel/bookings/${b.id}/${kind}`, { keepMinor, reason: check(reason.trim(), 'Say why, so it can be checked later.'), ...(paid > keepMinor && { method }) });
      await onDone(); toast('Booking closed. The room can be sold again');
    }}>
      <p>Room {b.roomNumber} becomes free for these dates. This cannot be undone.</p>
      <Field label="Reason"><input data-autofocus value={reason} maxLength={200} onChange={e => setReason(e.target.value)} placeholder="e.g. plans changed" /></Field>
      {paid > 0 && !mayPayBack && <p>The hotel keeps the {money(paid)} they paid. A manager can still give some of it back later.</p>}
      {paid > 0 && mayPayBack && <Field label="Keep from what they paid" hint={`They paid ${money(paid)}. ${back > 0 ? `${money(back)} goes back to them` : 'Nothing goes back now. What is kept can still be given back later'}`}><input inputMode="decimal" value={keep} onChange={e => setKeep(e.target.value)} /></Field>}
      {paid > 0 && back > 0 && <Method label="Pay back by" value={method} onChange={setMethod} back />}
    </FormDialog>
  );
}

function Bill({ b, hotel, taxNumber }: { b: Booking; hotel: string; taxNumber?: string | null }) {
  const left = leftOf(b), total = left - b.entries.reduce((sum, e) => (e.kind === 'payment' || e.kind === 'refund' ? sum + e.amountMinor : sum), 0);
  return createPortal(
    <article className="receipt" style={{ '--w': '120mm' } as CSSProperties}>
      <h1>{getSession()?.tenantName}</h1>
      <p>{hotel}<br />{b.guest.name}<br />Room {b.roomNumber}, {day(b.arrival)} to {day(b.departure)}<br />Booking #{b.number}{taxNumber && <><br />Tax number {taxNumber}</>}</p>
      <table><tbody>
        {b.entries.filter(e => !e.undone && !e.undoes).map(e => <tr key={e.id}><td>{written(e.description)}</td><td>{e.amountMinor < 0 ? '−' : ''}{money(Math.abs(e.amountMinor))}</td></tr>)}
        {b.toComeMinor > 0 && <tr><td>Nights to come</td><td>{money(b.toComeMinor)}</td></tr>}
        <tr className="sum"><td>Total</td><td>{money(total)}</td></tr>
        {chargesIn(b).length > 0 && <tr><td>Rooms and extras include</td><td /></tr>}
        {chargesIn(b).map(([label, minor]) => <tr key={label}><td>{label}</td><td>{money(minor)}</td></tr>)}
        <tr><td>{left < 0 ? 'To give back' : 'Left to pay'}</td><td>{money(Math.abs(left))}</td></tr>
      </tbody></table>
      {chargesIn(b).length > 0 && b.entries.some(e => e.orderId) && <p>Tax on restaurant orders is on their own receipts.</p>}
      <p>Thank you for staying with us</p>
    </article>, document.body);
}
