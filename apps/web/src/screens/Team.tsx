import { useState } from 'react';
import { Plus } from 'lucide-react';
import { api, can, getSession, hasModule, post } from '../lib/api';
import { plural } from '../lib/format';
import { useLoad } from '../lib/hooks';
import type { Role, User } from '../lib/types';
import { Badge, check, Field, FormDialog, Loading, Page, Table, Tabs, toast } from '../ui/ui';

// [permission, what it lets someone do]. Only those the signed-in person holds are offered.
const ACCESS: [string, string, [string, string][]][] = [
  ['Selling', 'pos', [['pos.order.view', 'See orders'], ['pos.order.create', 'Take orders'], ['pos.order.status', 'Move orders on, cancel new ones'], ['pos.order.void', 'Cancel orders the kitchen has started'], ['pos.payment.create', 'Take payments'], ['pos.payment.verify', 'Confirm or drop card payments'], ['pos.order.discount', 'Give discounts'], ['pos.payment.refund', 'Refund payments'], ['pos.shift.view', 'See cash drawers'], ['pos.shift.manage', 'Open and close cash drawers'], ['kds.ticket.view', 'See the kitchen screen'], ['kds.ticket.update', 'Update kitchen tickets'], ['report.sales.view', 'See the dashboard']]],
  ['Menu', 'pos', [['menu.item.view', 'See the menu'], ['menu.item.create', 'Add items'], ['menu.item.update', 'Edit items, take them off sale'], ['menu.item.price', 'Change prices']]],
  ['Inventory', 'inventory', [['inv.stock.view', 'See stock'], ['inv.ingredient.view', 'See ingredients and recipes'], ['inv.ingredient.create', 'Add ingredients'], ['inv.stock.receive', 'Receive stock'], ['inv.stock.adjust', 'Record waste'], ['inv.stock.count', 'Count stock'], ['inv.stock.transfer', 'Transfer between outlets'], ['inv.recipe.set', 'Edit recipes'], ['report.food_cost.view', 'See food cost']]],
  ['Purchasing', 'procurement', [['proc.po.view', 'See purchase orders'], ['proc.supplier.view', 'See suppliers'], ['proc.supplier.manage', 'Add suppliers'], ['proc.po.create', 'Raise purchase orders'], ['proc.po.approve', "Approve others' purchase orders"], ['proc.po.receive', 'Receive goods'], ['proc.po.cancel', 'Cancel purchase orders'], ['proc.invoice.view', 'See supplier invoices'], ['proc.invoice.create', 'Enter supplier invoices'], ['proc.invoice.pay', 'Pay supplier invoices']]],
  ['Finance', 'finance', [['fin.report.view', 'See financial reports'], ['fin.account.view', 'See accounts'], ['fin.journal.view', 'See the journal'], ['fin.journal.post', 'Record expenses and entries'], ['fin.journal.reverse', 'Reverse entries'], ['fin.account.manage', 'Add accounts']]],
  ['Rooms', 'hotel', [['hotel.booking.view', 'See bookings and guest bills'], ['hotel.booking.manage', 'Book, check in, check out, cancel'], ['hotel.folio.charge', 'Add charges to a guest bill'], ['hotel.folio.payment', 'Take payments from guests'], ['hotel.folio.adjust', 'Take money off bills, pay guests back'], ['hotel.rate.override', 'Give special prices'], ['hotel.housekeeping.update', 'Mark rooms clean'], ['hotel.room.manage', 'Set up rooms and prices']]],
  ['Tables', 'dining', [['dining.reservation.view', 'See tables and reservations'], ['dining.reservation.manage', 'Take reservations, seat guests'], ['dining.table.manage', 'Set up tables']]],
  ['Franchise', 'franchise', [['franchise.agreement.view', 'See agreements'], ['franchise.royalty.view', 'See royalty statements'], ['franchise.royalty.compute', 'Work out royalties']]],
  ['Business', 'organisation', [['org.outlet.view', 'See outlets'], ['org.brand.view', 'See brands'], ['org.company.view', 'See companies'], ['org.outlet.create', 'Add outlets'], ['org.outlet.update', 'Set service charge and tax'], ['org.brand.create', 'Add brands'], ['org.company.create', 'Add companies'], ['iam.user.view', 'See the team'], ['iam.role.view', 'See roles'], ['iam.user.create', 'Add people, reset passwords'], ['iam.user.deactivate', 'Turn access on and off'], ['iam.role.create', 'Create roles'], ['iam.audit.view', 'See the activity log']]],
];
// A manager cannot add people: with a second account anyone could approve their own purchase orders.
// The first permission after the outlet is what the job is about: without it a preset is not offered.
const PRESETS: Record<string, string[]> = {
  Cashier: ['org.outlet.view', 'menu.item.view', 'pos.order.view', 'pos.order.create', 'pos.order.status', 'pos.payment.create', 'pos.payment.verify', 'pos.shift.view', 'pos.shift.manage'],
  Kitchen: ['org.outlet.view', 'kds.ticket.view', 'kds.ticket.update'],
  Manager: [...ACCESS[0]![2], ...ACCESS[1]![2], ...ACCESS[2]![2], ...ACCESS[3]![2], ...ACCESS[5]![2], ...ACCESS[6]![2]].map(p => p[0]).concat('org.outlet.view', 'iam.user.view', 'iam.role.view', 'iam.user.deactivate'),
  'Front desk': ['org.outlet.view', 'hotel.booking.view', 'hotel.booking.manage', 'hotel.folio.charge', 'hotel.folio.payment', 'hotel.housekeeping.update', 'dining.reservation.view', 'dining.reservation.manage', 'pos.order.view', 'pos.shift.view', 'pos.shift.manage'],
  Housekeeping: ['org.outlet.view', 'hotel.housekeeping.update'],
  Waiter: ['org.outlet.view', 'menu.item.view', 'pos.order.view', 'pos.order.create', 'pos.order.status', 'dining.reservation.view', 'dining.reservation.manage'],
  Accountant: ['org.outlet.view', 'report.sales.view', 'proc.po.view', 'proc.supplier.view', 'proc.invoice.view', 'proc.invoice.create', 'proc.invoice.pay', 'inv.ingredient.view', 'pos.shift.view', ...ACCESS[4]![2].map(p => p[0])],
};

