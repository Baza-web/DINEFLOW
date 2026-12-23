import { createApp } from './app.ts';
import { passwordProblem } from './auth.ts';
import { assertRlsEnforced, createPool } from './db.ts';
import { chargePastNights } from './hotel-pg.ts';
import { runMonitor } from './monitor.ts';
import { seedDemo, seedPlatform } from './seed.ts';

const need = (name: string) => {
  const v = process.env[name];
  if (!v) { console.error(`Missing required environment variable ${name}`); process.exit(1); }
  return v;
};

const secret = need('JWT_SECRET');
if (secret.length < 32) { console.error('JWT_SECRET must be at least 32 characters'); process.exit(1); }

const pool = createPool(need('DATABASE_URL'));
await assertRlsEnforced(pool);

const adminEmail = need('PLATFORM_ADMIN_EMAIL'), adminPassword = need('PLATFORM_ADMIN_PASSWORD');
if (passwordProblem(adminPassword, [adminEmail], 12)) { console.error('PLATFORM_ADMIN_PASSWORD must be at least 12 characters and not easy to guess'); process.exit(1); }
const admin = await seedPlatform(pool, adminEmail, adminPassword);
if (process.env.DEMO_SEED === 'true') await seedDemo(pool, admin, need('DEMO_OWNER_PASSWORD'));

const whole = (name: string, otherwise: number) => {
  const v = process.env[name]?.trim() || String(otherwise);
  if (!/^\d{1,5}$/.test(v)) { console.error(`${name} must be a whole number, not "${v}"`); process.exit(1); }
  return Number(v);
};
const port = whole('PORT', 8080);
const corsOrigin = process.env.CORS_ORIGIN?.trim().replace(/\/$/, '');
if (!corsOrigin) console.warn('CORS_ORIGIN is not set, so the web app cannot use this API from another address.');
else if (!/^https?:\/\/[^/]+$/.test(corsOrigin)) { console.error(`CORS_ORIGIN must be the address of the web app, such as https://app.example.com, not "${corsOrigin}"`); process.exit(1); }
const server = createApp(pool, secret, { corsOrigin, trustedProxies: whole('TRUSTED_PROXIES', 0) });
// Background work. A failure is logged and tried again next time; it never stops the API.
const every = (minutes: number, name: string, job: () => Promise<unknown>) => {
  let running = false;
  const go = async () => {
    if (running) return;
    running = true;
    try { await job(); } catch (e) { console.error(`${name} failed:`, e); } finally { running = false; }
  };
  void go();
  return setInterval(go, minutes * 60_000);
};
const jobs = [every(10, 'Night audit', () => chargePastNights(pool)), every(60, 'Monitor', () => runMonitor(pool))];

// Finishes what has started and takes nothing new. Connections are kept open between requests, so each
// has to be told to go; anything still running after 25 seconds is hanging.
let stopping = false;
server.prependListener('request', (_req, res) => { if (stopping) res.setHeader('connection', 'close'); });
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    jobs.forEach(clearInterval);
    server.close(() => pool.end().finally(() => process.exit(0)));
    server.closeIdleConnections();
    setTimeout(() => process.exit(1), 25_000).unref();
  });
}
server.listen(port, () => console.log(`DINEFLOW API listening on :${port}`));
