#!/usr/bin/env node
// Applies db/migrations/*.sql in order, once each, recording what has run in
// schema_migrations. Safe to run on every deploy.
//
// A database that was migrated by hand before this script existed has tables but no record of
// them. Record its state once with, for example: node scripts/migrate.mjs --baseline 0008
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

const migrationsDir = new URL('../db/migrations/', import.meta.url);

// A change to a table waits for whoever is reading it, and everyone after it waits too, which would stop
// every till. So it gives up after 5 seconds and tries again a little later.
async function patiently(db, log, name, sql) {
  for (let left = 20; ; left--) {
    try { await db.query(`SET lock_timeout = '5s'`); await db.query(sql); return; } catch (e) {
      await db.query('ROLLBACK');
      if (e.code !== '55P03' || !left) throw e;
      log(`${name} is waiting for the database to be free`);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

export async function migrate(connectionString, { baseline, log = console.log } = {}) {
  if (baseline !== undefined && !/^\d{4}$/.test(baseline)) throw new Error('--baseline takes the four-digit number of the last applied migration, e.g. 0008.');
  const db = new pg.Client({ connectionString });
  await db.connect();
  try {
    await db.query('SELECT pg_advisory_lock(727001)');
    const had = (await db.query(`SELECT to_regclass('public.schema_migrations') IS NOT NULL AS tracked, to_regclass('public.tenants') IS NOT NULL AS populated`)).rows[0];
    if (!had.tracked && had.populated && !baseline) {
      throw new Error('This database already has tables but no migration history. Re-run once with --baseline <last applied number>, e.g. --baseline 0008.');
    }
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await db.query('SELECT name FROM schema_migrations')).rows.map(r => r.name));
    for (const name of (await readdir(migrationsDir)).filter(f => f.endsWith('.sql')).sort()) {
      if (done.has(name)) continue;
      if (!had.tracked && baseline && name.slice(0, baseline.length) <= baseline) {
        await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
        log(`Recorded ${name} as already applied`);
        continue;
      }
      // Each file wraps itself in BEGIN/COMMIT; folding the bookkeeping row into that same
      // transaction means a migration is never applied without being recorded.
      const sql = await readFile(new URL(name, migrationsDir), 'utf8');
      const at = sql.lastIndexOf('COMMIT;');
      if (at === -1) throw new Error(`${name} must end with COMMIT;`);
      await patiently(db, log, name, `${sql.slice(0, at)}INSERT INTO schema_migrations (name) VALUES (${db.escapeLiteral(name)});\n${sql.slice(at)}`);
      log(`Applied ${name}`);
    }
  } finally {
    await db.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!process.env.DATABASE_URL) { console.error('Missing required environment variable DATABASE_URL'); process.exit(1); }
  const i = process.argv.indexOf('--baseline');
  await migrate(process.env.DATABASE_URL, { baseline: i > -1 ? process.argv[i + 1] : undefined })
    .catch(e => { console.error(e.message); process.exit(1); });
}
