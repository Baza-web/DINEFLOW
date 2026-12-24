import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Armchair, Banknote, BedDouble, BookOpen, Building2, ChefHat, CircleUserRound, Handshake, History, Landmark, LayoutDashboard, Menu as MenuIcon, Package, Plus, ReceiptText, ScanLine, Truck, Users, type LucideIcon } from 'lucide-react';
import { can, getSession, hasModule, post, renewSession, setSession, useSession, type Session } from './lib/api';
import { chooseOutlet, loadOutlets, useOutlets, useRoute } from './lib/hooks';
import { errorText, plural, words } from './lib/format';
import { useSales } from './lib/offline';
import { useGuestPolling } from './lib/guests';
import { GuestNotice, RoomNotice } from './ui/guests';
import { Qr } from './ui/qr';
import { ConnectionNotice, useSender } from './ui/unsent';
import { check, Dialog, Field, FormDialog, Guard, Loading, Notice, Page, Toasts, toast } from './ui/ui';
import { Activity, Franchise, Organisation } from './screens/Business';
import { Cash } from './screens/Cash';
import { Dashboard } from './screens/Dashboard';
import { Finance } from './screens/Finance';
import { Inventory } from './screens/Inventory';
import { Kitchen } from './screens/Kitchen';
import { Login, Wordmark } from './screens/Login';
import { Menu } from './screens/Menu';
import { Orders } from './screens/Orders';
import { Platform } from './screens/Platform';
import { Pos } from './screens/Pos';
import { Purchasing } from './screens/Purchasing';
import { Rooms } from './screens/Rooms';
import { Scanner, useHandScanner, useScan } from './screens/Scan';
import { Tables } from './screens/Tables';
import { Team } from './screens/Team';

interface Screen { id: string; label: string; short?: string; icon: LucideIcon; group: string; module: string; needs: string[]; or?: string[]; show: (parts: string[]) => ReactNode }
// A screen appears only when the plan includes its module AND the role allows it. Listed by how
// often people need it: a phone's bottom bar takes the first few.
const SCREENS: Screen[] = [
  { id: 'dashboard', label: 'Dashboard', short: 'Home', icon: LayoutDashboard, group: '', module: 'pos', needs: ['report.sales.view'], show: p => <Dashboard parts={p} /> },
  { id: 'rooms', label: 'Rooms', icon: BedDouble, group: 'Guests', module: 'hotel', needs: ['hotel.booking.view'], or: ['hotel.housekeeping.update'], show: p => <Rooms parts={p} /> },
  { id: 'pos', label: 'New order', short: 'Sell', icon: Plus, group: 'Sell', module: 'pos', needs: ['pos.order.create', 'menu.item.view'], show: () => <Pos /> },
  { id: 'orders', label: 'Orders', icon: ReceiptText, group: 'Sell', module: 'pos', needs: ['pos.order.view'], show: p => <Orders parts={p} /> },
  { id: 'kitchen', label: 'Kitchen', icon: ChefHat, group: 'Sell', module: 'pos', needs: ['kds.ticket.view'], show: () => <Kitchen /> },
  { id: 'tables', label: 'Tables', icon: Armchair, group: 'Guests', module: 'dining', needs: ['dining.reservation.view'], show: p => <Tables parts={p} /> },
  { id: 'cash', label: 'Cash drawer', short: 'Cash', icon: Banknote, group: 'Sell', module: 'pos', needs: ['pos.shift.view'], show: () => <Cash /> },
  { id: 'menu', label: 'Menu', icon: BookOpen, group: 'Manage', module: 'pos', needs: ['menu.item.view'], show: p => <Menu parts={p} /> },
  { id: 'inventory', label: 'Inventory', icon: Package, group: 'Manage', module: 'inventory', needs: ['inv.stock.view', 'inv.ingredient.view'], show: p => <Inventory parts={p} /> },
  { id: 'purchasing', label: 'Purchasing', icon: Truck, group: 'Manage', module: 'procurement', needs: ['proc.po.view'], show: p => <Purchasing parts={p} /> },
  { id: 'finance', label: 'Finance', icon: Landmark, group: 'Manage', module: 'finance', needs: ['fin.report.view'], or: ['fin.journal.view', 'fin.account.view'], show: p => <Finance parts={p} /> },
  { id: 'team', label: 'Team', icon: Users, group: 'Business', module: 'organisation', needs: ['iam.user.view'], show: p => <Team parts={p} /> },
  { id: 'organisation', label: 'Organisation', short: 'Outlets', icon: Building2, group: 'Business', module: 'organisation', needs: ['org.outlet.view', 'org.brand.view'], show: () => <Organisation /> },
  { id: 'franchise', label: 'Franchise', icon: Handshake, group: 'Business', module: 'franchise', needs: ['franchise.agreement.view'], show: p => <Franchise parts={p} /> },
  { id: 'activity', label: 'Activity', icon: History, group: 'Business', module: 'organisation', needs: ['iam.audit.view'], show: () => <Activity /> },
];