export function Team({ parts }: { parts: string[] }) {
  const tab = parts[0] === 'roles' ? 'roles' : 'people';
  const { data, error, reload } = useLoad(async () => {
    const [users, roles] = await Promise.all([api<User[]>('GET', '/users'), can('iam.role.view') ? api<Role[]>('GET', '/roles') : Promise.resolve([])]);
    return { users, roles };
  }, []);
  const [adding, setAdding] = useState<'user' | 'role' | null>(null);
  const [changing, setChanging] = useState<{ user: User; what: 'password' | 'off' | 'on' } | null>(null);
  const me = getSession()?.userId;
  return (
    <Page title="Team" sub="Who can sign in, and what each role allows" actions={tab === 'people' ? can('iam.user.create') && can('iam.role.view') && <button onClick={() => setAdding('user')}><Plus aria-hidden /> Add person</button> : can('iam.role.create') && <button onClick={() => setAdding('role')}><Plus aria-hidden /> Create role</button>}>
      <Tabs base="team" current={tab} items={[['people', 'People'], ...(can('iam.role.view') ? [['roles', 'Roles'] as [string, string]] : [])]} />
      {!data ? <Loading error={error} retry={reload} /> : tab === 'people' ? (
        <Table caption="People" rows={data.users} rowKey={u => u.id} cols={[
          { head: 'Email', cell: u => <>{u.email}{u.id === me && <span className="muted"> (you)</span>}</> },
          { head: 'Role', cell: u => u.roleIds.map(id => data.roles.find(r => r.id === id)?.name).filter(Boolean).join(', ') || '–' },
          { head: 'Access', cell: u => (u.active ? <Badge tone="ok">Active</Badge> : <Badge>Off</Badge>) },
          { head: '', cell: u => u.id !== me && <>
            {u.active && can('iam.user.create') && <button className="ghost small" onClick={() => setChanging({ user: u, what: 'password' })}>Reset password</button>}
            {can('iam.user.deactivate') && <button className="ghost small" onClick={() => setChanging({ user: u, what: u.active ? 'off' : 'on' })}>{u.active ? 'Turn off access' : 'Turn on access'}</button>}
          </> },
        ]} />
      ) : (
        <Table caption="Roles" rows={data.roles} rowKey={r => r.id} cols={[
          { head: 'Role', cell: r => r.name }, { head: 'Can use', cell: r => ACCESS.filter(a => a[2].some(p => r.permissions.includes(p[0]))).map(a => a[0]).join(', ') || 'Nothing' },
          { head: 'People', num: true, cell: r => data.users.filter(u => u.active && u.roleIds.includes(r.id)).length },
        ]} />
      )}
      {data && adding === 'user' && <AddPerson roles={data.roles} onClose={() => setAdding(null)} onDone={reload} />}
      {adding === 'role' && <AddRole onClose={() => setAdding(null)} onDone={reload} />}
      {changing?.what === 'password' && <ResetPassword user={changing.user} onClose={() => setChanging(null)} />}
      {changing && changing.what !== 'password' && (
        <FormDialog danger={changing.what === 'off'} title={changing.what === 'off' ? 'Turn off access?' : 'Turn on access?'} submit={changing.what === 'off' ? 'Turn off' : 'Turn on'} onClose={() => setChanging(null)}
          onSubmit={async () => { await post(`/users/${changing.user.id}/${changing.what === 'off' ? 'deactivate' : 'reactivate'}`); await reload(); toast(`Access ${changing.what === 'off' ? 'turned off' : 'turned on'}`); }}>
          <p>{changing.what === 'off' ? <>{changing.user.email} is signed out straight away and cannot sign in. Their past work is kept.</> : <>{changing.user.email} can sign in again with their old password.</>}</p>
        </FormDialog>
      )}
    </Page>
  );
}

