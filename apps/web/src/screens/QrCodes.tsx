import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Printer, QrCode as QrIcon, RefreshCw } from 'lucide-react';
import qrcode from 'qrcode-generator';
import { api, can, getSession, post } from '../lib/api';
import { loadOutlets, useLoad, useOutlets } from '../lib/hooks';
import type { Outlet } from '../lib/types';
import { Empty, Field, FormDialog, Loading, Page, Segmented, toast, useAct } from '../ui/ui';

type Mode = Outlet['qrMode'];
interface Code { id: string; code: string; tableId: string | null; table: string | null; area: string | null }
const linkOf = (c: Code) => `${location.origin}/order.html#${c.code}`;
const nameOfCode = (c: Code) => (c.table ? `Table ${c.table}` : 'Counter');

function Qr({ text, label }: { text: string; label: string }) {
  const { n, path } = useMemo(() => {
    const q = qrcode(0, 'M');
    q.addData(text);
    q.make();
    const size = q.getModuleCount();
    let d = '';
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (q.isDark(y, x)) d += `M${x + 4} ${y + 4}h1v1h-1z`;
    return { n: size + 8, path: d };
  }, [text]);
  return <svg className="qr" viewBox={`0 0 ${n} ${n}`} role="img" aria-label={label} shapeRendering="crispEdges"><path fill="#fff" d={`M0 0h${n}v${n}H0z`} /><path fill="#000" d={path} /></svg>;
}

export function QrCodes({ tabs }: { tabs: ReactNode }) {
  const { outlets, outletId } = useOutlets();
  const [picked, setPicked] = useState('');
  const outlet = outletId || (outlets.some(o => o.id === picked) ? picked : outlets[0]?.id ?? '');
  const { data, error, reload } = useLoad(() => (outlet ? api<{ mode: Mode; codes: Code[] }>('GET', `/qr/outlets/${outlet}`) : Promise.resolve({ mode: 'off' as Mode, codes: [] })), [outlet]);
  const [printing, setPrinting] = useState<Code[] | null>(null);
  const [renewing, setRenewing] = useState<Code | null>(null);
  const { busy, act } = useAct();
  const edit = can('menu.item.update');
  useEffect(() => {
    if (!printing) return;
    const off = () => setPrinting(null);
    window.addEventListener('afterprint', off, { once: true });
    window.print();
    return () => window.removeEventListener('afterprint', off);
  }, [printing]);
  const setMode = (mode: Mode) => act(async () => {
    await post(`/qr/outlets/${outlet}`, { mode });
    await Promise.all([reload(), loadOutlets()]);
  }, mode === 'off' ? 'Codes switched off' : 'Codes switched on');
  const about = { off: 'Guests cannot use the codes.', menu: 'Guests scan a code and read your menu. They order with your staff.', order: 'Guests scan a code, choose, and send the order. Nothing reaches the kitchen until you accept it under Orders. They pay you as usual.' };

  if (!outlets.length) return <Page title="Menu">{tabs}<Empty icon={QrIcon} title="No outlet yet">Codes belong to an outlet, so add one first.</Empty></Page>;
  return (
    <Page title="Menu" sub="Let guests order from their own phone" actions={!!data?.codes.length && data.mode !== 'off' && <button onClick={() => setPrinting(data.codes)}><Printer aria-hidden /> Print all</button>}>
      {tabs}
      {!outletId && outlets.length > 1 && <div className="toolbar"><Field label="Outlet"><select value={outlet} onChange={e => setPicked(e.target.value)}>{outlets.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select></Field></div>}
      {!data ? <Loading error={error} retry={reload} /> : <>
        <section className="box qr-mode">
          <h2>What guests can do</h2>
          {edit ? <fieldset disabled={busy}><Segmented label="What guests can do" value={data.mode} options={[['off', 'Nothing'], ['menu', 'See the menu'], ['order', 'Order']]} onChange={m => m !== data.mode && void setMode(m)} /></fieldset> : null}
          <p className="muted">{about[data.mode]}</p>
        </section>
        {data.mode !== 'off' && <>
          <div className="qr-codes">
            {data.codes.map(c => (
              <article key={c.id} className="box">
                <Qr text={linkOf(c)} label={`Code for ${nameOfCode(c)}`} />
                <h3>{nameOfCode(c)}</h3>
                <p className="muted">{c.area ?? (c.table ? '' : 'For takeaway. Guests give their name.')}</p>
                <div className="row-buttons">
                  <a className="button ghost small" href={linkOf(c)} target="_blank" rel="noreferrer">Try it<span className="sr-only"> as a guest, {nameOfCode(c)}</span></a>
                  <button className="ghost small" aria-label={`Print ${nameOfCode(c)}`} onClick={() => setPrinting([c])}><Printer aria-hidden /> Print</button>
                  {edit && <button className="ghost small icon" aria-label={`New code for ${nameOfCode(c)}`} title="New code" onClick={() => setRenewing(c)}><RefreshCw aria-hidden /></button>}
                </div>
              </article>
            ))}
          </div>
          <p className="muted gap">Print the codes from the address your guests will use, because each code holds this address: {location.host}</p>
        </>}
      </>}
      {renewing && <FormDialog danger title={`New code for ${nameOfCode(renewing)}?`} submit="Make a new code" onClose={() => setRenewing(null)} onSubmit={async () => { await post(`/qr/codes/${renewing.id}/renew`); await reload(); toast('New code made. Print it and replace the old one.'); }}>
        <p>Do this if someone is misusing a photo of it. The printed code stops working at once.</p>
      </FormDialog>}
      {printing && createPortal(<div className="qr-sheet">{printing.map(c => (
        <article key={c.id}><h1>{getSession()?.tenantName}</h1><Qr text={linkOf(c)} label="" /><h2>{nameOfCode(c)}</h2><p>{data?.mode === 'order' ? 'Scan to see the menu and order' : 'Scan to see the menu'}</p></article>
      ))}</div>, document.body)}
    </Page>
  );
}
