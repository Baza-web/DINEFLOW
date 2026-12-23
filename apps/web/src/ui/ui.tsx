import { Component, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { AlertTriangle, ArrowDown, ArrowUp, CheckCircle2, Search, X, type LucideIcon } from 'lucide-react';
import { errorText, percent } from '../lib/format';

// ---------- Messages ----------
type Toast = { id: number; text: string; bad: boolean };
let toasts: Toast[] = [];
let push: (t: Toast[]) => void = () => {};
export function toast(text: string, bad = false, ms = bad ? 7000 : 3500) {
  const t = { id: Date.now() + Math.random(), text, bad };
  toasts = [...toasts.slice(-1), t];
  push(toasts);
  setTimeout(() => { toasts = toasts.filter(x => x !== t); push(toasts); }, ms);
}
// The last thing opened is on top, so messages are shown again whenever a dialog opens.
function raise() { const el = document.querySelector<HTMLElement>('.toasts'); el?.hidePopover?.(); el?.showPopover?.(); }
export function Toasts() {
  const [list, set] = useState<Toast[]>([]);
  useEffect(() => { push = set; }, []);
  useEffect(() => { if (list.length) raise(); }, [list]);
  return (
    <div popover="manual" className="toasts" role="status" aria-live="polite">
      {list.map(t => <div key={t.id} className={`toast${t.bad ? ' bad' : ''}`}>{t.bad ? <AlertTriangle aria-hidden /> : <CheckCircle2 aria-hidden />}<span>{t.text}</span></div>)}
    </div>
  );
}

// Runs a one-click action and reports the outcome. Stays busy for a moment afterwards, because the next
// step's button often appears in the same place and a double tap would press that too.
const SETTLE_MS = 700;
export function useAct() {
  const [busy, setBusy] = useState(false);
  const act = async (fn: () => Promise<unknown>, done?: string) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); if (done) toast(done); await new Promise(r => setTimeout(r, SETTLE_MS)); } catch (e) { toast(errorText(e), true); } finally { setBusy(false); }
  };
  return { busy, act };
}