export default function App() {
  const session = useSession();
  useEffect(() => {
    const renew = () => { if (!document.hidden) void renewSession(); };
    const t = setInterval(renew, 60_000);
    document.addEventListener('visibilitychange', renew);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', renew); };
  }, []);
  return <>
    {!session ? <Login /> : session.tenantId ? <Workspace key={session.userId} session={session} /> : <Console session={session} />}
    <Toasts />
  </>;
}

function Workspace({ session }: { session: Session }) {
  const { parts } = useRoute();
  const { outlets } = useOutlets();
  useSender();
  useGuestPolling();
  const [ready, setReady] = useState(false);
  const [problem, setProblem] = useState('');
  const [sheet, setSheet] = useState<'more' | 'account' | 'scan' | null>(null);
  const scan = useScan();
  useHandScanner(text => void scan.open(text).then(said => { if (said) toast(said, true); }, e => toast(errorText(e), true)));
  const load = () => { setProblem(''); loadOutlets().then(() => setReady(true), e => setProblem(errorText(e))); };
  useEffect(load, []);

  const screens = SCREENS.filter(s => hasModule(s.module) && (s.needs.every(can) || !!s.or?.every(can)));
  const screen = parts[0] ? screens.find(s => s.id === parts[0]) : screens[0];
  const main = useRef<HTMLElement>(null);
  const shown = useRef(screen?.id);
  useEffect(() => {
    setSheet(null);
    if (shown.current === screen?.id) return;
    shown.current = screen?.id;
    window.scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [screen?.id]);

  const bar = screens.length > 5 ? screens.slice(0, 4) : screens;
  const link = (s: Screen, short = false) => <a key={s.id} href={`#/${s.id}`} aria-current={s === screen ? 'page' : undefined}><s.icon aria-hidden />{(short && s.short) || s.label}</a>;
  const groups = (
    <>{[...new Set(screens.map(s => s.group))].map(g => (
      <div className="nav-group" key={g} role="group" aria-label={g || undefined}>{g && <p>{g}</p>}{screens.filter(s => s.group === g).map(s => link(s))}</div>
    ))}</>
  );
  const account = <button className="account" onClick={() => setSheet('account')}><CircleUserRound aria-hidden /><span><strong>{session.tenantName}</strong><small>{session.email}</small></span></button>;

  return (
    <div className="shell">
      <a className="skip" href="#main" onClick={e => { e.preventDefault(); main.current?.focus(); }}>Skip to content</a>
      <aside className="sidebar">
        <Wordmark />
        {outlets.length > 1 && <OutletPicker />}
        <button className="ghost scan-button" onClick={() => setSheet('scan')}><ScanLine aria-hidden /> Scan a code</button>
        <nav aria-label="Main">{groups}</nav>
        {account}
      </aside>
      <header className="topbar">
        <Wordmark />
        {outlets.length > 1 && <OutletPicker />}
        <span className="topbar-buttons"><button className="icon" aria-label="Scan a code" onClick={() => setSheet('scan')}><ScanLine aria-hidden /></button><button className="icon" aria-label="Account" onClick={() => setSheet('account')}><CircleUserRound aria-hidden /></button></span>
      </header>
      <main ref={main} tabIndex={-1}>
        {ready && <ConnectionNotice />}
        {ready && !(screen?.id === 'orders' && parts[1] !== 'all') && <GuestNotice />}
        {ready && screen?.id !== 'rooms' && <RoomNotice />}
        {problem ? <Notice>{problem} <button className="link" onClick={load}>Try again</button></Notice>
          : !ready ? <Loading retry={load} />
            : screen ? <Guard key={screen.id}>{screen.show(parts.slice(1))}</Guard>
              : screens.length === 0 ? <Page title="No access yet"><p>Your role does not include anything here. Ask the account owner to give you a role.</p></Page>
                : <Page title="Not available"><p>That page does not exist, or your role or plan does not include it. <a href={`#/${screens[0]!.id}`}>Go to {screens[0]!.label}</a></p></Page>}
      </main>
      <nav className="bottombar" aria-label="Main">
        {bar.map(s => link(s, true))}
        {bar.length < screens.length && <button aria-current={screen && !bar.includes(screen) ? 'page' : undefined} onClick={() => setSheet('more')}><MenuIcon aria-hidden />More</button>}
      </nav>
      {sheet === 'more' && <Dialog title="All screens" onClose={() => setSheet(null)}><nav className="form-body all-screens" aria-label="All screens" onClick={e => { if ((e.target as HTMLElement).closest('a')) setSheet(null); }}>{groups}</nav></Dialog>}
      {sheet === 'account' && <Account session={session} onClose={() => setSheet(null)} />}
      {sheet === 'scan' && <Scanner open={scan.open} onClose={() => setSheet(null)} />}
      {scan.ask}
    </div>
  );
}

function OutletPicker() {
  const { outlets, outletId } = useOutlets();
  return <select className="outlet" aria-label="Outlet" value={outletId} onChange={e => chooseOutlet(e.target.value)}><option value="">All outlets</option>{outlets.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select>;
}

function Console({ session }: { session: Session }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="console">
      <header><Wordmark /><span className="muted">Platform</span><span className="spacer" /><button className="ghost" onClick={() => setOpen(true)}><CircleUserRound aria-hidden /> Account</button></header>
      <main><Guard><Platform /></Guard></main>
      {open && <Account session={session} onClose={() => setOpen(false)} />}
    </div>
  );
}

function Account({ session, onClose }: { session: Session; onClose: () => void }) {
  const [changing, setChanging] = useState(false);
  const unsent = useSales().length;
  return (
    <Dialog title="Your account" onClose={onClose}>
      <div className="form-body">
        <dl className="totals"><dt>Signed in as</dt><dd>{session.email}</dd>{session.tenantName && <><dt>Restaurant group</dt><dd>{session.tenantName}</dd></>}{session.plan && <><dt>Plan</dt><dd>{words(session.plan)}</dd></>}</dl>
        {session.tenantId && <details className="other-device"><summary>Open on another phone or tablet</summary><Qr text={`${location.origin}/`} label="The address of this app" /><p className="muted">Scan this with the other device’s camera, then sign in there with your own email and password.</p></details>}
        {unsent > 0 && <Notice tone="info">{plural(unsent, 'order')} on this device not sent yet. If you sign out, they are sent when someone from {session.tenantName} who can take orders and payments next signs in here.</Notice>}
      </div>
      <footer><button className="ghost" onClick={() => setChanging(true)}>Change password</button><button onClick={() => setSession(null)}>Sign out</button></footer>
      {changing && <ChangePassword onClose={() => setChanging(false)} />}
    </Dialog>
  );
}

function ChangePassword({ onClose }: { onClose: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  return (
    <FormDialog title="Change password" submit="Change password" onClose={onClose} onSubmit={async () => {
      check(current, 'Enter your current password.'); check(next.length >= 8, 'Use a new password of at least 8 characters.');
      setSession(await post<Session>('/auth/password', { currentPassword: current, newPassword: next }));
      toast('Password changed. Other devices are signed out');
    }}>
      <input type="hidden" autoComplete="username" value={getSession()?.email ?? ''} readOnly />
      <Field label="Current password"><input data-autofocus type="password" autoComplete="current-password" value={current} onChange={e => setCurrent(e.target.value)} /></Field>
      <Field label="New password" hint="At least 8 characters"><input type="password" autoComplete="new-password" value={next} onChange={e => setNext(e.target.value)} /></Field>
    </FormDialog>
  );
}
