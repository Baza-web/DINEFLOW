import { useState, type FormEvent } from 'react';
import { post, sessionWasEnded, setSession, type Session } from '../lib/api';
import { errorText } from '../lib/format';
import { Field, Notice } from '../ui/ui';

// The group name is remembered on this device, because it is the same every day.
const GROUP_KEY = 'dineflow.group';
const remembered = () => { try { return localStorage.getItem(GROUP_KEY) ?? ''; } catch { return ''; } };

// What the server gave this device the last time each person signed in. Without it, strangers guessing at
// an account could make this till wait too.
const DEVICE_KEY = 'dineflow.devices';
const devices = (): Record<string, string> => { try { return JSON.parse(localStorage.getItem(DEVICE_KEY) ?? '{}'); } catch { return {}; } };

export const Wordmark = () => <span className="brand">DINE<span>FLOW</span></span>;

export function Login() {
  const [group, setGroup] = useState(remembered);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [keep, setKeep] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!group.trim() || !email.trim() || !password) return setError('Fill in all three to sign in.');
    setBusy(true); setError('');
    try {
      const who = `${group.trim()}|${email.trim()}`.toLowerCase(), known = devices();
      const { device, ...s } = await post<Session & { device: string }>('/auth/login', { tenantId: group.trim(), email: email.trim(), password, device: known[who] });
      try { localStorage.setItem(GROUP_KEY, group.trim()); localStorage.setItem(DEVICE_KEY, JSON.stringify({ ...known, [who]: device })); } catch { /* not remembered */ }
      setSession(s, { keep });
    } catch (err) { setError(errorText(err)); setBusy(false); }
  }

  return (
    <main className="login">
      <div className="login-side">
        <Wordmark />
        <div><h2>The whole house, at one table</h2><p>Orders, kitchen, tables, rooms, stock and accounts, in one system.</p></div>
      </div>
      <form onSubmit={submit} noValidate>
        <h1>Sign in</h1>
        {sessionWasEnded() && !error && <Notice tone="info">Your session ended. Sign in to carry on.</Notice>}
        <Field label="Restaurant group" hint="The name your business was set up with"><input autoFocus={!group} autoComplete="organization" value={group} onChange={e => setGroup(e.target.value)} /></Field>
        <Field label="Email"><input autoFocus={!!group} type="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} /></Field>
        <Field label="Password"><input type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} /></Field>
        <label className="check"><input type="checkbox" checked={keep} onChange={e => setKeep(e.target.checked)} /> <span>Stay signed in on this device. Tick it on a till, so it can open without internet. Leave it off on a shared one.</span></label>
        {error && <Notice>{error}</Notice>}
        <button className="big" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        <p className="muted">Forgot your password? Ask your manager to reset it.<br />New here? <a href="/restaurants">See what DINEFLOW does</a></p>
      </form>
    </main>
  );
}
