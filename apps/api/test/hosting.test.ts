import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { request } from 'node:http';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.ts';
import { createPool } from '../src/db.ts';
import { seedPlatform } from '../src/seed.ts';

const SECRET = 'test-secret-that-is-long-enough-000000';
const pool = createPool(process.env.DATABASE_URL!);
const open: { close(cb?: () => void): unknown }[] = [];
const listen = async (s: Server) => { s.listen(0, '127.0.0.1'); await once(s, 'listening'); open.push(s); return (s.address() as AddressInfo).port; };
const api = async (url: string) => `http://127.0.0.1:${await listen(createApp(url ? createPool(url) : pool, SECRET, { corsOrigin: 'https://app.example' }))}`;
const signIn = (base: string) => fetch(`${base}/auth/login`, { method: 'POST', body: JSON.stringify({ tenantId: 'platform', email: 'a@b.example', password: 'x' }) });

before(() => seedPlatform(pool, 'admin@hosting.example', 'a long admin password'));
after(async () => { for (const s of open) { (s as any).closeAllConnections?.(); s.close(); } await pool.end(); });

test('while the database is away the API says so in a way that sends tills into offline selling', async () => {
  const closed = createServer(); const port = await listen(closed); closed.close(); await once(closed, 'close');
  const base = await api(`postgresql://x:x@127.0.0.1:${port}/x`);
  const r = await signIn(base);
  assert.equal(r.status, 503); assert.deepEqual(await r.json(), { error: 'database_away' });
  assert.equal((await fetch(`${base}/health`)).status, 200); // restarting the API would not help
  assert.equal((await fetch(`${base}/ready`)).status, 503);
});

test('a database that accepts calls but never answers does not hold requests for ever', async () => {
  const held: any[] = [];
  const base = await api(`postgresql://x:x@127.0.0.1:${await listen(createServer(s => { held.push(s); }))}/x`);
  const started = Date.now();
  assert.equal((await signIn(base)).status, 503);
  assert.ok(Date.now() - started < 8000);
  held.forEach(s => s.destroy());
});

test('a query that takes too long is stopped, and its connection can be used again', async () => {
  const quick = createPool(process.env.DATABASE_URL! + '?statement_timeout=100');
  await assert.rejects(quick.query('SELECT pg_sleep(5)'), { code: '57014' });
  assert.equal((await quick.query('SELECT 1 AS ok')).rows[0].ok, 1);
  await quick.end();
});

test('long answers are compressed, and browsers need not ask before every call', async () => {
  const base = await api('');
  assert.equal((await fetch(`${base}/ready`)).status, 200);
  const asked = await fetch(`${base}/orders`, { method: 'OPTIONS' });
  assert.equal(asked.headers.get('access-control-max-age'), '7200');
  const { token } = await (await fetch(`${base}/auth/login`, { method: 'POST', body: JSON.stringify({ tenantId: 'platform', email: 'admin@hosting.example', password: 'a long admin password' }) })).json() as any;
  const get = (encoding: string) => new Promise<any>((done, fail) => request(`${base}/platform/monitor`, { headers: { authorization: `Bearer ${token}`, 'accept-encoding': encoding } }, res => { const parts: Buffer[] = []; res.on('data', d => parts.push(d)).on('end', () => done({ encoding: res.headers['content-encoding'], size: Buffer.concat(parts).length })); }).on('error', fail).end());
  const plain = await get('identity'), zipped = await get('gzip, br');
  assert.equal(plain.encoding, undefined); assert.equal(zipped.encoding, 'gzip');
  assert.ok(zipped.size < plain.size / 2);
});

// Row-level security alone makes Postgres read every restaurant's rows. See MINE in db.ts.
test('what every sale looks up is found through an index', async () => {
  const c = await pool.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL enable_seqscan = off'); await c.query(`SELECT set_config('app.tenant_id', $1, true)`, ['00000000-0000-4000-8000-000000000001']);
    const { MINE } = await import('../src/db.ts');
    for (const [table, key] of [['orders', 'idempotency_key'], ['payments', 'idempotency_key'], ['journal_entries', 'source_key'], ['movements', 'idempotency_key']]) {
      const plan = JSON.stringify((await c.query(`EXPLAIN (FORMAT JSON) SELECT * FROM ${table} WHERE ${MINE} AND ${key} = 'x'`)).rows[0]);
      assert.match(plan, /"Index Cond":"[^"]*tenant_id/, table);
    }
  } finally { await c.query('ROLLBACK'); c.release(); }
});
