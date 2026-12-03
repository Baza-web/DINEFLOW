const BASE = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:8080';

export interface Session { token: string; tenantId: string | null; currency?: string; permissions: string[]; modules: string[] }

let session: Session | null = JSON.parse(sessionStorage.getItem('dineflow.session') ?? 'null');

export const getSession = () => session;
export function setSession(s: Session | null) {
  session = s;
  if (s) sessionStorage.setItem('dineflow.session', JSON.stringify(s));
  else sessionStorage.removeItem('dineflow.session');
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, code: string) { super(code); this.status = status; }
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(BASE + path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: session ? { authorization: `Bearer ${session.token}` } : {},
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && session) { setSession(null); location.reload(); }
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'request_failed');
  return data as T;
}

export const can = (perm: string) => !!session?.permissions.includes(perm);
export const hasModule = (module: string) => !!session?.modules.includes(module);

// Prices are integer minor units (1/100 of the currency unit).
export const money = (minor: number) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency: session?.currency ?? 'USD' }).format(minor / 100);
