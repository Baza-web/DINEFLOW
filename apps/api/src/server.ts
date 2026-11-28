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
seedPlatform(store, need('PLATFORM_ADMIN_EMAIL'), need('PLATFORM_ADMIN_PASSWORD'));
if (process.env.DEMO_SEED === 'true') seedDemo(store, need('DEMO_OWNER_PASSWORD'));

const port = Number(process.env.PORT ?? 8080);
createApp(store, secret, { corsOrigin: process.env.CORS_ORIGIN }).listen(port, () => {
  console.log(`DINEFLOW API listening on :${port}`);
});
