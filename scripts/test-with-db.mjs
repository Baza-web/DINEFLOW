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
// Sequential by design (not per-file parallel): simpler, avoids concurrent CREATE DATABASE
// contention and interleaved output, and this is a test run, not a hot path. Revisit only
// if the suite's wall-clock time becomes a real problem.
import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import pg from 'pg';

const PGHOST = process.env.PGHOST ?? 'localhost';
const PGPORT = process.env.PGPORT ?? '5432';
const PGUSER = process.env.PGUSER ?? 'dineflow';
const PGPASSWORD = process.env.PGPASSWORD ?? 'dineflow_dev';

// Connects to the `postgres` maintenance database to CREATE/DROP sibling databases.
// PGUSER must have CREATEDB (see docs/DEPLOYMENT.md for the exact local-dev grant; the
// CI service container's bootstrap user already has it - see .github/workflows/ci.yml).
const adminUrl = `postgresql://${PGUSER}:${PGPASSWORD}@${PGHOST}:${PGPORT}/postgres`;

const testDir = new URL('../apps/api/test/', import.meta.url);
const migrationsDir = new URL('../db/migrations/', import.meta.url);

async function createAndMigrate(dbName) {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(dbName)} OWNER ${admin.escapeIdentifier(PGUSER)}`);
  } finally {
    await admin.end();
  }

  const dbUrl = `postgresql://${PGUSER}:${PGPASSWORD}@${PGHOST}:${PGPORT}/${dbName}`;
  const db = new pg.Client({ connectionString: dbUrl });
  await db.connect();
  try {
    const files = (await readdir(migrationsDir)).filter(f => f.endsWith('.sql')).sort();
    for (const f of files) {
      const sql = await readFile(new URL(f, migrationsDir), 'utf8');
      await db.query(sql);
    }
  } finally {
    await db.end();
  }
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
      stdio: 'inherit',
      env: { ...process.env, DATABASE_URL: databaseUrl },
    });
    child.on('exit', code => resolve(code ?? 1));
  });
}

async function main() {
  const files = (await readdir(testDir)).filter(f => f.endsWith('.test.ts')).sort();
  let failed = false;

  for (const file of files) {
    const dbName = `dineflow_test_${file.replace(/[^a-z0-9]/gi, '_')}_${randomBytes(4).toString('hex')}`;
    console.log(`\n=== ${file} (database ${dbName}) ===`);
    let dbUrl;
    try {
      dbUrl = await createAndMigrate(dbName);
    } catch (e) {
      console.error(`Failed to create/migrate ${dbName}:`, e);
      failed = true;
      continue;
    }
    const code = await runFile(file, dbUrl);
    if (code !== 0) failed = true;
    try {
      await dropDatabase(dbName);
    } catch (e) {
      console.error(`Warning: failed to drop ${dbName} (leaked test database, clean up manually):`, e);
    }
  }

  process.exit(failed ? 1 : 0);
}

main();