// ---------- Layout ----------
export function Page({ title, sub, actions, children }: { title: string; sub?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  useEffect(() => { document.title = `${title} · DINEFLOW`; }, [title]);
  return (
    <>
      <header className="page-head">
        <div><h1>{title}</h1>{sub && <p className="muted">{sub}</p>}</div>
        {actions && <div className="actions">{actions}</div>}
      </header>
      {children}
    </>
  );
}
export function Tabs({ base, current, items }: { base: string; current: string; items: [string, string][] }) {
  const nav = useRef<HTMLElement>(null);
  useEffect(() => { nav.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'center' }); }, [current]);
  return (
    <nav ref={nav} className="tabs" aria-label="Sections">
      {items.map(([id, label]) => <a key={id} href={`#/${base}/${id}`} aria-current={id === current ? 'page' : undefined}>{label}</a>)}
    </nav>
  );
}
export function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map(([v, text]) => <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)}>{text}</button>)}
    </div>
  );
}
export function SearchBox({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return <div className="search"><Search aria-hidden /><input type="search" aria-label={label} placeholder={label} value={value} onChange={e => onChange(e.target.value)} /></div>;
}
export function Stat({ label, value, now, before, note }: { label: string; value: ReactNode; now?: number | null; before?: number | null; note?: ReactNode }) {
  const change = now != null && before ? Math.round(((now - before) * 100) / before) : undefined;
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {change !== undefined && (
        <div className={`stat-note ${change > 0 ? 'up' : change < 0 ? 'down' : ''}`}>
          {change > 0 ? <ArrowUp aria-hidden /> : change < 0 ? <ArrowDown aria-hidden /> : null}
          <span>{change === 0 ? 'Same as' : `${percent(Math.abs(change) * 100)} ${change > 0 ? 'more' : 'less'} than`} the period before</span>
        </div>
      )}
      {change === undefined && note && <div className="stat-note">{note}</div>}
    </div>
  );
}
export const Badge = ({ tone = 'neutral', children }: { tone?: 'neutral' | 'warn' | 'info' | 'ok' | 'bad'; children: ReactNode }) => <span className={`badge ${tone}`}>{children}</span>;
export function Empty({ icon: Icon, title, children, action }: { icon: LucideIcon; title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="empty"><Icon aria-hidden /><h3>{title}</h3>{children && <p>{children}</p>}{action}</div>;
}
export const Notice = ({ children, tone = 'bad' }: { children: ReactNode; tone?: 'bad' | 'info' }) =>
  <div className={`notice ${tone}`} role={tone === 'bad' ? 'alert' : undefined}><AlertTriangle aria-hidden /><div>{children}</div></div>;

// Placeholder rows until the first load finishes; an error with a retry if it fails.
export function Loading({ error, retry }: { error?: string; retry: () => void }) {
  if (error) return <Notice>{error} <button className="link" onClick={retry}>Try again</button></Notice>;
  return <div className="skeleton" role="status" aria-label="Loading"><i /><i /><i /><i /></div>;
}

// ---------- Table ----------
export interface Col<T> { head: string; cell: (row: T) => ReactNode; under?: (row: T) => ReactNode; num?: boolean; bare?: boolean }
export function Table<T>({ caption, cols, rows, rowKey, onOpen, foot }: { caption: string; cols: Col<T>[]; rows: T[]; rowKey: (row: T) => string; onOpen?: (row: T) => void; foot?: ReactNode }) {
  return (
    <div className="table-wrap">
      <table className={onOpen ? 'data opens' : 'data'}>
        <caption className="sr-only">{caption}</caption>
        <thead><tr>{cols.map((c, i) => <th key={i} scope="col" className={c.num ? 'num' : undefined}>{c.head || <span className="sr-only">Actions</span>}</th>)}</tr></thead>
        <tbody>
          {rows.map(r => (
            <tr key={rowKey(r)} onClick={onOpen && (e => { if (!(e.target as HTMLElement).closest('button, a, input, select, label')) onOpen(r); })}>
              {cols.map((c, i) => (
                <td key={i} data-label={c.bare || !c.head ? undefined : c.head} className={c.num ? 'num' : c.head ? undefined : 'row-actions'}>
                  {i === 0 && onOpen ? <button className="link" onClick={() => onOpen(r)}>{c.cell(r)}</button> : c.cell(r)}{c.under?.(r)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        {foot}
      </table>
    </div>
  );
}

// ---------- Forms ----------
export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

// A native modal dialog: focus is kept inside, Escape closes only the top one, and focus goes back to
// whatever opened it. The browser moves focus when it opens, so the first field is marked with
// `data-autofocus` instead of React's autoFocus, which runs too early.
export function Dialog({ title, onClose, side, children }: { title: string; onClose: () => void; side?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const d = ref.current!;
    const opener = document.activeElement as HTMLElement | null;
    if (!d.open) d.showModal();
    raise();
    const first = d.querySelector<HTMLElement>('[data-autofocus]');
    first?.focus();
    if (first instanceof HTMLInputElement) first.select();
    return () => { d.close(); if (opener?.isConnected) opener.focus({ preventScroll: true }); };
  }, []);
  return (
    <dialog ref={ref} className={side ? 'side' : undefined} aria-label={title} onCancel={e => { if (e.target !== ref.current) return; e.preventDefault(); onClose(); }} onMouseDown={e => { if (side && e.target === ref.current) onClose(); }}>
      <div className="dialog-body">
        <header><h2>{title}</h2><button type="button" className="icon" aria-label="Close" onClick={onClose}><X aria-hidden /></button></header>
        {children}
      </div>
    </dialog>
  );
}
// `onSubmit` may throw a plain Error with a sentence to show, or let an API error through. It returns
// 'handled' when it has already closed the dialog, or 'stay' to keep it open with something more to ask. Nothing closes it while it is saving: the save
// would go through regardless, unseen.
export function FormDialog({ title, submit, dismiss = 'Cancel', danger, disabled, onClose, onSubmit, children }: { title: string; submit: string; dismiss?: string; danger?: boolean; disabled?: boolean; onClose: () => void; onSubmit: () => Promise<unknown>; children: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const problem = useRef<HTMLDivElement>(null);
  // Saving disables the button that had the focus, which would leave a keyboard nowhere.
  useEffect(() => { if (error) problem.current?.focus(); }, [error]);
  async function send(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    try { const r = await onSubmit(); if (r === 'stay') setBusy(false); else if (r !== 'handled') onClose(); } catch (err) { setError(errorText(err)); setBusy(false); }
  }
  const close = () => { if (!busy) onClose(); };
  return (
    <Dialog title={title} onClose={close}>
      <form onSubmit={send}>
        <div className="form-body">{children}</div>
        {error && <div className="form-error" ref={problem} tabIndex={-1}><Notice>{error}</Notice></div>}
        <footer><button type="button" className="ghost" disabled={busy} onClick={close}>{dismiss}</button><button className={danger ? 'danger' : undefined} disabled={busy || disabled}>{busy ? 'Saving…' : submit}</button></footer>
      </form>
    </Dialog>
  );
}
// Taking something back: the wrong record stays in the history, with this reason.
export function UndoDialog({ title, submit = 'Undo', done, onClose, run, children }: { title: string; submit?: string; done: string; onClose: () => void; run: (reason: string) => Promise<unknown>; children: ReactNode }) {
  const [reason, setReason] = useState('');
  return (
    <FormDialog danger title={title} submit={submit} onClose={onClose} onSubmit={async () => { await run(check(reason.trim(), 'Say why, so it can be checked later.')); toast(done); }}>
      <div>{children}</div>
      <Field label="Reason"><input data-autofocus value={reason} maxLength={200} onChange={e => setReason(e.target.value)} placeholder="e.g. typed the wrong amount" /></Field>
    </FormDialog>
  );
}
export function check<T>(value: T | undefined | false | null | '', message: string): T {
  if (value === undefined || value === false || value === null || value === '') throw new Error(message);
  return value;
}

// A fault in one screen must not take the whole till down with it.
export class Guard extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <Page title="Something went wrong"><Notice>This screen stopped working. Nothing you already saved is lost. <button className="link" onClick={() => location.reload()}>Reload</button></Notice></Page> : this.props.children;
  }
}
