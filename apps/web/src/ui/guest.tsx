import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { Guest } from '../lib/types';
import { check, Field } from './ui';

type Known = Guest & { id: string; stays: number; tableVisits: number };
export const NEW_GUEST: Guest = { name: '', phone: '', email: '' };
export const guestBody = (g: Guest) => (g.id ? { id: g.id } : { name: check(g.name.trim(), "Enter the guest's name."), phone: g.phone?.trim() || undefined, email: g.email?.trim() || undefined });

// Name and phone, offering people who have been before as the name is typed.
export function GuestFields({ value, onChange, email }: { value: Guest; onChange: (g: Guest) => void; email?: boolean }) {
  const [found, setFound] = useState<Known[]>([]);
  const q = value.id ? '' : value.name.trim();
  useEffect(() => {
    setFound([]);
    if (q.length < 2) return;
    let old = false;
    const t = setTimeout(() => { api<Known[]>('GET', `/guests?q=${encodeURIComponent(q)}`).then(r => { if (!old) setFound(r.slice(0, 4)); }, () => {}); }, 250);
    return () => { old = true; clearTimeout(t); };
  }, [q]);
  const edit = (patch: Partial<Guest>) => onChange({ ...value, id: undefined, ...patch });
  return <>
    <div className="pair">
      <Field label="Guest name"><input value={value.name} maxLength={120} autoComplete="off" onChange={e => edit({ name: e.target.value })} /></Field>
      <Field label="Phone (optional)"><input type="tel" value={value.phone ?? ''} maxLength={40} autoComplete="off" onChange={e => edit({ phone: e.target.value })} /></Field>
    </div>
    {found.length > 0 && <div className="chips" role="group" aria-label="Guests who have been before">{found.map(g => <button type="button" key={g.id} onClick={() => onChange({ id: g.id, name: g.name, phone: g.phone, email: g.email })}>{g.name}{g.phone && ` · ${g.phone}`}{g.stays + g.tableVisits > 0 && ` · been ${g.stays + g.tableVisits}×`}</button>)}</div>}
    {email && <Field label="Email (optional)"><input type="email" value={value.email ?? ''} maxLength={254} autoComplete="off" onChange={e => edit({ email: e.target.value })} /></Field>}
  </>;
}
