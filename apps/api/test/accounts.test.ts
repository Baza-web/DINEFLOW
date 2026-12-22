// Sessions, passwords, account management and the activity log.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { signToken, verifyToken } from '../src/auth.ts';
import { createPool } from '../src/db.ts';
import * as F from '../src/foundation.ts';

const pool = createPool(process.env.DATABASE_URL ?? 'postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev');
let server: Server;
let base: string;

before(async () => {
  await F.seedPlans(pool, [{ code: 'pro', name: 'pro', modules: ['organisation', 'pos'], limits: { users: 3 } }]);
  await F.seedPlatformAdmin(pool, 'root@dineflow', 'platform-pass', ['platform.tenant.manage']);
  server = createApp(pool, 'secret', { loginLimit: 1000 });
  await new Promise<void>(r => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });

const api = async (token: string | null, method: string, path: string, body?: object) => {
  const r = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: r.status, body: (await r.json()) as any };
};
const login = (tenantId: string, email: string, password: string) => api(null, 'POST', '/auth/login', { tenantId, email, password });

async function setup(name: string) {
  const admin = (await login('platform', 'root@dineflow', 'platform-pass')).body.token;
  const r = await api(admin, 'POST', '/platform/tenants', { name, country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode: 'pro', ownerEmail: `o@${name}`, ownerPassword: 'owner-pass-1' });
  const tenantId = r.body.tenant.id as string;
  const owner = (await login(tenantId, `o@${name}`, 'owner-pass-1')).body.token as string;
  const ownerId = verifyToken(owner, 'secret')!.sub;
  const addUser = async (email: string, permissions: string[]) => {
    const role = (await api(owner, 'POST', '/roles', { name: email, permissions })).body;
    const id = (await api(owner, 'POST', '/users', { email, password: 'first-pass-1', roleIds: [role.id] })).body.id as string;
    return { id, token: (await login(tenantId, email, 'first-pass-1')).body.token as string };
  };
  return { tenantId, owner, ownerId, addUser };
}

test('login returns what the app needs; refresh keeps the original sign-in time and expires with the session', async () => {
  const t = await setup('s1');
  const first = (await login(t.tenantId, 'o@s1', 'owner-pass-1')).body;
  assert.deepEqual([first.currency, first.timezone, first.tenantName, first.modules], ['LKR', 'Asia/Colombo', 's1', ['organisation', 'pos']]);
  const refreshed = await api(first.token, 'POST', '/auth/refresh');
  assert.equal(refreshed.status, 200);
  assert.equal(verifyToken(refreshed.body.token, 'secret')!.sat, verifyToken(first.token, 'secret')!.sat);

  const signedInAgesAgo = Date.now() - 17 * 3600_000;
  const stale = signToken({ sub: t.ownerId, tid: t.tenantId, sat: signedInAgesAgo, exp: Math.floor(Date.now() / 1000) + 60 }, 'secret');
  const r = await api(stale, 'POST', '/auth/refresh');
  assert.equal((await api(r.body.token, 'GET', '/users')).status, 401, 'a session cannot be renewed past its limit');
  const noStart = signToken({ sub: t.ownerId, tid: t.tenantId, exp: Math.floor(Date.now() / 1000) + 60 } as any, 'secret');
  assert.equal((await api(noStart, 'GET', '/users')).status, 401);
});

test('wrong passwords lock the login for a while; right ones never do', async () => {
  const t = await setup('limit');
  const strict = createApp(pool, 'secret', { loginLimit: 3 });
  await new Promise<void>(r => strict.listen(0, r));
  const attempt = async (password: string) => (await fetch(`http://127.0.0.1:${(strict.address() as AddressInfo).port}/auth/login`, { method: 'POST', body: JSON.stringify({ tenantId: t.tenantId, email: 'o@limit', password }) })).status;
  try {
    for (let i = 0; i < 5; i++) assert.equal(await attempt('owner-pass-1'), 200);
    assert.deepEqual([await attempt('x'), await attempt('x'), await attempt('owner-pass-1'), await attempt('x')], [401, 401, 200, 401]);
    assert.equal(await attempt('owner-pass-1'), 429);
  } finally { strict.close(); }
});

test('changing a password signs out every other session immediately', async () => {
  const t = await setup('s2');
  const other = (await login(t.tenantId, 'o@s2', 'owner-pass-1')).body.token;
  const change = (currentPassword: string, newPassword: string) => api(t.owner, 'POST', '/auth/password', { currentPassword, newPassword });
  assert.equal((await change('wrong', 'brand-new-pass')).status, 403);
  assert.equal((await change('owner-pass-1', 'short')).status, 400);
  const r = await change('owner-pass-1', 'brand-new-pass');
  assert.equal(r.status, 200);
  assert.equal((await api(r.body.token, 'GET', '/users')).status, 200);
  for (const old of [other, t.owner]) assert.equal((await api(old, 'GET', '/users')).status, 401);
  assert.equal((await api(other, 'POST', '/auth/refresh')).status, 401);
  assert.equal((await login(t.tenantId, 'o@s2', 'owner-pass-1')).status, 401);
  assert.equal((await login(t.tenantId, 'o@s2', 'brand-new-pass')).status, 200);
});

