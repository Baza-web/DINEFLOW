import { Fragment, useState } from 'react';
import { Banknote } from 'lucide-react';
import { api, can, post } from '../lib/api';
import { dateTime, money, moneyInput, parseMoney, plural } from '../lib/format';
import { useLoad, useOnceKey, useOutlets } from '../lib/hooks';
import { useSales } from '../lib/offline';
import type { Outlet, Shift } from '../lib/types';
import { Badge, check, Empty, Field, FormDialog, Loading, Notice, Page, Segmented, Table, toast } from '../ui/ui';

const KINDS: Record<string, string> = { bank: 'Banked', expense: 'Small expense', to_safe: 'Put in the safe', from_safe: 'From the safe', supplier: 'Paid to a supplier', stock: 'Bought stock', guest_payment: 'Hotel guest paid', guest_refund: 'Paid back to hotel guest' };
const variance = (v: number) => (v === 0 ? <Badge tone="ok">Exact</Badge> : <Badge tone={v < 0 ? 'bad' : 'warn'}>{money(Math.abs(v))} {v < 0 ? 'short' : 'over'}</Badge>);

export function Cash() {
  const { outlets, outletId, nameOf } = useOutlets();
  const { data, error, reload } = useLoad(() => api<Shift[]>('GET', '/shifts'), [], 20_000);
  const [opening, setOpening] = useState<Outlet | null>(null);
  const [closing, setClosing] = useState<Shift | null>(null);
  const [moving, setMoving] = useState<Shift | null>(null);
  if (!data) return <Page title="Cash drawer"><Loading error={error} retry={reload} /></Page>;
  const manage = can('pos.shift.manage');
  const closed = data.filter(s => s.closedAt && (!outletId || s.outletId === outletId));
  return (
    <Page title="Cash drawer" sub="Count the drawer at the start and end of each shift. Cash taken while it is open is tracked for you.">
      {!outlets.length && <Empty icon={Banknote} title="No outlets to show">{can('org.outlet.view') ? 'Add an outlet first. Each one has its own drawer.' : 'Ask the account owner to add “See outlets” to your role.'}</Empty>}
      <div className="cards">
        {outlets.filter(o => !outletId || o.id === outletId).map(o => {
          const s = data.find(x => x.outletId === o.id && !x.closedAt);
          return (
            <section className="card" key={o.id}>
              <header className="card-head"><h2>{o.name}</h2><Badge tone={s ? 'ok' : 'neutral'}>{s ? 'Open' : 'Closed'}</Badge></header>
              {s ? <>
                <dl className="totals"><dt className="big">Should hold</dt><dd className="big">{money(s.expectedMinor)}</dd><dt>Started with</dt><dd>{money(s.openingFloatMinor)}</dd><dt>Cash sales, less refunds</dt><dd>{money(s.expectedMinor - s.openingFloatMinor - s.movements.reduce((t, m) => t + m.amountMinor, 0))}</dd>
                  {s.movements.map((m, i) => <Fragment key={i}><dt>{KINDS[m.kind]}: {m.reason}</dt><dd>{m.amountMinor < 0 ? '−' : '+'}{money(Math.abs(m.amountMinor))}</dd></Fragment>)}
                </dl>
                <p className="muted">Opened by {s.openedBy}, {dateTime(s.openedAt)}</p>
                {manage && <div className="row-buttons"><button onClick={() => setClosing(s)}>Count and close</button><button className="ghost" onClick={() => setMoving(s)}>Put in or take out</button></div>}
              </> : <>
                <p className="muted">Cash sales still work while the drawer is closed, but they are not checked against a count.</p>
                {manage && <button onClick={() => setOpening(o)}>Open drawer</button>}
              </>}
            </section>
          );
        })}
      </div>
      <h2 className="gap">Past shifts</h2>
      {closed.length === 0 ? <Empty icon={Banknote} title="No closed shifts yet">Each count is kept here with any difference.</Empty> : (
        <Table caption="Past shifts" rows={closed} rowKey={s => s.id} cols={[
          { head: 'Closed', cell: s => dateTime(s.closedAt!) }, { head: 'Outlet', cell: s => nameOf(s.outletId) }, { head: 'Closed by', cell: s => <span className="clip" title={s.closedBy ?? undefined}>{s.closedBy}</span> },
          { head: 'Expected', num: true, cell: s => <>{money(s.expectedMinor)}{s.lateMinor > 0 && <small>{money(s.lateMinor)} added after the count</small>}</> }, { head: 'Counted', num: true, cell: s => money(s.countedMinor!) },
          { head: 'Difference', cell: s => variance(s.varianceMinor!) }, { head: 'Banked', num: true, cell: s => (s.bankedMinor ? money(s.bankedMinor) : '–') }, { head: 'Note', cell: s => { const n = [s.openingNote, s.note].filter(Boolean).join('. '); return n ? <span className="clip" title={n}>{n}</span> : '–'; } },
        ]} />
      )}
      {moving && <MoveDialog shift={moving} onClose={() => setMoving(null)} onDone={reload} />}
      {opening && <OpenDialog outlet={opening} last={data.filter(s => s.outletId === opening.id && s.closedAt).sort((a, b) => b.closedAt! - a.closedAt!)[0]} onClose={() => setOpening(null)} onDone={reload} />}
      {closing && <CloseDialog shift={closing} onClose={() => setClosing(null)} onDone={reload} />}
    </Page>
  );
}

