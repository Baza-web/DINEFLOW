// Orders taken while the server cannot be reached. Each one is kept on this device until the server
// has it. Sending the same one twice is harmless: the server knows each order and payment by its key.
import { useSyncExternalStore } from 'react';
import { api, ApiError, can, getSession, lostConnection, post, serverNow } from './api';
import type { Order, OrderLine } from './types';

export interface TakenPayment { key: string; method: 'cash' | 'card'; amountMinor: number; at: number }
export interface SentOrder { id: string; number: number }
export interface Sale {
  key: string; tenantId: string; ref: string; soldAt: number; menuId: string;
  body: object;
  // As the customer was told, for the list and the printed receipt.
  view: { outletId: string; type: string; tableLabel: string | null; note: string | null; lines: OrderLine[] } & Pick<Order, 'subtotalMinor' | 'discountMinor' | 'discountReason' | 'totalMinor' | 'serviceBp' | 'serviceMinor' | 'taxes' | 'taxIncluded'>;
  payment?: TakenPayment; handedOver?: boolean;
  order?: SentOrder; // the server has the order, but not yet all that belongs to it
  problem?: string;
}

const PREFIX = 'dineflow.sale.', SENT = 'dineflow.sent';
const listeners = new Set<() => void>();
let list: Sale[] = [];
function reread() {
  const found: Sale[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const name = localStorage.key(i)!;
      if (name.startsWith(PREFIX)) try { found.push(JSON.parse(localStorage.getItem(name)!)); } catch { /* not ours */ }
    }
  } catch { /* storage is blocked: there is nothing kept */ }
  list = found.sort((a, b) => a.soldAt - b.soldAt);
  listeners.forEach(l => l());
}
window.addEventListener('storage', e => { if (!e.key || e.key === SENT || e.key.startsWith(PREFIX)) reread(); });
reread();

const read = (key: string): Sale | undefined => { try { return JSON.parse(localStorage.getItem(PREFIX + key) ?? 'null') ?? undefined; } catch { return undefined; } };
function write(sale: Sale) {
  try { localStorage.setItem(PREFIX + sale.key, JSON.stringify(sale)); } catch { throw new Error('This device could not save the order, so it was not taken. Free some space, or leave private browsing, and try again.'); }
  reread();
}
function forget(key: string) { localStorage.removeItem(PREFIX + key); reread(); }

