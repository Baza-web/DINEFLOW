// Orders that guests sent from their own phones and nobody has answered yet.
import { useEffect, useSyncExternalStore } from 'react';
import type { AskedLine } from '../ui/dish';
import { api, can, hasModule } from './api';
import { chosenOutlet, useOutlets } from './hooks';

export interface GuestOrder { id: string; outletId: string; tableLabel: string | null; room: boolean; guestName: string | null; note: string | null; lines: AskedLine[]; subtotalMinor: number; totalMinor: number; createdAt: number }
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
    const jobs = [...(mayAnswer() ? [loadGuests] : []), ...(maySeeAsks() ? [loadAsks] : [])];
    if (!jobs.length) return;
    let busy = false; // a slow answer must be allowed to arrive
    const tick = () => {
      if (busy) return;
      busy = true;
      Promise.all(jobs.map(j => j())).catch(() => { /* the notice about the connection says so */ }).finally(() => { busy = false; });
    };
    window.addEventListener('pointerdown', wake, { once: true });
    tick();
    const t = setInterval(tick, 6000);
    return () => { clearInterval(t); window.removeEventListener('pointerdown', wake); run++; set([]); askRun++; setAsks([]); };
  }, []);
}
export function useGuests() {
  const all = useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l); }, () => list);
  const { outletId } = useOutlets();
  return outletId ? all.filter(o => o.outletId === outletId) : all;
}

// What guests staying in a room have asked housekeeping or reception for.
export interface RoomAsk { id: string; outletId: string; roomId: string; room: string; bookingId: string; guestName: string; kind: 'clean' | 'towels' | 'toiletries' | 'water' | 'luggage' | 'other'; note: string | null; createdAt: number }
export const ASK_NAMES: Record<RoomAsk['kind'], string> = { clean: 'Clean the room', towels: 'Fresh towels', toiletries: 'Soap and shampoo', water: 'Drinking water', luggage: 'Help with luggage', other: 'Something else' };
let asks: RoomAsk[] = [];
let askRun = 0;
const askListeners = new Set<() => void>();
const setAsks = (l: RoomAsk[]) => { asks = l; askListeners.forEach(f => f()); };
const maySeeAsks = () => hasModule('hotel') && (can('hotel.booking.view') || can('hotel.housekeeping.update'));
export async function loadAsks(quiet = false) {
  const mine = ++askRun;
  const now = await api<RoomAsk[]>('GET', '/qr/requests');
  if (mine !== askRun) return;
  const isNew = now.some(a => !asks.some(x => x.id === a.id));
  setAsks(now);
  if (isNew && !quiet) ring();
}
export const useAsks = () => useSyncExternalStore(l => { askListeners.add(l); return () => askListeners.delete(l); }, () => asks);
