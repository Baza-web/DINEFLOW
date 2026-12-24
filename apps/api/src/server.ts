import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createApp } from './app.ts';
import { seedDemo, seedPlatform } from './seed.ts';
import { Store } from './store.ts';

const need = (name: string) => {
  const v = process.env[name];
  if (!v) { console.error(`Missing required environment variable ${name}`); process.exit(1); }
  return v;
};

const secret = need('JWT_SECRET');
if (secret.length < 32) { console.error('JWT_SECRET must be at least 32 characters'); process.exit(1); }

const store = new Store();
const dataFile = process.env.DATA_FILE;
if (dataFile && existsSync(dataFile)) {
  store.restore(readFileSync(dataFile, 'utf8'));
  console.log(`Restored state from ${dataFile}`);
} else {
  seedPlatform(store, need('PLATFORM_ADMIN_EMAIL'), need('PLATFORM_ADMIN_PASSWORD'));
  if (process.env.DEMO_SEED === 'true') seedDemo(store, need('DEMO_OWNER_PASSWORD'));
}

let timer: NodeJS.Timeout | undefined;
const save = () => {
  if (!dataFile) return;
  const tmp = `${dataFile}.tmp`;
  writeFileSync(tmp, store.snapshot());
  renameSync(tmp, dataFile);
};

const port = Number(process.env.PORT ?? 8080);
const server = createApp(store, secret, { corsOrigin: process.env.CORS_ORIGIN });
server.on('request', (req, res) => {
  if (req.method === 'GET' || req.method === 'OPTIONS') return;
  res.on('finish', () => { clearTimeout(timer); timer = setTimeout(save, 500); });
});
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { save(); process.exit(0); });
server.listen(port, () => {
  console.log(`DINEFLOW API listening on :${port}${dataFile ? ` (persisting to ${dataFile})` : ' (in-memory, data lost on restart)'}`);
});
