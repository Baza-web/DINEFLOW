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

**Status**: a real-Postgres foundation layer (tenants/subscriptions/org/users/roles/audit) now exists and is tested (`apps/api/src/foundation.ts`, `docs/ARCHITECTURE.md` §14), but the live app above (`server.ts`/`app.ts`) is **not yet wired to it** — it still runs entirely on the in-memory/snapshot store described here. Don't deploy expecting durable Postgres-backed data until that wiring milestone lands; `DATA_FILE` is still the only persistence in production today. Local Postgres setup for development: `sudo pg_ctlcluster 16 main start`, create a `dineflow`/`dineflow_dev` role+db, then run each file in `db/migrations/` in order; `DATABASE_URL` defaults to `postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev` for `npm test`.
