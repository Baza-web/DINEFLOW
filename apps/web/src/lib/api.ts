import { useSyncExternalStore } from 'react';

const BASE = ((import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:8080').replace(/\/$/, '');
const KEY = 'dineflow.session';
const RENEW_AFTER_MS = 5 * 60_000;

export interface Session {
  token: string; userId: string; tenantId: string | null; tenantName?: string; email: string; plan?: string;
  timezone?: string; currency?: string; permissions: string[]; modules: string[];
}

let session: Session | null = read();
let renewedAt = 0;
let endedByServer = false;
const listeners = new Set<() => void>();

// Kept in localStorage only when the person asked to stay signed in on this device.
function read(): Session | null {
  try { return JSON.parse(sessionStorage.getItem(KEY) ?? localStorage.getItem(KEY) ?? 'null'); } catch { return null; }
}

export const getSession = () => session;
export function setSession(s: Session | null, opts: { ended?: boolean; keep?: boolean } = {}) {
  session = s;
  endedByServer = !!opts.ended;
  renewedAt = Date.now();
  try {
    const store = opts.keep ?? localStorage.getItem(KEY) !== null ? localStorage : sessionStorage;
    sessionStorage.removeItem(KEY); localStorage.removeItem(KEY);
    if (s) store.setItem(KEY, JSON.stringify(s));
  } catch { /* private window: stay signed in for this page only */ }
  listeners.forEach(l => l());
}
export const useSession = () => useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l); }, getSession);
export const sessionWasEnded = () => endedByServer;

// True while the server cannot be reached, so figures left on screen can be marked as old.
let cutOff = false;
const cutOffListeners = new Set<() => void>();
function setCutOff(v: boolean) { if (v !== cutOff) { cutOff = v; cutOffListeners.forEach(l => l()); } }
export const useCutOff = () => useSyncExternalStore(l => { cutOffListeners.add(l); return () => cutOffListeners.delete(l); }, () => cutOff);

export class ApiError extends Error {
  status: number;
  constructor(status: number, code: string) { super(code); this.status = status; }
}

export const isCutOff = () => cutOff;
// No answer came, so nobody knows whether the request arrived.
export const lostConnection = (e: unknown) => e instanceof TypeError || (e instanceof DOMException && e.name === 'TimeoutError') || (e instanceof ApiError && e.status >= 502);

// The server's time, from its last answer: the clock of a till can be hours out, and may be put right
// between a sale and its sending.
const CLOCK = 'dineflow.clock';
let ahead = 0;
try { ahead = Number(localStorage.getItem(CLOCK)) || 0; } catch { /* then this device's own clock */ }
export const serverNow = () => Math.round(Date.now() + ahead);
function setClock(date: string | null) {
  const off = Date.parse(date ?? '') - Date.now();
  if (!Number.isFinite(off) || Math.abs(off - ahead) < 3000) return;
  ahead = off;
  try { localStorage.setItem(CLOCK, String(off)); } catch { /* kept for this page */ }
}

export async function api<T = unknown>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
  const sentWith = session?.token;
  const res = await fetch(BASE + path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: sentWith ? { authorization: `Bearer ${sentWith}` } : {},
    signal: AbortSignal.timeout(timeoutMs),
  }).catch(e => { setCutOff(true); throw e; });
  setCutOff(res.status >= 502);
  if (res.status < 502) setClock(res.headers.get('date'));
  const data = await res.json().catch(e => {
    if (!res.ok) return {};
    // The answer was cut off half way, which is no answer.
    setCutOff(true);
    throw e instanceof DOMException && e.name === 'TimeoutError' ? e : new TypeError('Incomplete answer');
  });
  // A reply to an old token says nothing about the session that has since replaced it.
  if (res.status === 401 && sentWith && session?.token === sentWith) setSession(null, { ended: true });
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'request_failed');
  return data as T;
}

export const post = <T = unknown>(path: string, body: unknown = {}, timeoutMs?: number) => api<T>('POST', path, body, timeoutMs);

// Renewing keeps an app in use signed in and picks up changed permissions.
export async function renewSession(force = false) {
  if (!session || (!force && Date.now() - renewedAt < RENEW_AFTER_MS)) return;
  renewedAt = Date.now();
  const before = session.token;
  try {
    const next = await post<Session>('/auth/refresh');
    if (session?.token === before) setSession(next);
  } catch { renewedAt = 0; /* offline: try again on the next tick; a 401 has already signed out */ }
}

export const can = (perm: string) => !!session?.permissions.includes(perm);
export const hasModule = (module: string) => !!session?.modules.includes(module);
