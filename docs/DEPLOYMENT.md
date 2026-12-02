# Deployment

- Frontend: `https://dineflow.baza-boutique.com`
- Backend API: `https://erpdineflow.baza-boutique.com` (hostnames are case-insensitive)

Frontend: Vercel (`apps/web`). API: Render (Docker, `render.yaml`). Both need your accounts; nothing here has been deployed yet.

## Important limitation
The API currently keeps data **in memory**. Every restart/redeploy loses all tenants, orders and menu changes (the platform admin and optional demo group are re-seeded from env vars). Use it for demos only. Do not take real orders until the PostgreSQL storage layer is built (see Gap Register G6).

## 1. API on Render
1. Render → New → Blueprint → select this repo (`render.yaml`).
2. Set the prompted env vars: `PLATFORM_ADMIN_EMAIL`, `PLATFORM_ADMIN_PASSWORD`, `DEMO_OWNER_PASSWORD` (use strong unique values). `JWT_SECRET` is generated.
3. Set `DEMO_SEED=false` for any non-demo environment.
4. Add custom domain `erpdineflow.baza-boutique.com` in Render, then create the CNAME it shows at your DNS provider.
5. Check `https://erpdineflow.baza-boutique.com/health` returns `{"ok":true}`.

## 2. Frontend on Vercel
1. Vercel → New Project → import this repo, **Root Directory** `apps/web`.
2. Environment variable: `VITE_API_URL=https://erpdineflow.baza-boutique.com`.
3. Domains → add `dineflow.baza-boutique.com`; create the DNS record Vercel shows (usually `CNAME dineflow → cname.vercel-dns.com`).
4. `CORS_ORIGIN` on the API must equal `https://dineflow.baza-boutique.com` exactly.

## 3. Sign in
- Restaurant group: `DINEFLOW Demo Group`, email `owner@demo.dineflow`, password = your `DEMO_OWNER_PASSWORD`.
- Platform admin (API only for now): tenant `platform`, `PLATFORM_ADMIN_EMAIL` / `PLATFORM_ADMIN_PASSWORD`.

## Local run
```
JWT_SECRET=<32+ chars> PLATFORM_ADMIN_EMAIL=a@b.c PLATFORM_ADMIN_PASSWORD=... DEMO_SEED=true DEMO_OWNER_PASSWORD=... CORS_ORIGIN=http://127.0.0.1:5173 node apps/api/src/server.ts
cd apps/web && npm install && VITE_API_URL=http://localhost:8080 npm run dev
```

## Persistence (interim)

Set `DATA_FILE` (render.yaml uses `/data/dineflow.json` on a persistent disk; disks need a paid Render instance). State is snapshotted after each write and on shutdown, and restored on boot. This is a single-instance stop-gap: no concurrent instances, and a hard crash can lose up to ~0.5s of writes. Postgres (Gap G6) remains the production target.

**Status**: a real-Postgres foundation layer (tenants/subscriptions/org/users/roles/audit) now exists and is tested (`apps/api/src/foundation.ts`, `docs/ARCHITECTURE.md` §14). Local Postgres setup for development: `sudo pg_ctlcluster 16 main start`, create a `dineflow`/`dineflow_dev` role+db, then run each file in `db/migrations/` in order; `DATABASE_URL` defaults to `postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev` for ad-hoc use.

### Test database isolation

`npm test` runs `scripts/test-with-db.mjs`, which creates a fresh, disposable Postgres database **per test file** (applies all migrations, runs that one file, drops the database), rather than pointing every test file at one shared database. This is necessary because plans are a single global, non-tenant-scoped catalogue by design, and different test files intentionally define the same plan code (e.g. `pro`) with different module lists — sharing one physical database across test-file processes would make whichever file's seed ran last silently overwrite the others.

This requires `PGUSER` to have `CREATEDB`:
- **Local dev**: the manually-created `dineflow` role does not have it by default — grant it once: `sudo -u postgres psql -c "ALTER ROLE dineflow CREATEDB;"`
- **CI**: no action needed — the official `postgres` Docker image's bootstrap user (`POSTGRES_USER`) is created as a superuser by `initdb`, so it already has `CREATEDB`.

For quick iteration without the per-file database overhead (e.g. while writing a single test), `npm run test:nodb` runs the old direct `node --test apps/api/test/*.test.ts` against whatever `DATABASE_URL` is already set — useful for a fast inner loop, but it reintroduces the shared-database collision risk above, so the real gate is always `npm test`.