test('a supervisor can manage staff but cannot take over or lock out someone with more access', async () => {
  const t = await setup('s3');
  const sup = await t.addUser('sup@s3', ['iam.user.view', 'iam.user.create', 'iam.user.deactivate']);
  const staff = await t.addUser('staff@s3', ['iam.user.view']);
  assert.equal((await api(sup.token, 'POST', `/users/${t.ownerId}/password`, { password: 'hijacked-pass' })).status, 403);
  assert.equal((await api(sup.token, 'POST', `/users/${t.ownerId}/deactivate`)).status, 403);
  assert.equal((await api(sup.token, 'POST', `/users/${staff.id}/password`, { password: 'second-pass-1' })).status, 200);
  assert.equal((await api(staff.token, 'GET', '/users')).status, 401);
  assert.equal((await login(t.tenantId, 'staff@s3', 'second-pass-1')).status, 200);
  assert.equal((await api(t.owner, 'POST', `/users/${t.ownerId}/deactivate`)).body.error, 'cannot_change_own_access');

  assert.equal((await api(sup.token, 'POST', `/users/${staff.id}/deactivate`)).status, 200);
  assert.equal((await login(t.tenantId, 'staff@s3', 'second-pass-1')).status, 401);
  const extra = await t.addUser('extra@s3', []);
  assert.equal((await api(sup.token, 'POST', `/users/${staff.id}/reactivate`)).status, 402, 'the plan allows three active users');
  await api(t.owner, 'POST', `/users/${extra.id}/deactivate`);
  assert.equal((await api(sup.token, 'POST', `/users/${staff.id}/reactivate`)).status, 200);
});

test('another tenant\'s users cannot be managed', async () => {
  const a = await setup('s4a'), b = await setup('s4b');
  for (const action of ['deactivate', 'reactivate', 'password']) {
    assert.equal((await api(a.owner, 'POST', `/users/${b.ownerId}/${action}`, { password: 'long-enough-1' })).status, 404);
  }
});

test('the activity log is newest first, paged, per tenant, and needs permission', async () => {
  const t = await setup('s5');
  const other = await setup('s5other');
  for (let i = 0; i < 55; i++) await api(t.owner, 'POST', '/outlets', { name: `Outlet ${i}` });
  const page = (await api(t.owner, 'GET', '/audit')).body;
  assert.equal(page.length, 50);
  assert.ok(page[0].id > page[49].id);
  assert.equal(page[0].email, 'o@s5');
  const next = (await api(t.owner, 'GET', `/audit?before=${page[49].id}`)).body;
  assert.ok(next.length > 0 && next[0].id < page[49].id);
  assert.equal((await api(t.owner, 'GET', '/audit?before=x')).status, 400);
  const ids = new Set([...page, ...next].map((r: any) => r.id));
  assert.ok((await api(other.owner, 'GET', '/audit')).body.every((r: any) => !ids.has(r.id)));
  const staff = await t.addUser('staff@s5', ['iam.user.view']);
  assert.equal((await api(staff.token, 'GET', '/audit')).status, 403);
});

test('writing your own user id in capitals does not get round the current-password check', async () => {
  const t = await setup('s6');
  assert.equal((await api(t.owner, 'POST', `/users/${t.ownerId.toUpperCase()}/password`, { password: 'no-check-pass' })).body.error, 'cannot_change_own_access');
  assert.equal((await api(t.owner, 'POST', `/users/${t.ownerId.toUpperCase()}/deactivate`)).body.error, 'cannot_change_own_access');
  assert.equal((await login(t.tenantId, 'o@s6', 'owner-pass-1')).status, 200);
});

test('a plan limit holds when several people are added at the same moment', async () => {
  const t = await setup('s7');
  const add = (n: number) => api(t.owner, 'POST', '/users', { email: `u${n}@s7`, password: 'first-pass-1', roleIds: [] });
  const results = await Promise.all([1, 2, 3, 4, 5, 6].map(add));
  assert.equal(results.filter(r => r.status === 201).length, 2, 'three allowed, one is the owner');
});

test('a tenant needs a real time zone, country and currency; oversized input is refused politely', async () => {
  const admin = (await login('platform', 'root@dineflow', 'platform-pass')).body.token;
  const make = (over: object) => api(admin, 'POST', '/platform/tenants', { name: 'z', country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode: 'pro', ownerEmail: 'o@z', ownerPassword: 'owner-pass-1', ...over });
  assert.equal((await make({ timezone: 'Mars/Base' })).body.error, 'invalid_timezone');
  assert.equal((await make({ currency: 'rupees' })).body.error, 'invalid_country_or_currency');
  assert.equal((await make({ country: 'Sri Lanka' })).body.error, 'invalid_country_or_currency');
  assert.equal((await login('platform', 'x'.repeat(5000), 'p')).status, 401);
});
