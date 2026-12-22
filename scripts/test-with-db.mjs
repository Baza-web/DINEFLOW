#!/usr/bin/env node
// Runs each apps/api/test/*.test.ts file against its OWN fresh, disposable Postgres
// database: create -> apply every db/migrations/*.sql in order -> run that one file as
// its own `node --test` subprocess -> drop the database (even on failure).
//
// Why: node --test runs each matched file as its own process, so today each file gets a
// private in-memory Store() with zero risk of cross-file interference. Once the API talks
// to real Postgres, that isolation has to be reproduced at the database level too - plans
// in particular are a single global, non-tenant-scoped catalogue (by design, matching how
// a real SaaS plan catalogue works), and different test files define the SAME plan code
// (e.g. "pro") with DIFFERENT module lists. Sharing one physical database across files
// would make whichever file's seed ran last silently overwrite the others - order-dependent
// flakiness. A throwaway database per file sidesteps that entirely, with zero changes
// needed to any test file's actual content.
//
// Files run a few at a time (each has its own database, so they cannot interfere) with output
// buffered per file. Pass file names to run only those: npm test -- finance.test.ts
import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrate } from './migrate.mjs';

const PGHOST = process.env.PGHOST ?? 'localhost';
const PGPORT = process.env.PGPORT ?? '5432';
const PGUSER = process.env.PGUSER ?? 'dineflow';
const PGPASSWORD = process.env.PGPASSWORD ?? 'dineflow_dev';

// Connects to the `postgres` maintenance database to CREATE/DROP sibling databases.
// PGUSER must have CREATEDB (see docs/DEPLOYMENT.md for the exact local-dev grant; the
// CI service container's bootstrap user already has it - see .github/workflows/ci.yml).
const adminUrl = `postgresql://${PGUSER}:${PGPASSWORD}@${PGHOST}:${PGPORT}/postgres`;

const testDir = new URL('../apps/api/test/', import.meta.url);
const CONCURRENCY = 4;

async function createAndMigrate(dbName) {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(dbName)} OWNER ${admin.escapeIdentifier(PGUSER)}`);
  } finally {
    await admin.end();
  }

  const dbUrl = `postgresql://${PGUSER}:${PGPASSWORD}@${PGHOST}:${PGPORT}/${dbName}`;
  await migrate(dbUrl, { log: () => {} });
  return dbUrl;
}

async function dropDatabase(dbName) {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    // Terminate any lingering backends (e.g. the pg.Pool's idle connections from the
    // just-finished subprocess haven't necessarily closed yet) before dropping.
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await admin.query(`DROP DATABASE IF EXISTS ${admin.escapeIdentifier(dbName)}`);
  } finally {
    await admin.end();
  }
}

function runFile(file, databaseUrl) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--test', new URL(file, testDir).pathname], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DATABASE_URL: databaseUrl },
    });
    let output = '';
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    child.on('close', code => resolve({ code: code ?? 1, output }));
  });
}

async function runIsolated(file) {
  const dbName = `dineflow_test_${file.replace(/[^a-z0-9]/gi, '_')}_${randomBytes(4).toString('hex')}`;
  try {
    const { code, output } = await runFile(file, await createAndMigrate(dbName));
    console.log(`\n=== ${file} ===\n${output}`);
    return code === 0;
  } catch (e) {
    console.error(`\n=== ${file} ===\nFailed to set up ${dbName}:`, e);
    return false;
  } finally {
    await dropDatabase(dbName).catch(e => console.error(`Warning: failed to drop ${dbName} (clean up manually):`, e));
  }
}

// RLS is silently skipped for superusers and BYPASSRLS roles, which makes the isolation tests
// fail in confusing ways, so say so up front.
async function assertRestrictedRole() {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  const r = await admin.query('SELECT rolsuper OR rolbypassrls AS bypasses FROM pg_roles WHERE rolname = current_user');
  await admin.end();
  if (r.rows[0].bypasses) throw new Error(`Run the tests as a role without SUPERUSER or BYPASSRLS: "${PGUSER}" bypasses row-level security.`);
}

async function main() {
  await assertRestrictedRole();
  const only = process.argv.slice(2);
  const queue = (await readdir(testDir)).filter(f => f.endsWith('.test.ts') && (only.length === 0 || only.includes(f))).sort();
  if (queue.length === 0) throw new Error('No matching test files.');
  const failed = [];
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (let file; (file = queue.shift());) if (!(await runIsolated(file))) failed.push(file);
  }));
  console.log(failed.length ? `\nFAILED: ${failed.join(', ')}` : '\nAll test files passed.');
  process.exit(failed.length ? 1 : 0);
}

main().catch(e => { console.error(e.message); process.exit(1); });
