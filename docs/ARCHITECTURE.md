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

**Not done in this milestone** (that's §15):
- `app.ts`, `restaurant.ts`, `inventory.ts`, `procurement.ts`, `finance.ts` were unchanged and still ran entirely on the in-memory `Store`.
- `foundation.ts` didn't yet cover brands/outlets/roles/users CRUD or the HTTP route layer.

## 15. The live app is now wired to Postgres for everything foundation.ts covers

`app.ts`'s `createApp(store, pool, secret, opts)` (note the new `pool` parameter) now resolves authentication, authorization, org hierarchy and users/roles entirely through `foundation.ts`/real Postgres. The in-memory `Store` is used **only** for menu/orders/KDS/payments (`restaurant.ts`), ingredients/stock/recipes (`inventory.ts`), suppliers/purchase-orders (`procurement.ts`), and accounts/journal (`finance.ts`) — none of which have a migration yet. All 44 tests pass, including a from-scratch dry run (fresh database, both migrations applied, full suite) matching exactly what CI does.

**Test database isolation was a prerequisite, not optional.** Plans are a single global, non-tenant-scoped catalogue by design (matching real SaaS plan-catalogue semantics), but different test files define the same plan code (`pro`, `enterprise`) with *different* module lists — correct when each file had its own private in-memory `Store()`, a collision risk once every test-file process shares one real database. Fixed with `scripts/test-with-db.mjs`: creates a fresh, disposable database **per test file**, applies every migration, runs that file, drops the database. `npm test` now runs this wrapper; `npm run test:nodb` keeps the old direct invocation for fast iteration against whatever `DATABASE_URL` is already set (reintroduces the collision risk, so it's not the real gate). Requires `PGUSER` to have `CREATEDB` — already true in CI (the official `postgres` image's bootstrap user is a superuser), granted explicitly in local dev (`ALTER ROLE dineflow CREATEDB`, see `docs/DEPLOYMENT.md`).

**A second genuine schema bug, found before it could cause harm**: `db/migrations/0001_foundation.sql` declared `outlets.company_id`, `brand_id`, `timezone` and `currency` all `NOT NULL`, but the real application model (`store.ts`'s `Outlet` type, and actual test usage — outlets are routinely created with no brand at all) always treated company/brand as optional and never tracked outlet-level timezone/currency anywhere. Fixed with `db/migrations/0003_outlet_optional_fields.sql` (drops the `NOT NULL` constraints) rather than inventing placeholder values to force-fit the old schema.

**A third bug, found while wiring the login route**: `findUserForLogin`'s lenient "accept a unique tenant name" path tried `WHERE id = $1` against the `uuid`-typed `tenants.id` column using a plain name string (e.g. `"login co"`) — Postgres throws on the invalid UUID cast rather than just finding no row, which surfaced as a generic 400 instead of falling through to the name-based lookup. Fixed by checking the input looks like a UUID before attempting that query.

**New `foundation.ts` functions this milestone**: `getUserById`, `logLogin`, `getTenant`, `seedPlatformAdmin`, `createBrand`/`listBrands`, `createOutlet`/`listOutlets`/`getOutlet`, `listRoles`/`createRole`, `listUsers`/`createUser`/`deactivateUser`, `planIncludesModule`. All list/create/get functions alias snake_case SQL columns to the camelCase shape the existing HTTP API and web frontend already depend on (`tenant_id AS "tenantId"` etc.) — this was a real, easy-to-miss class of bug: the first version of several of these functions returned raw snake_case, which silently breaks response shape (caught by an existing test asserting `outlet.companyId` on a creation response, and would otherwise have broken the web app too).

**Cross-module fallout fixed**: `restaurant.ts`, `inventory.ts` and `procurement.ts` all validated outlet existence via `store.outletFor(...)` (now permanently empty) and `finance.ts`'s `autoPost` read plan/subscription data via `store.plans`/`store.subscriptions` (same problem) to decide whether to post automatically. Both are now Postgres-backed (`F.getOutlet`, `F.planIncludesModule`), with `autoPost`/`consumeOrder`/`postSale` made async and `pool` threaded through the shared `Deps` interface.

**Production wiring**: `server.ts` and `seed.ts` updated — `seedPlatform`/`seedDemo` now seed real Postgres (idempotent: safe to run on every boot, checked by booting the server twice against the same fresh database and confirming no duplicate demo tenant). Verified end-to-end outside the test suite: booted `server.ts` against a fresh database, logged in as both the platform admin and the demo tenant owner, confirmed menu items (in-memory) and outlets (Postgres, correct camelCase) both render correctly.

**Known residual gap, not fixed in this milestone**: `createBrand`/`createOutlet`/`createUser` accept client-supplied `companyId`/`brandId`/`roleIds` and query them directly against `uuid` columns without first checking they're UUID-shaped, the same class of bug as the login fix above. A malformed (non-UUID) id in these fields throws a Postgres type-cast error, caught by `app.ts`'s blanket `catch { send(res, 400, {error:'bad_request'}) }` — so the HTTP status code is still 400 as originally intended, but the `error` field reads `'bad_request'` instead of the more specific `'invalid_input'`/`'invalid_brand'`/`'invalid_role'`. No current test exercises this (all tests pass real ids obtained from prior responses), so nothing is failing, but it's a real, narrow fidelity gap worth closing in a follow-up rather than something to claim is fully handled.

**Still in-memory, unchanged**: `restaurant.ts`, `inventory.ts`, `procurement.ts`, `finance.ts`'s own domain data (menu items, orders, tickets, payments, ingredients, stock, recipes, suppliers, purchase orders, accounts, journal entries) - no migration exists for these yet.

## 16. Menu/orders/KDS/payments moved to Postgres; the restart-persistence bug is fixed

`db/migrations/0004_restaurant.sql` adds `menu_items`/`menu_item_prices` (price history, same "latest row wins, history kept, existing order lines keep their own snapshot" model as before), `orders`/`order_status_history`/`order_lines`, `kds_tickets` (a line's `ticket_id` links it to the one station ticket it was routed to - no separate ticket-lines table needed), `payments`, and `order_number_seq` (atomic per-tenant order numbering via an upsert-increment, avoiding a race on `MAX(number)+1`). Same RLS pattern as 0001/0002. `apps/api/src/restaurant-pg.ts` is the new Postgres-backed module (mirrors `foundation.ts`'s shape); `restaurant.ts` keeps all its business-transition logic (status machine, payment capture rules, ticket-cascade logic) but now calls into it instead of the in-memory `Store`.

**The bug flagged at the end of the last milestone is fixed and proven, not just patched.** `seedDemo` previously created menu items directly in the in-memory store, so a server restart left an existing-in-Postgres demo tenant with its menu items silently gone. Menu items are now created via `RPG.createMenuItem` inside the same idempotency check as the tenant itself. Verified with a real process kill and restart (not just by reading the code): booted against a fresh database with `DEMO_SEED=true`, confirmed 4 demo menu items existed, killed the server process, restarted it against the same database, confirmed still exactly 4 items with the same names - no duplicates, nothing lost.

**A genuine concurrency bug caught and fixed before it could ship**: the in-memory version's `consumeOrder` set `order.consumed = true` synchronously as its very first line (before any `await`), which made it effectively atomic for free under Node's single-threaded event loop. Translating this naively to "read `consumed`, do work, write `consumed`" against Postgres reintroduces a real race: the direct order-status route and the KDS ticket route can both trigger the same new→preparing transition, and two concurrent requests could both pass a "read consumed=false" check before either writes true, double-deducting recipe stock. Fixed with `tryClaimConsumption`: a single `UPDATE orders SET consumed = true WHERE id = $1 AND NOT consumed RETURNING ...` - only one concurrent caller can ever see a returned row for the same order, by construction.

**Cross-module fallout, same pattern as last milestone**: `inventory.ts`'s recipe routes (menu-item existence check) and food-cost report (consumed-orders-with-lines query) now read Postgres via `restaurant-pg.ts` instead of the in-memory store; `finance.ts` needed no changes at all, since `autoPost` only ever receives pre-computed amounts from its callers and never reads order/payment data itself.

**Test files needed zero content changes.** `restaurant.test.ts` and `inventory.test.ts` only ever exercised this domain through the HTTP API, never by reading `Store` internals directly in assertions (unlike `tenant-isolation.test.ts` in the previous milestone) - so the exact same test files pass unmodified against the new Postgres-backed implementation. All 44 tests pass, verified twice in separate full runs (each against entirely fresh per-file databases, since that's what `scripts/test-with-db.mjs` always does), with no leaked test databases afterward.

**Still in-memory, unchanged**: `inventory.ts`'s own domain (ingredients, stock balances, movements, recipes), `procurement.ts` (suppliers, purchase orders), `finance.ts` (accounts, journal entries) - no migration exists for these yet.

## 17. Inventory's own entities (ingredients/stock/movements/recipes) moved to Postgres

`db/migrations/0005_inventory.sql` adds `ingredients`, `stock_balances` (one row per outlet+ingredient, weighted-average costing, `qty` allowed to go negative - a sale is never blocked for lack of stock), `movements` (append-only, `ref` stored as plain `text` rather than a typed FK since procurement's purchase-order ids are still in-memory, non-UUID strings), and `recipes` (versioned - every save is a new row, never an overwrite). `recipes` has no `tenant_id`/RLS of its own, same precedent as `order_lines`/`order_status_history` in migration 0004: it's reached only via a `menu_item_id` whose ownership the caller already verified (`RPG.menuItemExists`) before touching the table. `apps/api/src/inventory-pg.ts` is the new Postgres-backed module; `inventory.ts` and `procurement.ts`'s goods-receipt path now call into it instead of the in-memory `Store`.

**A real concurrency class this migration had to design around, not just patch after the fact.** The in-memory version's stock-balance read-modify-write (`bal.qty += ...; bal.valueMinor += ...`) was atomic for free under Node's single-threaded event loop - no `await` ever separated the read from the write. Against real Postgres, two concurrent requests touching the SAME `(outlet, ingredient)` balance (e.g. a stock receipt landing while an order is being prepared) run on separate connections and genuinely race. Every function that computes a new balance from the old one (`postAdjustment`, `postStockCount`, `postTransfer`, `consumeIngredient`) locks the balance row with `SELECT ... FOR UPDATE` in the same transaction as its final `UPDATE`, so a second transaction touching the same row blocks until the first commits - the same atomicity discipline as last milestone's `tryClaimConsumption`, applied here to stock balances. `postReceipt` doesn't need this: its math depends only on the new movement's own qty/cost, never on the balance's prior state, so it's a single atomic upsert instead.

**A second, more subtle concurrency bug this same discipline caught before it shipped**: a naive lock-ordering for `postTransfer` (lock the "from" balance, then the "to" balance) would deadlock under two concurrent transfers running in *opposite* directions between the same pair of outlets (transfer A locks outlet-1 then waits on outlet-2; transfer B has already locked outlet-2 and waits on outlet-1). Fixed by always locking the two balance rows in a canonical order (sorted by outlet id) regardless of transfer direction, so opposite-direction transfers can never deadlock on each other.

**A real discrepancy caught by re-reading the original code line-by-line before translating it, not after**: a transfer's source-side balance update (`src.valueMinor -= value`) is the one case in the whole module with no `Math.max(0, ...)` clamp and no zeroing-at-qty-zero - unlike adjustments/counts/consumption, which all clamp. This is safe in the original because `insufficient_stock` is checked first (transfers, unlike sales, are blocked when stock is short, so the source can never go negative), but an initial draft of the Postgres port applied the same clamp-and-zero pattern used everywhere else, which would have silently diverged from the original's exact arithmetic at the qty-reaches-exactly-zero boundary. Caught and fixed before committing by re-deriving the original's exact behaviour from the actual code (`git show HEAD:apps/api/src/inventory.ts`) rather than from memory of having read it.

**Cross-module fallout, same pattern as the last two milestones**: `procurement.ts`'s goods-receipt path now calls `IPG.postReceipt` (async, threaded `pool` through, already available on `Deps`) instead of the in-memory `postReceipt`, and its purchase-order-line validation now looks up ingredients via `IPG.getIngredient` instead of `store.scopedGet`. `finance.ts` needed no changes - verified, not assumed: it never reads inventory data directly.

**Test files needed zero content changes.** `inventory.test.ts` and `procurement.test.ts` only ever exercise this domain through the HTTP API, never by reading `Store` internals directly in assertions - so both pass unmodified against the new Postgres-backed implementation. All 44 tests pass, verified in two separate full runs against entirely fresh per-file databases, no leaked test databases afterward.

**Verified end-to-end outside the test suite, against a fresh database**: created an ingredient, received 100 units at a total cost of LKR 100.00, set a recipe (2 units per order line), placed a real order for 3 of that menu item, progressed it to "preparing" through the real HTTP API (triggering `consumeOrder`), and confirmed stock dropped from 100 to 94 with `valueMinor` reduced proportionally (10000 → 9400, preserving the LKR 1.00/unit cost), exactly one consumption movement recorded (`qty: -6, valueMinor: -600`), and the order's `costMinor` correctly set to 600 - the full chain proven working, not just unit-tested in isolation.

**Still in-memory, unchanged**: `procurement.ts`'s own domain (suppliers, purchase orders), `finance.ts` (accounts, journal entries) - no migration exists for these yet.

## 18. Procurement's own entities (suppliers/purchase orders) moved to Postgres

`db/migrations/0006_procurement.sql` adds `suppliers`, `purchase_order_number_seq` (atomic per-tenant PO numbering, same upsert-increment pattern as `order_number_seq` in 0004), `purchase_orders`, `purchase_order_lines` (`received_qty <= qty` enforced at the database level too, as a backstop alongside the application's own over-receipt check), and `purchase_order_receipt_keys` (a dedicated existence table for receipt idempotency rather than a `text[]` column on `purchase_orders` - checking "has this key been used" is a single indexed lookup/insert instead of an array scan). `purchase_order_lines`/`purchase_order_receipt_keys` have no `tenant_id`/RLS of their own, same precedent as `order_lines` and `recipes`: reached only via a `purchase_order_id` whose tenant ownership the caller already verified.

`apps/api/src/procurement-pg.ts` is the new Postgres-backed module. It stays a thin data layer - `procurement.ts` keeps all the business-transition logic (segregation of duties on approve, status-transition validity, what counts as "fully received") and now calls into the new module instead of the in-memory `Store`, exactly mirroring the `restaurant.ts`/`restaurant-pg.ts` split from migration 0004.

**Cross-module fallout checked fresh, not assumed from precedent**: `procurement.ts` already called `IPG.postReceipt`/`IPG.getIngredient` (inventory-pg.ts) from the previous milestone - those calls are unchanged. `finance.ts` was checked specifically for procurement/supplier/PO reads (not just assumed clean because inventory was): confirmed `autoPost` only ever receives pre-computed amounts from its callers (the goods-receipt value is computed in `procurement.ts` before the call) and never reads procurement data itself - no changes needed. `app.ts` and `restaurant.ts` were checked too: `app.ts` only references the `proc.*` permission-string constants, never procurement data; `restaurant.ts` has no procurement references at all.

**Test files needed zero content changes.** `procurement.test.ts` only ever exercises this domain through the HTTP API, never by reading `Store` internals directly in assertions - checked fresh, not assumed - so it passes unmodified against the new Postgres-backed implementation. All 44 tests pass, verified in two separate full runs against entirely fresh per-file databases, plus one more full migration-from-scratch dry run (all six migration files applied in order to a brand-new database with zero errors, every tenant-scoped table still forced-RLS), no leaked test databases afterward.

**Verified end-to-end outside the test suite, against a fresh database, through the real HTTP API**: created a supplier and a two-line purchase order (1000g flour @ 50/unit, 500g sugar @ 80/unit - `totalMinor` correctly 90000), confirmed the creator is blocked from approving their own PO (`403 segregation_of_duties`) and a different user can, partially received 400g of flour only (PO status → `partial`, flour stock → exactly 400 at PO cost, sugar untouched), confirmed over-receiving the remaining 600g (requesting 601g) is rejected (`over_receipt`), received the remainder of both lines in one request (PO status → `received`, flour → full 1000, sugar → full 500 at its own PO cost), replayed an already-used idempotency key and confirmed it's a no-op returning current state rather than double-receiving, and confirmed receiving against an already-`received` PO is rejected - the full lifecycle proven working for real, not just unit-tested in isolation.

**One loose end flagged, not cleaned up (out of scope for this milestone)**: `store.ts`'s `suppliers`/`purchaseOrders` Maps and the `Supplier`/`PoLine`/`PurchaseOrder` interfaces are now fully dead code - nothing in the codebase references them anymore. Left alone since removing them wasn't part of this migration's scope and they're inert, not harmful.

**Still in-memory, unchanged**: `finance.ts` (accounts, journal entries) - now the only major business-domain module left in-memory.

**Next milestone**: migrations + Postgres-backed storage for finance's own ledger (accounts, journal entries) - the chart of accounts, balanced immutable journals, and auto-posting currently targeted by `autoPost` calls from `restaurant.ts`/`inventory.ts`/`procurement.ts`. This closes out the business-domain migration entirely.

## 19. Subscription tiers: Street / Pro / Enterprise (product decision, Basith)

The plan catalogue (already data-driven, never hardcoded - see `apps/api/src/seed.ts`'s `DEFAULT_PLANS`) was restructured into three tiers spanning the full range from a single roadside vendor to a multi-million-dollar franchise group:

- **Street** (`code: 'street'`) - a single-outlet vendor (a roadside chai stall, a small cafe). Modules: `organisation`, `pos` only - no inventory/procurement/finance, since this tier isn't doing formal costing or accounting and forcing that complexity on it would defeat the point of "basic." Limits: 1 company/brand/outlet, 2 users.
- **Pro** (`code: 'pro'`, replaces the old `growth` code) - a real multi-outlet restaurant business. Full operational stack (inventory, procurement, finance). Limits: 3 companies, 5 brands, 10 outlets, 50 users.
- **Enterprise** (`code: 'enterprise'`, unchanged) - multi-million-dollar franchise groups, no limits. Franchise-specific modules (royalty engine, etc., once built) land here first.

Module gating required no code changes beyond the plan data itself - `checkAccess`'s existing status→module→permission order (see `foundation.ts`) already enforces this correctly regardless of a tenant's role permissions. Verified for real, not just by reading the code: booted a fresh database, onboarded a tenant on `street`, confirmed `GET /menu/items` succeeds (200) while `GET /ingredients`, `GET /suppliers`, and `GET /accounts` are all correctly rejected with `402 module_not_available`.

The old `starter`/`growth` plan codes only ever existed in `seed.ts`'s production seed data - test files each seed their own independent, differently-coded plan fixtures against their own disposable databases (established in the test-isolation milestone), so this rename required no test changes.

**Open question, not yet resolved**: Basith asked to "get the logic from gem SaaS" for this tiering - unclear what "gem SaaS" refers to (possibly a mishearing/mistranscription of "gym SaaS," whose per-location tiering is structurally similar to what was built here, but not confirmed). The tier structure above was built from this project's own SaaS-pricing research (`research_notes/`) and the existing plan architecture, not from a specific named reference. Revisit if Basith clarifies what was meant and it implies a different structure.
