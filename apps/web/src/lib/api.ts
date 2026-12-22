import { useSyncExternalStore } from 'react';

const BASE = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:8080';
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

function read(): Session | null {
  try { return JSON.parse(sessionStorage.getItem(KEY) ?? 'null'); } catch { return null; }
}

export const getSession = () => session;
export function setSession(s: Session | null, opts: { ended?: boolean } = {}) {
  session = s;
  endedByServer = !!opts.ended;
  renewedAt = Date.now();
  try { if (s) sessionStorage.setItem(KEY, JSON.stringify(s)); else sessionStorage.removeItem(KEY); } catch { /* private window: stay signed in for this page only */ }
  listeners.forEach(l => l());
}
export const useSession = () => useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l); }, getSession);
export const sessionWasEnded = () => endedByServer;

export class ApiError extends Error {
  status: number;
  constructor(status: number, code: string) { super(code); this.status = status; }
}

export async function api<T = unknown>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const sentWith = session?.token;
  const res = await fetch(BASE + path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: sentWith ? { authorization: `Bearer ${sentWith}` } : {},
  });
  const data = await res.json().catch(() => ({}));
  // A reply to an old token says nothing about the session that has since replaced it.
  if (res.status === 401 && sentWith && session?.token === sentWith) setSession(null, { ended: true });
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'request_failed');
  return data as T;
}

export const post = <T = unknown>(path: string, body: unknown = {}) => api<T>('POST', path, body);

// Access tokens last 15 minutes; renewing also picks up changed permissions.
export async function renewSession(force = false) {
  if (!session || (!force && Date.now() - renewedAt < RENEW_AFTER_MS)) return;
  renewedAt = Date.now();
  const before = session.token;
  try {
    const next = await post<Session>('/auth/refresh');
    if (session?.token === before) setSession(next);
  } catch { /* offline: try again on the next tick; a 401 has already signed out */ }
}

export const can = (perm: string) => !!session?.permissions.includes(perm);
export const hasModule = (module: string) => !!session?.modules.includes(module);