function AddPerson({ roles, onClose, onDone }: { roles: Role[]; onClose: () => void; onDone: () => Promise<void> }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState('');
  return (
    <FormDialog title="Add a person" submit="Add person" onClose={onClose} onSubmit={async () => {
      check(/^\S+@\S+\.\S+$/.test(email.trim()), 'Enter an email address.'); check(role, 'Choose a role.'); check(password.length >= 8, 'Use a password of at least 8 characters.');
      await post('/users', { email: email.trim(), password, roleIds: [role] }); await onDone(); toast(`${email.trim()} can now sign in`);
    }}>
      <Field label="Email" hint="They sign in with this. No email is sent."><input data-autofocus type="email" autoComplete="off" value={email} onChange={e => setEmail(e.target.value)} /></Field>
      <Field label="Role" hint={roles.length < 2 && 'Only the owner role exists. Create a role first to give narrower access.'}><select value={role} onChange={e => setRole(e.target.value)}><option value="">Choose…</option>{roles.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}</select></Field>
      <Field label="First password" hint="At least 8 characters. Ask them to change it after signing in."><input type="password" autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)} /></Field>
    </FormDialog>
  );
}

function ResetPassword({ user, onClose }: { user: User; onClose: () => void }) {
  const [password, setPassword] = useState('');
  return (
    <FormDialog title="Reset password" submit="Reset password" onClose={onClose} onSubmit={async () => { check(password.length >= 8, 'Use a password of at least 8 characters.'); await post(`/users/${user.id}/password`, { password }); toast('Password reset'); }}>
      <p>{user.email} is signed out everywhere and uses this password next time.</p>
      <Field label="New password" hint="At least 8 characters"><input data-autofocus type="password" autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)} /></Field>
    </FormDialog>
  );
}

function AddRole({ onClose, onDone }: { onClose: () => void; onDone: () => Promise<void> }) {
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const groups = ACCESS.filter(([, module]) => hasModule(module)).map(([label, , perms]) => [label, perms.filter(p => can(p[0]))] as const).filter(g => g[1].length);
  const offered = new Set(groups.flatMap(g => g[1].map(p => p[0])));
  const toggle = (p: string) => setPicked(s => { const n = new Set(s); if (!n.delete(p)) n.add(p); return n; });
  return (
    <FormDialog title="Create a role" submit="Create role" onClose={onClose} onSubmit={async () => { check(name.trim(), 'Enter a name.'); check(picked.size > 0, 'Choose at least one thing this role can do.'); await post('/roles', { name: name.trim(), permissions: [...picked] }); await onDone(); toast(`${name.trim()} role created`); }}>
      <div><p className="muted">Start from</p><div className="chips">{Object.entries(PRESETS).filter(([, ps]) => offered.has(ps.find(p => p !== 'org.outlet.view')!)).map(([n, ps]) => <button type="button" key={n} onClick={() => { setName(n); setPicked(new Set(ps.filter(p => offered.has(p)))); }}>{n}</button>)}</div></div>
      <Field label="Role name"><input data-autofocus value={name} onChange={e => setName(e.target.value)} /></Field>
      <p className="muted" aria-live="polite">{plural(picked.size, 'thing')} selected</p>
      {groups.map(([label, perms]) => <fieldset key={label}><legend>{label}</legend><div className="checks">{perms.map(([p, text]) => <label className="check" key={p}><input type="checkbox" checked={picked.has(p)} onChange={() => toggle(p)} /> {text}</label>)}</div></fieldset>)}
    </FormDialog>
  );
}
