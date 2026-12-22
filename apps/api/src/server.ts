import { createApp } from './app.ts';
import { assertRlsEnforced, createPool } from './db.ts';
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

const admin = await seedPlatform(pool, need('PLATFORM_ADMIN_EMAIL'), need('PLATFORM_ADMIN_PASSWORD'));
if (process.env.DEMO_SEED === 'true') await seedDemo(pool, admin, need('DEMO_OWNER_PASSWORD'));

const port = Number(process.env.PORT ?? 8080);
const server = createApp(pool, secret, { corsOrigin: process.env.CORS_ORIGIN });
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => { server.close(() => pool.end().finally(() => process.exit(0))); server.closeIdleConnections(); });
}
server.listen(port, () => console.log(`DINEFLOW API listening on :${port}`));
