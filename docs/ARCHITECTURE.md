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
| G1 | Framework choice (NestJS/Fastify) and ORM | Owner/engineering decision |
| G2 | Hosting provider, domain, object storage | Needs Owner decision + credentials |
| G3 | Payment gateways (SaaS billing, POS) | Needs provider accounts/credentials |
| G4 | WhatsApp/SMS/email, delivery platforms, AI providers | Needs credentials; untested until supplied |
| G5 | Country tax/payroll/legal rules | Needs professional validation per country |
| G6 | ~~PostgreSQL not available~~ — resolved for local/CI: migration 0001 applies cleanly against real Postgres 16, RLS (including forced RLS) verified with cross-tenant insert/select proving isolation and fail-closed-with-no-context behaviour. Still open: a real staging/production Postgres instance (needs G2 hosting decision), and migrations for the business tables currently only living in the in-memory store (menu/orders/KDS/inventory/procurement/finance) | CI now enforced (`.github/workflows/ci.yml`); staging/prod DB pending G2 |
| G7 | Pricing of plans | Owner decision (data-driven, not hardcoded) |

## 12. Development Control Centre
See `DEV_REGISTER.md`.

## 13. Phase 0 milestone — real Postgres + CI (this session)
- Started a local PostgreSQL 16 instance; applied `db/migrations/0001_foundation.sql` against it with no errors.
- Proved row-level security with real cross-tenant data: tenant A can only see its own `companies` row, tenant B only its own, and a query with no `app.tenant_id` set returns zero rows (fails closed) — on `companies` **and** on `tenants` itself, since `tenants` also carries forced RLS keyed on its own `id`.
- Added `.github/workflows/ci.yml`: spins up a Postgres 16 service container, applies every file in `db/migrations/`, asserts (and fails the build if not true) that every tenant-scoped table still has RLS *and* forced RLS enabled, then runs the existing Node test suite.
- Deliberately did **not** touch the in-memory stores in `finance.ts`/`inventory.ts`/`procurement.ts`/`restaurant.ts` or rewrite the framework — that depends on the G1 decision (NestJS+Prisma vs. staying dependency-free with raw `pg`) and touches every already-tested module, so it's scoped as its own milestone.