function OpenDialog({ outlet, last, onClose, onDone }: { outlet: Outlet; last?: Shift; onClose: () => void; onDone: () => Promise<void> }) {
  const left = last && last.countedMinor! - (last.bankedMinor ?? 0);
  const [amount, setAmount] = useState(left === undefined ? '' : moneyInput(left));
  const [note, setNote] = useState('');
  const minor = parseMoney(amount);
  const differs = left !== undefined && minor !== undefined && minor !== left;
  return (
    <FormDialog title={`Open the drawer at ${outlet.name}`} submit="Open drawer" onClose={onClose} onSubmit={async () => {
      await post('/shifts', { outletId: outlet.id, openingFloatMinor: check(parseMoney(amount), 'Enter the cash in the drawer, for example 5000.00. Enter 0 if it is empty.'), note: differs ? check(note.trim(), `Last time ${money(left)} was left in the drawer. Say why it is different now.`) : undefined });
      await onDone(); toast('Cash drawer opened');
    }}>
      <Field label="Cash in the drawer now" hint={left === undefined ? 'The change you start the shift with' : `${money(left)} was left in it last time`}><input data-autofocus inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></Field>
      {differs && <Field label="Why is it different?"><input value={note} maxLength={200} onChange={e => setNote(e.target.value)} placeholder="e.g. took 1,000 for change" /></Field>}
    </FormDialog>
  );
}

function CloseDialog({ shift, onClose, onDone }: { shift: Shift; onClose: () => void; onDone: () => Promise<void> }) {
  const [amount, setAmount] = useState('');
  const [banked, setBanked] = useState('');
  const unsent = useSales().filter(s => s.view.outletId === shift.outletId).length;
  const [note, setNote] = useState('');
  return (
    <FormDialog title="Count and close" submit="Close drawer" onClose={onClose} onSubmit={async () => {
      const countedMinor = check(parseMoney(amount), 'Enter the cash you counted, for example 12500.00.');
      const bankedMinor = banked.trim() ? check(parseMoney(banked), 'Enter the amount going to the bank, for example 10000.00.') : 0;
      check(bankedMinor <= countedMinor, 'You cannot bank more than you counted.');
      const s = await post<Shift>(`/shifts/${shift.id}/close`, { countedMinor, bankedMinor, note: note.trim() || undefined });
      await onDone();
      const v = s.varianceMinor!;
      toast(v === 0 ? 'Drawer closed. The count was exact' : `Drawer closed, ${money(Math.abs(v))} ${v < 0 ? 'short' : 'over'}`);
    }}>
      {unsent > 0 && <Notice tone="info">{plural(unsent, 'order')} on this device not sent yet. Wait until {unsent === 1 ? 'it is' : 'they are'} sent, or the drawer will seem to hold too much.</Notice>}
      <p>Count all the cash in the drawer, including the change you started with. You will see any difference after closing.</p>
      <Field label="Cash counted"><input data-autofocus inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></Field>
      <Field label="Going to the bank (optional)" hint="The rest stays in the drawer for next time"><input inputMode="decimal" value={banked} onChange={e => setBanked(e.target.value)} /></Field>
      <Field label="Note (optional)"><input value={note} maxLength={200} onChange={e => setNote(e.target.value)} /></Field>
    </FormDialog>
  );
}

function MoveDialog({ shift, onClose, onDone }: { shift: Shift; onClose: () => void; onDone: () => Promise<void> }) {
  const [kind, setKind] = useState('expense');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const once = useOnceKey(JSON.stringify([shift.id, kind, amount, reason]));
  return (
    <FormDialog title="Put in or take out cash" submit="Record" onClose={onClose} onSubmit={async () => {
      const amountMinor = check(parseMoney(amount) || undefined, 'Enter an amount, for example 500.00.');
      await post(`/shifts/${shift.id}/cash`, { idempotencyKey: once.key(), kind, amountMinor, reason: reason.trim() || check(kind !== 'expense' && KINDS[kind], 'Say what it was spent on.') });
      once.done(); await onDone(); toast('Cash recorded');
    }}>
      <Segmented label="What for" value={kind} onChange={setKind} options={[['expense', 'Small expense'], ['bank', 'To the bank'], ['to_safe', 'To the safe'], ['from_safe', 'From the safe']]} />
      <Field label="Amount"><input data-autofocus inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></Field>
      <Field label={kind === 'expense' ? 'Spent on' : 'Note (optional)'}><input value={reason} maxLength={200} onChange={e => setReason(e.target.value)} placeholder={kind === 'expense' ? 'e.g. gas cylinder' : undefined} /></Field>
      <p className="muted">{kind === 'expense' ? 'Recorded as an operating expense.' : kind === 'bank' ? 'Moves it from cash to bank in your accounts.' : 'It still counts as your cash, just not in the drawer.'} Paying a supplier? Do that from their invoice.</p>
    </FormDialog>
  );
}
