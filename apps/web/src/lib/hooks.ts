import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type DependencyList } from 'react';
import { can, getSession } from './api';
import { errorText } from './format';
import { withCopy } from './offline';
import type { Outlet } from './types';

// Loads on mount and whenever deps change, keeping the last data on screen meanwhile. With
// `pollMs` it repeats, but only while the page is visible.
export function useLoad<T>(load: () => Promise<T>, deps: DependencyList, pollMs?: number) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const latest = useRef(0);
  const loadedBy = useRef<unknown>(undefined);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const fn = useCallback(load, deps);
  const reload = useCallback(async () => {
    const run = ++latest.current;
    try {
      const d = await fn();
      if (run === latest.current) { loadedBy.current = fn; setData(d); setError(undefined); }
    } catch (e) {
      if (run !== latest.current) return;
      setError(errorText(e));
      // What is on screen answers an earlier question (another outlet or period), so it must go.
      if (loadedBy.current !== fn) setData(undefined);
    }
  }, [fn]);
  useEffect(() => {
    void reload();
    if (!pollMs) return () => { latest.current++; };
    const tick = () => { if (!document.hidden) void reload(); };
    const t = setInterval(tick, pollMs);
    document.addEventListener('visibilitychange', tick);
    return () => { latest.current++; clearInterval(t); document.removeEventListener('visibilitychange', tick); };
  }, [reload, pollMs]);
  return { data, error, reload };
}

// One key per distinct request, so pressing a button again after a dropped connection can
// never record the same order or payment twice. Keys outlive the form for a few minutes, because
// closing it and typing the same thing again is also a retry.
const KEY_LIFE_MS = 10 * 60_000;
const keys = new Map<string, { key: string; until: number }>();
export function onceKey(payload: string) {
  const known = keys.get(payload);
  if (known && known.until > Date.now()) return known.key;
  const key = crypto.randomUUID();
  keys.set(payload, { key, until: Date.now() + KEY_LIFE_MS });
  return key;
}
export const useOnceKey = (payload: string) => ({ key: () => onceKey(payload), done: () => { keys.delete(payload); } });

// ---------- Address bar: #/screen/part?query ----------
const onHash = (l: () => void) => { window.addEventListener('hashchange', l); return () => window.removeEventListener('hashchange', l); };
export function useRoute() {
  const hash = useSyncExternalStore(onHash, () => location.hash);
  const [path = '', query = ''] = hash.replace(/^#\/?/, '').split('?');
  return { parts: path.split('/').filter(Boolean), query: new URLSearchParams(query) };
}
export const go = (path: string) => { location.hash = `#/${path}`; };
// For closing something: Back then leaves the screen instead of opening it again.
export const goBackTo = (path: string) => { location.replace(`#/${path}`); };

// ---------- Chosen outlet: '' means all of them ----------
const OUTLET_KEY = 'dineflow.outlet';
const outletListeners = new Set<() => void>();
let chosen = (() => { try { return localStorage.getItem(OUTLET_KEY) ?? ''; } catch { return ''; } })();
export function chooseOutlet(id: string) {
  chosen = id;
  try { localStorage.setItem(OUTLET_KEY, id); } catch { /* remembered for this page only */ }
  outletListeners.forEach(l => l());
}
let known: Outlet[] = [];
export const chosenOutlet = () => (known.some(o => o.id === chosen) ? chosen : '');
let knownTo: string | undefined;
export async function loadOutlets() {
  // The last person's outlets must not show, even for a moment, to the next.
  if (knownTo !== getSession()?.userId) { knownTo = getSession()?.userId; known = []; outletListeners.forEach(l => l()); }
  known = can('org.outlet.view') ? await withCopy<Outlet[]>('outlets', '/outlets') : [];
  outletListeners.forEach(l => l());
}
const onOutlets = (l: () => void) => { outletListeners.add(l); return () => outletListeners.delete(l); };
export function useOutlets() {
  const outlets = useSyncExternalStore(onOutlets, () => known);
  const saved = useSyncExternalStore(onOutlets, () => chosen);
  // A choice left over from another account does not exist here.
  const outletId = outlets.some(o => o.id === saved) ? saved : '';
  return { outlets, outletId, nameOf: (id: string) => outlets.find(o => o.id === id)?.name ?? 'Unknown outlet' };
}

export function useNow(everyMs: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), everyMs); return () => clearInterval(t); }, [everyMs]);
  return now;
}
