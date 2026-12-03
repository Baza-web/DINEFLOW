# Development Control Register

Statuses: Not Started · In Development · Implemented · Tested · Partially Implemented · Blocked · Requires Configuration · Requires Owner Approval · Production Approved

| Phase | Module / Feature | Backend | Database | Tests | Status |
|---|---|---|---|---|---|
| 1 | Architecture docs | – | – | – | Implemented |
| 1 | Tenant context from verified token | Implemented, Postgres-backed, live in `app.ts` (`createApp(store, pool, secret, opts)`) | Migration executed (G6); RLS gap found and fixed (0002) | Tested (44/44, full suite, including a from-scratch dry run) | Implemented |
| 1 | RBAC permission check | Live in `app.ts` via `F.checkAccess` | Migration executed | Tested | Implemented |
| 1 | Subscription entitlement gate | Live in `app.ts`, `checkAccess` mirrors the original status→module→permission order exactly | Migration executed | Tested, including plan-limit enforcement | Implemented |
| 1 | Audit log (append-only) | Live in `app.ts`/`foundation.ts`; immutability proven by a failing UPDATE, not JS `Object.freeze` | Migration executed, immutability trigger verified against a real attempted UPDATE | Tested | Implemented |
| 2 | Tenant onboarding, status lifecycle, plan change (platform admin) | Live in `app.ts` via `F.createTenant`/`setTenantStatus`/`setTenantPlan`/`getTenant`/`listTenants` | Migration executed | Tested | Implemented |
| 2 | Plan limits (companies, brands, outlets, users) | Live in `app.ts`/`foundation.ts`, all four entity types | Migration executed | Tested | Implemented |
| 2 | Billing, payments, invoices, resellers | – | – | – | Not Started (needs gateway, G3) |
| 3 | Companies, brands, outlets with tenant-checked hierarchy | Live in `app.ts`/`foundation.ts` (`createCompany`/`createBrand`/`createOutlet`/`listCompanies`/`listBrands`/`listOutlets`/`getOutlet`) | Migration executed; 0003 fixes a NOT NULL schema bug (company/brand/timezone/currency wrongly required on outlets) | Tested | Implemented |
| 3 | Roles/users, anti-privilege-escalation, immediate deactivation | Live in `app.ts`/`foundation.ts` (`listRoles`/`createRole`/`listUsers`/`createUser`/`deactivateUser`) | Migration executed | Tested | Implemented |
| 3 | MFA, regions, departments, employees/HR profiles, approval engine | – | – | – | Not Started |
| 4 | Menu items, price history (integer minor units) | Postgres-backed (`restaurant-pg.ts`), live in `restaurant.ts` | Migration executed (0004) | Tested (44/44 full suite) | Implemented |
| 4 | Orders: idempotent create, price snapshots, status machine, history | Postgres-backed, live in `restaurant.ts`; atomic per-tenant order numbering (`order_number_seq`) | Migration executed (0004) | Tested | Implemented |
| 4 | KDS tickets per station, order status driven by kitchen | Postgres-backed; cascade logic (sibling-ready check, order advancement) kept in `restaurant.ts`, exactly mirroring the original mutation-order semantics | Migration executed (0004) | Tested | Implemented |
| 4 | Payments: cash captured, others pending until verified; no overpay | Postgres-backed, live in `restaurant.ts` | Migration executed (0004) | Tested | Implemented (real gateway verification: G3) |
| 4 | Demo-seed restart-persistence bug (flagged end of last milestone) | Fixed: `seedDemo` creates menu items the same idempotent way as the tenant itself | Migration executed (0004) | Verified with a real process kill + restart against the same database (not just code review) | Implemented |
| 4 | Recipe-deduction race on concurrent new→preparing transitions (direct status route vs. KDS ticket route) | Fixed: `tryClaimConsumption` atomically claims the order via `UPDATE ... WHERE NOT consumed` | Migration executed (0004) | Reasoned/designed for; no concurrency-specific test added this milestone | Implemented |
| 4 | Modifiers, combos, taxes, discounts, refunds, split bill, tables, offline POS, receipts, cashier shifts | – | – | – | Not Started |
| 4 | Web app (Vite/React): login, POS & orders, kitchen display, menu, organisation | Implemented | – | Manually verified in browser (login → order); no automated UI tests | Partially Implemented |
| 4 | Deployable API entry, CORS, login rate limit, Dockerfile, render.yaml | Implemented | – | Tested (rate limit, login) | Requires Configuration (see docs/DEPLOYMENT.md) |
| 5–6 | Ingredients, stock receipts (weighted-average cost), adjustments with reasons, append-only movements | Implemented (in-memory) | Not yet in migration | Tested | Partially Implemented |
| 5–6 | Recipes (versioned), auto-deduction at kitchen start (once), order cost snapshot, food-cost report, low/negative stock flags | Implemented (in-memory) | Not yet in migration | Tested | Partially Implemented |
| 5–6 | Inventory web screen | Implemented | – | Build verified only | Partially Implemented |
| 5 | Suppliers, purchase orders (draft→approved→partial→received/cancelled), approval with segregation of duties, partial goods receipts at PO cost, over-receipt blocked | Implemented (in-memory/snapshot) | Not yet in migration | Tested | Partially Implemented |
| 5 | Inter-outlet stock transfers (value-preserving, no overdraw) and stock counts with variance posting | Implemented (in-memory/snapshot) | Not yet in migration | Tested | Partially Implemented |
| 5 | Supplier invoices and 3-way match, supplier payments, batches/expiry, FIFO, procurement web screen | – | – | – | Not Started |
| 1 | Durable state: atomic JSON snapshot/restore (`DATA_FILE`) | Implemented (interim) | – | Tested + restart verified | Partially Implemented (Postgres still required) |
| 9 | Double-entry ledger: default chart of accounts, balanced immutable journals, reversal, trial balance; auto-posting of payments (cash/clearing → sales), goods receipts (inventory → GRNI) and cost of goods | Implemented (in-memory/snapshot) | Not yet in migration | Tested | Partially Implemented |
| 9 | Tax/VAT, accounts payable and supplier invoices, bank reconciliation, fiscal periods and close, P&L/balance sheet, multi-currency, refunds, tenant-defined posting rules | – | – | – | Not Started |
| 1 | CI/CD: GitHub Actions runs migrations + forced-RLS assertion + test suite against a real Postgres service container on every push | Implemented | Three migrations proven against real Postgres 16, including a from-scratch dry run of the entire CI sequence | Tested (44/44 passing in CI config, dry-run verified locally on a brand-new DB) | Implemented |
| 1 | Test database isolation: `scripts/test-with-db.mjs` gives every test file its own disposable Postgres database (create, migrate, run, drop), avoiding cross-file plan-catalogue collisions | Implemented | n/a (infra) | Verified happy path (8/8 files) and failure path (nonzero exit, still cleans up) with a dummy failing test | Implemented |
| 1 | Framework decision (G1) | Decided: no framework/ORM adopted; added only the `pg` driver | – | – | Production Approved (engineering decision, documented in ARCHITECTURE.md §14) |
| 3 | ID-shape validation on client-supplied companyId/brandId/roleIds (currently a malformed non-UUID value throws a generic 400 `bad_request` instead of the specific `invalid_input`/`invalid_brand`/`invalid_role`) | Not started | n/a | Not tested (no current test exercises this) | Requires Follow-Up — known gap, documented in ARCHITECTURE.md §15, same HTTP status either way so nothing is currently broken |
| 1 | Monitoring, design system | – | – | – | Not Started |
| 7–15 | All other modules | – | – | – | Not Started |
