# DINEFLOW OS – Architecture (Phase 1)

Independent project. No code, data, credentials or infrastructure shared with any other ERP.

## 1. Stack (ADR-001)
| Layer | Choice | Reason |
|---|---|---|
| Language | TypeScript (Node 22+) | One language across API, web, PWA |
| API | Modular monolith, REST + OpenAPI; WebSockets for KDS | Simpler than microservices until scale demands otherwise |
| DB | PostgreSQL | Transactions, RLS, decimals, JSONB |
| Cache/queues | Redis + worker processes | Jobs, KDS fan-out, rate limiting |
| Web/PWA | Next.js + React, IndexedDB offline queue | Mobile-first, installable |
| Storage | S3-compatible object storage, tenant-prefixed keys | |

Phase 1 API skeleton (`apps/api`) is dependency-free (node:http, node:crypto) so it can be tested anywhere. Framework adoption (e.g. NestJS/Fastify) is an Owner/engineering decision before Phase 2.

## 2. Multi-tenancy (ADR-002)
**Decision: shared database, shared schema, `tenant_id` on every business table, enforced by PostgreSQL Row-Level Security**, with a path to database-per-tenant for large enterprise tenants (hybrid).

- Tenant ID is derived **server-side** from the verified session token. Request bodies/headers/query params are never trusted.
- Each request runs in a transaction with `SET LOCAL app.tenant_id = ...`; RLS policies compare `tenant_id` to that setting.
- Same rule for object storage prefixes, search indexes, background jobs, notifications, AI context and exports.
- Cross-tenant automated tests are mandatory (see `apps/api/test`).

## 3. Hierarchy
Platform → Reseller (optional) → Tenant (group) → Company → Brand → Region → Outlet → Department → Employee. Franchise owners are tenants-in-tenant with their own legal/financial boundary (Phase 12).

## 4. AuthZ model
RBAC (role → permission `module.resource.action`) plus ABAC scope (company/brand/region/outlet) and field-level restrictions for financial data (`finance.cost.view`). Enforced in the API layer only; frontend hiding is cosmetic. Subscription entitlements are checked after authN and before authZ.

## 5. Subscription/entitlements
Plans, modules and limits are data (tables `plans`, `plan_modules`, `plan_limits`), never constants. Subscription expiry restricts access; it never deletes data.

## 6. Money & stock integrity
Integer minor units or `NUMERIC` only; no floats. Posted ledger rows immutable (reversal entries). Idempotency keys on orders, payments, sync. Historical price/recipe/FX snapshots stored on the transaction.

## 7. Security
MFA, hashed passwords (scrypt in skeleton; argon2id in production), short-lived tokens, rate limiting, append-only audit log, secrets via environment/secret manager, TLS everywhere.

## 8. Environments & delivery
local → dev → staging → production, separate databases and secrets. CI runs tests + migrations on a scratch DB. Backups encrypted off-site; not "verified" until a restore is tested.

## 9. Module dependency map (build order)
Foundation → SaaS/Billing → Org/Users → Menu → POS/Orders/Tables/KDS → Suppliers/Inventory → Recipes/Costing → Production → Finance → HR/Payroll/Assets → CRM/Reservations/Loyalty/Online → Delivery/Catering → Franchise → Mobile/Integrations → AI/BI → Launch gates.
Key links: POS→Orders→KDS→Inventory(recipes)→Costing; Procurement→Inventory→Finance; POS→Finance; HR→Payroll→Finance.

## 10. Testing strategy
Unit + integration tests per module, mandatory cross-tenant and permission tests, POS offline/duplicate-sync tests, finance balancing tests, restore drills. Commercial gates 1–9 from the master spec apply.

## 11. Gap Register (external dependencies / owner decisions)
| # | Item | Status |
|---|---|---|
| G1 | ~~Framework choice (NestJS/Fastify) and ORM~~ — decided in practice (§14): stayed dependency-free, added only the `pg` driver (no ORM, no framework). Rationale: every business module (menu/orders/KDS, inventory, procurement, finance) is already built and tested directly on the `node:http` skeleton; adopting NestJS now would mean rewriting all of it rather than extending it, for no proven benefit. Revisit only if a concrete need (e.g. GraphQL, heavy DI) appears | Decided: raw `pg`, no framework |
| G2 | Hosting provider, domain, object storage | Needs Owner decision + credentials |
| G3 | Payment gateways (SaaS billing, POS) | Needs provider accounts/credentials |
| G4 | WhatsApp/SMS/email, delivery platforms, AI providers | Needs credentials; untested until supplied |
| G5 | Country tax/payroll/legal rules | Needs professional validation per country |
| G6 | ~~PostgreSQL not available~~ — resolved for local/CI: migration 0001 applies cleanly against real Postgres 16, RLS (including forced RLS) verified with cross-tenant insert/select proving isolation and fail-closed-with-no-context behaviour. Still open: a real staging/production Postgres instance (needs G2 hosting decision), and migrations for the business tables currently only living in the in-memory store (menu/orders/KDS/inventory/procurement/finance) | CI now enforced (`.github/workflows/ci.yml`); staging/prod DB pending G2 |
| G7 | Pricing of plans | Owner decision (data-driven, not hardcoded) |