// A short name the customer can be called by, different on each device: KT-7.
function nextRef() {
  const LETTERS = 'ABCDEFGHJKLMNPRSTUVWXYZ', KEY = 'dineflow.till';
  let till: { code: string; n: number } | null = null;
  try { till = JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { /* start again */ }
  const code = till?.code ?? Array.from(crypto.getRandomValues(new Uint8Array(2)), b => LETTERS[b % LETTERS.length]).join('');
  const n = ((till?.n ?? 0) % 9999) + 1;
  try { localStorage.setItem(KEY, JSON.stringify({ code, n })); } catch { /* write() reports it */ }
  return `${code}-${n}`;
}

export function keepSale(s: Omit<Sale, 'tenantId' | 'ref' | 'soldAt'>): Sale {
  const known = read(s.key);
  if (known) return known;
  const sale = { ...s, tenantId: getSession()!.tenantId!, ref: nextRef(), soldAt: serverNow() };
  write(sale);
  // Asks the browser not to clear this device's storage when space runs low.
  void navigator.storage?.persist?.().catch(() => {});
  return sale;
}
// False when the order has been sent in the meantime, so the change has to be made on the server.
export function changeSale(key: string, patch: Partial<Sale>): boolean {
  const sale = read(key);
  if (!sale) return false;
  write({ ...sale, ...patch });
  return true;
}
export const dropSale = forget;

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export function useSales(): Sale[] {
  const all = useSyncExternalStore(subscribe, () => list);
  return all.filter(s => s.tenantId === getSession()?.tenantId);
}
// The last orders sent from this device, by the key they had here. Another tab may have sent them.
export function sentOrder(key: string | undefined): SentOrder | undefined {
  if (key) try { return JSON.parse(localStorage.getItem(SENT) ?? '{}')[key]; } catch { /* none */ }
}
function finish(key: string, { id, number }: SentOrder) {
  try {
    const last = Object.entries(JSON.parse(localStorage.getItem(SENT) ?? '{}')).slice(-49);
    localStorage.setItem(SENT, JSON.stringify(Object.fromEntries([...last, [key, { id, number }]])));
  } catch { /* the order is safe on the server; only this page's link to it is missing */ }
  forget(key);
}
export function useSent(key: string | undefined) {
  const found = useSyncExternalStore(subscribe, () => { const o = sentOrder(key); return o && JSON.stringify(o); });
  return found ? JSON.parse(found) as SentOrder : undefined;
}

// Someone without the right to do what the sale needs leaves it waiting for a colleague.
export const maySend = (s: Sale) => can('pos.order.create') && (!s.payment || can('pos.payment.create')) && (!s.handedOver || can('pos.order.status')) && (!s.view.discountMinor || can('pos.order.discount'));

class OtherSession extends Error {}
// Looks at the stored sale again after every step, because someone can take the payment or hand the
// order over while it is being sent.
async function sendOne(key: string) {
  let order: Order | undefined, paid = false, moved = false;
  for (;;) {
    const s = read(key);
    if (!s) return;
    if (s.tenantId !== getSession()?.tenantId || !maySend(s)) throw new OtherSession();
    if (!order) {
      order = await post<Order>('/orders', { ...s.body, idempotencyKey: key, offline: { menuId: s.menuId, at: s.soldAt, ref: s.ref } });
      if (s.payment) try { changeSale(key, { order: { id: order.id, number: order.number } }); } catch { /* storage is full: only the wording of a refusal needs it */ }
    } else if (s.payment && !paid) { await post(`/orders/${order.id}/payments`, { idempotencyKey: s.payment.key, method: s.payment.method, amountMinor: s.payment.amountMinor, takenAt: s.payment.at }); paid = true; }
    else if (s.handedOver && !moved) {
      moved = true;
      // A card payment still to be confirmed keeps the order open, as it does with a connection.
      if (order.status !== 'completed') order = await post<Order>(`/orders/${order.id}/status`, { status: 'completed' }).catch(e => { if (e instanceof ApiError && e.status === 409) return order!; throw e; });
    } else { finish(key, order); return; }
  }
}

let sending = false;
// Returns how many were sent. Stops at the first sign that the server cannot be reached.
export async function sendSales(): Promise<number> {
  const mine = () => list.filter(s => s.tenantId === getSession()?.tenantId && !s.problem && maySend(s));
  if (sending || !mine().length) return 0;
  sending = true;
  const run = async () => {
    let done = 0;
    for (const s of mine()) {
      try { await sendOne(s.key); done++; } catch (e) {
        if (e instanceof OtherSession || lostConnection(e) || getSession()?.tenantId !== s.tenantId) break;
        // Only a refusal of the sale itself needs a person. The rest (sign-in, access, plan, too many
        // requests, a fault on the server) can come right by itself.
        if (e instanceof ApiError && [400, 404, 409].includes(e.status)) try { changeSale(s.key, { problem: e.message }); } catch { /* storage is full: it is tried again */ }
      }
    }
    return done;
  };
  // One tab at a time, so that two of them do not both announce the same orders.
  try { return navigator.locks ? await navigator.locks.request('dineflow.send', { ifAvailable: true }, lock => (lock ? run() : 0)) : await run(); } finally { sending = false; }
}

// The last answer from the server, for when it cannot be reached.
export async function withCopy<T>(name: string, path: string, timeoutMs?: number): Promise<T> {
  const key = `dineflow.copy.${name}.${getSession()?.userId}`;
  try {
    const data = await api<T>('GET', path, undefined, timeoutMs);
    try { localStorage.setItem(key, JSON.stringify(data)); } catch { /* no copy then */ }
    return data;
  } catch (e) {
    let copy: string | null = null;
    try { copy = localStorage.getItem(key); } catch { /* none */ }
    if (!lostConnection(e) || !copy) throw e;
    return JSON.parse(copy);
  }
}
