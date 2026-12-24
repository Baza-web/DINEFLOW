// One scanner for every code: the camera, a hand scanner that types, or a number typed in.
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, can, hasModule } from '../lib/api';
import { errorText } from '../lib/format';
import { chooseOutlet, go } from '../lib/hooks';
import type { Order } from '../lib/types';
import { Dialog, Field, Notice } from '../ui/ui';
import { useStartOrder } from './Pos';

interface Found {
  kind: 'table' | 'counter' | 'room' | 'order' | 'booking' | 'reservation'; outletId: string; id: string | null; date: string | null;
  table: string | null; reservationId: string | null; seatedName: string | null; roomId: string | null; room: string | null; bookingId: string | null;
}
const CODE = /^[A-HJ-NP-Z2-9]{12}$/;
const NOT_OURS = 'That is not one of your codes. Scan a code printed from DINEFLOW, or type an order number.';
const NO_RIGHT = 'Your role does not include that.';

// A link into this app (shelf labels), one of our codes (alone or in a guest link), or an order number.
function read(raw: string): { path: string } | { code: string } | { number: string } | null {
  const text = raw.trim();
  if (/^#?\d{1,9}$/.test(text)) return { number: text.replace('#', '') };
  let code = text;
  try {
    const u = new URL(text);
    if (u.hash.startsWith('#/')) return /^#\/[\w\-/?=&.]*$/.test(u.hash) ? { path: u.hash.slice(2) } : null;
    code = u.hash.slice(1);
  } catch { /* not a link: a code read or typed on its own */ }
  code = code.toUpperCase().replace(/[\s-]/g, '');
  return CODE.test(code) ? { code } : null;
}

// `open` answers with a sentence when there is nothing to open. `ask` has to be shown by the caller.
export function useScan() {
  const { start, ask } = useStartOrder();
  const open = async (raw: string): Promise<string | null> => {
    const what = read(raw);
    if (!what) return NOT_OURS;
    if ('path' in what) { go(what.path); return null; }
    if ('number' in what) {
      if (!can('pos.order.view')) return NO_RIGHT;
      const [o] = await api<Order[]>('GET', `/orders?number=${what.number}`);
      if (!o) return `There is no order #${what.number}.`;
      go(`orders/all/${o.id}`);
      return null;
    }
    const f = await api<Found>('GET', `/scan/${what.code}`).catch(e => { if (e instanceof ApiError && e.status === 404) return null; throw e; });
    if (!f) return 'This code is not in use here. It may be an old one, or belong to another business.';
    const rooms = hasModule('hotel') && can('hotel.booking.view');
    if (f.kind === 'order') { if (!can('pos.order.view')) return NO_RIGHT; go(`orders/all/${f.id}`); return null; }
    if (f.kind === 'booking') { if (!rooms) return NO_RIGHT; chooseOutlet(f.outletId); go(`rooms/today/${f.id}`); return null; }
    if (f.kind === 'reservation') { if (!hasModule('dining') || !can('dining.reservation.view')) return NO_RIGHT; chooseOutlet(f.outletId); go(`tables/bookings/${f.id}?day=${f.date}`); return null; }
    if (f.kind === 'room') {
      if (!rooms && !(hasModule('hotel') && can('hotel.housekeeping.update'))) return NO_RIGHT;
      chooseOutlet(f.outletId);
      // The front desk wants the guest, housekeeping the room.
      go(rooms && f.bookingId ? `rooms/today/${f.bookingId}` : `rooms/cleaning/room/${f.roomId}`);
      return null;
    }
    if (!can('pos.order.create') || !can('menu.item.view')) return NO_RIGHT;
    if (f.kind === 'counter') { chooseOutlet(f.outletId); go('pos'); return null; }
    start({ outletId: f.outletId, table: f.table!, ...(f.reservationId && { seated: { reservationId: f.reservationId, outletId: f.outletId, table: f.table!, name: f.seatedName ?? '' } }) });
    return null;
  };
  return { open, ask };
}

// A hand scanner types what it reads, far faster than anyone can, and ends with Enter. That is caught
// wherever the person is, unless they are in a field, which then simply receives it.
export function useHandScanner(onScan: (text: string) => void) {
  const latest = useRef(onScan);
  latest.current = onScan;
  useEffect(() => {
    let text = '', at = 0;
    const key = (e: KeyboardEvent) => {
      const now = performance.now();
      if (now - at > 60) text = '';
      at = now;
      if (e.key === 'Enter') {
        const el = document.activeElement;
        const typing = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
        if (text.length >= 8 && !typing) { e.preventDefault(); e.stopPropagation(); latest.current(text); }
        text = '';
      } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) text += e.key;
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, []);
}

type Reader = (v: HTMLVideoElement) => Promise<string | null>;
// The browser's own reader where there is one (Android, Chrome); otherwise one that is fetched only now.
async function reader(): Promise<Reader> {
  const Native = (window as unknown as { BarcodeDetector?: { new(o: { formats: string[] }): { detect(v: HTMLVideoElement): Promise<{ rawValue: string }[]> }; getSupportedFormats(): Promise<string[]> } }).BarcodeDetector;
  if (Native && (await Native.getSupportedFormats().catch(() => [] as string[])).includes('qr_code')) {
    const d = new Native({ formats: ['qr_code'] });
    return async v => (await d.detect(v))[0]?.rawValue ?? null;
  }
  const { default: jsQR } = await import('jsqr');
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  return async v => {
    const w = Math.min(640, v.videoWidth), h = Math.round(v.videoHeight * w / v.videoWidth);
    if (!w || !h) return null;
    canvas.width = w;
    canvas.height = h;
    ctx.drawImage(v, 0, 0, w, h);
    return jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' })?.data || null;
  };
}

export function Scanner({ open, onClose }: { open: (raw: string) => Promise<string | null>; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [camera, setCamera] = useState<'starting' | 'on' | 'none' | 'blocked'>('starting');
  const [text, setText] = useState('');
  const [problem, setProblem] = useState('');
  const busy = useRef(false), last = useRef('');
  const found = async (raw: string, typed = false) => {
    // The camera reads the same code many times a second.
    if (busy.current || (!typed && raw === last.current)) return;
    busy.current = true;
    last.current = raw;
    setTimeout(() => { if (last.current === raw) last.current = ''; }, 4000);
    try {
      const said = await open(raw);
      if (said === null) onClose(); else setProblem(said);
    } catch (e) { setProblem(errorText(e)); } finally { busy.current = false; }
  };
  const see = useRef(found);
  see.current = found;

  useEffect(() => {
    let stop = false, stream: MediaStream | undefined, timer: ReturnType<typeof setTimeout>;
    void (async () => {
      if (!navigator.mediaDevices?.getUserMedia) { setCamera('none'); return; }
      try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }); } catch (e) { if (!stop) setCamera((e as Error).name === 'NotAllowedError' ? 'blocked' : 'none'); return; }
      const v = video.current;
      if (stop || !v) { stream.getTracks().forEach(t => t.stop()); return; }
      v.srcObject = stream;
      await v.play().catch(() => { /* shown as soon as the browser allows */ });
      setCamera('on');
      const look = await reader().catch(() => null);
      const tick = async () => {
        if (stop || !look) return;
        const seen = v.readyState >= 2 ? await look(v).catch(() => null) : null;
        if (seen && !stop) void see.current(seen);
        timer = setTimeout(tick, 180);
      };
      void tick();
    })();
    return () => { stop = true; clearTimeout(timer); stream?.getTracks().forEach(t => t.stop()); };
  }, []);

  return (
    <Dialog title="Scan a code" onClose={onClose}>
      <div className="form-body scan">
        {(camera === 'starting' || camera === 'on') && <div className="scan-view"><video ref={video} muted playsInline aria-label="Camera" /></div>}
        {camera === 'blocked' && <Notice tone="info">The camera is blocked for this page. Allow it in your browser’s settings, or type the code below.</Notice>}
        {camera === 'none' && <p className="muted">No camera on this device. Use a hand scanner, or type below.</p>}
        <div role="alert">{problem && <Notice>{problem}</Notice>}</div>
        <form className="scan-type" onSubmit={e => { e.preventDefault(); if (text.trim()) void found(text, true); }}>
          <Field label="Or type an order number or a code"><input value={text} autoComplete="off" autoCapitalize="characters" spellCheck={false} onChange={e => { setText(e.target.value); setProblem(''); }} /></Field>
          <button className="ghost">Open</button>
        </form>
        <p className="muted">Works with receipts, table and room codes, bookings, reservations and shelf labels.</p>
      </div>
    </Dialog>
  );
}