## 12. Development Control Centre
See `DEV_REGISTER.md`.

## 13. Phase 0 milestone — real Postgres + CI
- Started a local PostgreSQL 16 instance; applied `db/migrations/0001_foundation.sql` against it with no errors.
- Proved row-level security with real cross-tenant data: tenant A can only see its own `companies` row, tenant B only its own, and a query with no `app.tenant_id` set returns zero rows (fails closed) — on `companies` **and** on `tenants` itself, since `tenants` also carries forced RLS keyed on its own `id`.
- Added `.github/workflows/ci.yml`: spins up a Postgres 16 service container, applies every file in `db/migrations/`, asserts (and fails the build if not true) that every tenant-scoped table still has RLS *and* forced RLS enabled, then runs the existing Node test suite.
- Deliberately did **not** touch the in-memory stores in `finance.ts`/`inventory.ts`/`procurement.ts`/`restaurant.ts` or rewrite the framework in this step — that's §14.

## 14. Foundation layer on real Postgres (this session)

**Found and fixed a real RLS gap before building on it.** The 0001 policies were `tenant_id = current_setting('app.tenant_id')::uuid`. In SQL, `NULL = anything` is never true, so platform-staff rows (`tenant_id IS NULL` — e.g. the platform super-admin user) could **never** match this policy and were permanently invisible under forced RLS, with no way to query them at all. Added `db/migrations/0002_platform_rls.sql`: the application must now set `app.tenant_id` to either a real tenant UUID (tenant-scoped transaction) or the literal string `'platform'` (explicit platform-admin transaction). Leaving it unset/empty still yields zero rows everywhere (fail-closed default unchanged) — only the explicit `'platform'` marker unlocks cross-tenant/NULL-tenant_id access, so a forgotten `SET LOCAL` still fails closed rather than silently granting broad access. Verified with real data: platform mode sees a tenant it doesn't "own" and a NULL-tenant_id user; unset context still sees zero rows on both `tenants` and `users`.

**Decided G1** (see table above): added only the `pg` driver (`^8.13.1`), no ORM/framework. New files:
- `apps/api/src/db.ts` — connection pool; `withTenant(pool, tenantId, fn)` runs `fn` in a transaction with `SET LOCAL app.tenant_id` bound as a parameter (never string-interpolated); `withPlatform(pool, fn)` does the same with the `'platform'` marker, for the /platform/* routes only, after an app-layer permission check — RLS here is a backstop, not the primary gate, because "list every tenant" has no single tenant to scope to.
- `apps/api/src/foundation.ts` — Postgres-backed equivalents of the in-memory `Store`'s foundation-entity methods: `seedPlans`, `createTenant`, `listTenants`, `setTenantStatus`, `setTenantPlan`, `findUserForLogin`, `permissionsForUser`, `checkAccess` (mirrors `authorize()`'s exact status→module→permission order), `createCompany` (with data-driven plan limits), `listCompanies`, `log`/`auditFor`.
- `apps/api/test/foundation-pg.test.ts` — 7 new tests against a **real** local Postgres (`DATABASE_URL`, defaults to `postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev` for local dev): platform login/permissions, tenant onboarding, status/module/permission gating, plan-limit enforcement, cross-tenant isolation, audit log, platform-wide tenant listing. All pass against a **freshly created, never-touched** database, not just the already-migrated dev one — verified by dry-running the entire CI sequence (fresh DB → both migrations → RLS check → `npm ci` → `npm test`) end to end.
- `db/migrations/0002_platform_rls.sql` (see above).
- `.github/workflows/ci.yml` updated: added `DATABASE_URL` for the service container's credentials and an `npm ci` step (now needed since `package.json` has a real dependency).

**Explicitly not done in this milestone** — scoped out because the blast radius is large and this slice needed to be provably correct on its own first:
- `app.ts`, `restaurant.ts`, `inventory.ts`, `procurement.ts`, `finance.ts` are **unchanged** and still run entirely on the in-memory `Store` (all 37 original tests pass unmodified, 44 total with the new ones). `authenticate()`/`authorize()` are called synchronously from ~40+ call sites across those five files; swapping them for the new async `foundation.ts` functions means making every one of those call sites (and the two existing test files' synchronous `store.x.set()` seeding) async, which is a large, cascading, separately-reviewable change in its own right.
- `foundation.ts` does not yet cover brands/outlets/roles/users CRUD or the HTTP route layer — only the subset needed to prove the auth/tenant/subscription/permission/audit pattern end-to-end on real Postgres.
- **Next milestone**: wire `app.ts`'s `createApp()` to use `foundation.ts` instead of the in-memory `Store` for authentication/authorization/org-hierarchy, converting the affected route handlers to `async`/`await` one file at a time, re-running the full suite after each file so a regression is caught immediately rather than at the end.
