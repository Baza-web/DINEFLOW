import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createApp } from './app.ts';
import { createPool } from './db.ts';
import { seedDemo, seedPlatform } from './seed.ts';
import { Store } from './store.ts';

const need = (name: string) => {
  const v = process.env[name];
  if (!v) { console.error(`Missing required environment variable ${name}`); process.exit(1); }
  return v;
};

const secret = need('JWT_SECRET');
if (secret.length < 32) { console.error('JWT_SECRET must be at least 32 characters'); process.exit(1); }

const pool = createPool(need('DATABASE_URL'));

const store = new Store();
const dataFile = process.env.DATA_FILE;
if (dataFile && existsSync(dataFile)) {
  store.restore(readFileSync(dataFile, 'utf8'));
  console.log(`Restored business-module state from ${dataFile}`);
}
// Foundation-layer data (tenants/org/users/roles/audit) lives in Postgres and persists
// across restarts on its own; seeding here is idempotent (see seed.ts), so it always runs
// regardless of whether DATA_FILE was restored.
const admin = await seedPlatform(pool, need('PLATFORM_ADMIN_EMAIL'), need('PLATFORM_ADMIN_PASSWORD'));
if (process.env.DEMO_SEED === 'true') await seedDemo(pool, store, admin, need('DEMO_OWNER_PASSWORD'));

let timer: NodeJS.Timeout | undefined;
const save = () => {
  if (!dataFile) return;
  const tmp = `${dataFile}.tmp`;
  writeFileSync(tmp, store.snapshot());
  renameSync(tmp, dataFile);
};

const port = Number(process.env.PORT ?? 8080);
const server = createApp(store, pool, secret, { corsOrigin: process.env.CORS_ORIGIN });
server.on('request', (req, res) => {
  if (req.method === 'GET' || req.method === 'OPTIONS') return;
  res.on('finish', () => { clearTimeout(timer); timer = setTimeout(save, 500); });
});
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { save(); process.exit(0); });
server.listen(port, () => {
  console.log(`DINEFLOW API listening on :${port}${dataFile ? ` (business-module state persisting to ${dataFile})` : ' (business-module state in-memory, lost on restart)'}`);
});
