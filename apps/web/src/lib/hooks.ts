import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type DependencyList } from 'react';
import { api, can } from './api';
import { errorText } from './format';
import type { Outlet } from './types';

// Loads on mount and whenever deps change, keeping the last data on screen meanwhile. With
// `pollMs` it repeats, but only while the page is visible.
export function useLoad<T>(load: () => Promise<T>, deps: DependencyList, pollMs?: number) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const latest = useRef(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const fn = useCallback(load, deps);
  const reload = useCallback(async () => {
    const run = ++latest.current;
    try {
      const d = await fn();
      if (run === latest.current) { setData(d); setError(undefined); }
    } catch (e) {
      if (run === latest.current) setError(errorText(e));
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
// never record the same order or payment twice.
export function useOnceKey(payload: string) {
  const ref = useRef({ payload: '', key: '' });
  return {
    key: () => {
      if (!ref.current.key || ref.current.payload !== payload) ref.current = { payload, key: crypto.randomUUID() };
      return ref.current.key;
    },
    done: () => { ref.current = { payload: '', key: '' }; },
  };
}

// ---------- Address bar: #/screen/part?query ----------
const onHash = (l: () => void) => { window.addEventListener('hashchange', l); return () => window.removeEventListener('hashchange', l); };
export function useRoute() {
  const hash = useSyncExternalStore(onHash, () => location.hash);
  const [path = '', query = ''] = hash.replace(/^#\/?/, '').split('?');
  return { parts: path.split('/').filter(Boolean), query: new URLSearchParams(query) };
}
export const go = (path: string) => { location.hash = `#/${path}`; };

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
export async function loadOutlets() {
  known = can('org.outlet.view') ? await api<Outlet[]>('GET', '/outlets') : [];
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
