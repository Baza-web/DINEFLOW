# Deployment

- Web app: `https://dineflow.baza-boutique.com` (Vercel, `apps/web`)
- API: `https://erpdineflow.baza-boutique.com` (Render, Docker, `render.yaml`)

Both need your own accounts. Nothing has been deployed from this repository yet.

## What it costs a month
Compared on 2026-12-23 for one small API container, one small PostgreSQL database and the web app. Only Vercel's figure was read on its live page; check the others at sign-up.

| Host | API | Database | Web app | About |
|---|---|---|---|---|
| Render | $7 | $6 plus storage, 3 days of point-in-time recovery | Free as a static site | $13 plus storage |
| Railway | $5, which includes $5 of use; more is charged by use | Counted in the same use | Same | $5 to $10, varies |
| DigitalOcean | $5 | $15.15 plus storage, daily backups | Free as a static site | $20 plus storage |
| Vercel, web app only | – | – | Free plan is for non-commercial use; Pro is $20 | $20 on top of one above |

## Before taking real orders
- Use a database plan with backups, and restore one backup to prove it works. Free Render databases expire and have none.
- Leave `DEMO_SEED` unset. It adds a demo group with a known password.
- Check the database plan name in `render.yaml` (`basic-256mb`) against what Render offers; it has not been tried.
- Card payments are recorded by staff and confirmed by hand. No payment gateway is connected (Gap G3).
- Service charge and tax use the rates each owner enters. Have a professional confirm them (Gap G5).

## 1. API on Render
1. Render → New → Blueprint → select this repo. It creates the API and a PostgreSQL 16 database.
2. Fill in `PLATFORM_ADMIN_EMAIL` and `PLATFORM_ADMIN_PASSWORD` (12 characters or more). They create the administrator on the first start only; changing them later changes nothing by itself. `JWT_SECRET` is generated.
3. Add the custom domain `erpdineflow.baza-boutique.com`, then create the CNAME Render shows at your DNS provider.
4. `https://erpdineflow.baza-boutique.com/health` should return `{"ok":true}`.

The container applies new database migrations each time it starts, before the API. The API will not start if its database role can bypass row-level security, because tenants would then see each other's data.

### The visitor's real address
Sign-in limits are kept per address, but behind a host's proxy every visitor seems to come from the proxy. `TRUSTED_PROXIES` is the number of proxies in front of the API. With `0`, the safe default, limits still work but all new devices share one address. To set it: sign in once with a wrong password, find the line `Sign-in refused` in the log, and count from the right in `forwardedFor` to your own address. If yours is last, use `1`. Too high a number lets strangers write their own address, so when in doubt leave `0`.

### Lost or stolen administrator password
Set the new `PLATFORM_ADMIN_EMAIL` and `PLATFORM_ADMIN_PASSWORD`, then run `npm run admin` where the API runs (on Render: the service's Shell). It signs everyone out of the administrator account and turns any other administrator off.

Run one instance. The sign-in limit is kept in memory, so each extra instance would have its own.

## 2. Web app on Vercel
1. Vercel → New Project → import this repo, **Root Directory** `apps/web`.
2. Environment variable: `VITE_API_URL=https://erpdineflow.baza-boutique.com`.
   Optional: `SITE_CONTACT_EMAIL` shows an "Ask for a demo" button on the website pages. The address becomes public. `SITE_URL` (for example `https://dineflow.baza-boutique.com`) adds link previews for social media and search engines.
3. Domains → add `dineflow.baza-boutique.com` and create the DNS record Vercel shows.
4. `CORS_ORIGIN` on the API must be exactly `https://dineflow.baza-boutique.com`.

## 3. Sign in
- Platform admin: restaurant group `platform`, with the email and password you set. Add restaurants from there.

## Local run
Needs Node 22.18 or later and PostgreSQL 16.
```
sudo -u postgres psql -c "CREATE ROLE dineflow LOGIN CREATEDB PASSWORD 'dineflow_dev'" -c "CREATE DATABASE dineflow_dev OWNER dineflow"
export DATABASE_URL=postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev
npm ci && npm run migrate
JWT_SECRET=<32+ characters> PLATFORM_ADMIN_EMAIL=a@b.c PLATFORM_ADMIN_PASSWORD=... DEMO_SEED=true DEMO_OWNER_PASSWORD=... CORS_ORIGIN=http://localhost:5173 npm start
cd apps/web && npm ci && npm run dev
```

A database that was migrated by hand before `npm run migrate` existed: run `node scripts/migrate.mjs --baseline 0008` once, naming the last migration it already has.

## Demo data
Fills an **empty, throwaway** database with a cart, a restaurant group, a hotel and a franchisee, by default 35 days of trading. Never use it on a database that will hold real business.
```
DATABASE_URL=... PLATFORM_ADMIN_EMAIL=... PLATFORM_ADMIN_PASSWORD=... DEMO_PASSWORD=... npm run demo [days]
```

## Website
The web app also serves `/restaurants` and `/hotels`. They go public with the first web deployment. The prices are in `apps/web/src/site/plans.ts` and `apps/api/src/seed.ts`; a test keeps the two equal.

## Tests
`npm test` gives every test file its own temporary database, because plans are shared by all tenants and the files define them differently. The database role needs `CREATEDB` and must not be a superuser. `npm run test:nodb` runs against the database in `DATABASE_URL` instead: quicker, but files can disturb each other.
