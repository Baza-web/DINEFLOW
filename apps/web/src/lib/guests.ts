// Orders that guests sent from their own phones and nobody has answered yet.
import { useEffect, useSyncExternalStore } from 'react';
import type { AskedLine } from '../ui/dish';
import { api, can } from './api';
import { chosenOutlet, useOutlets } from './hooks';

export interface GuestOrder { id: string; outletId: string; tableLabel: string | null; guestName: string | null; note: string | null; lines: AskedLine[]; subtotalMinor: number; totalMinor: number; createdAt: number }
let list: GuestOrder[] = [];
let run = 0;
const listeners = new Set<() => void>();
const set = (l: GuestOrder[]) => { list = l; listeners.forEach(f => f()); };
const mayAnswer = () => can('pos.order.view') && can('pos.order.create');

let audio: AudioContext | undefined;
// Browsers keep a page silent until someone has touched it.
function wake() { try { audio ??= new AudioContext(); void audio.resume(); } catch { /* no sound here */ } }
function ring() {
  wake();
  if (!audio) return;
  try {
    for (const [i, hz] of [880, 1175].entries()) {
      const o = audio.createOscillator(), g = audio.createGain(), at = audio.currentTime + i * .16;
      o.frequency.value = hz;
      g.gain.setValueAtTime(.18, at);
      g.gain.exponentialRampToValueAtTime(.001, at + .3);
      o.connect(g).connect(audio.destination);
      o.start(at);
      o.stop(at + .3);
    }
  } catch { /* the notice on screen has to do */ }
}

export async function loadGuests(quiet = false) {
  const mine = ++run;
  const now = await api<GuestOrder[]>('GET', '/qr/orders');
  if (mine !== run) return;
  const here = chosenOutlet();
  const isNew = now.some(o => (!here || o.outletId === here) && !list.some(x => x.id === o.id));
  set(now);
  if (isNew && !quiet) ring();
}
// Goes on while the page is hidden, because the ring is what brings someone back to it.
export function useGuestPolling() {
  useEffect(() => {
    if (!mayAnswer()) return;
    let busy = false; // a slow answer must be allowed to arrive
    const tick = () => {
      if (busy) return;
      busy = true;
      loadGuests().catch(() => { /* the notice about the connection says so */ }).finally(() => { busy = false; });
    };
    window.addEventListener('pointerdown', wake, { once: true });
    tick();
    const t = setInterval(tick, 6000);
    return () => { clearInterval(t); window.removeEventListener('pointerdown', wake); run++; set([]); };
  }, []);
}
export function useGuests() {
  const all = useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l); }, () => list);
  const { outletId } = useOutlets();
  return outletId ? all.filter(o => o.outletId === outletId) : all;
}
