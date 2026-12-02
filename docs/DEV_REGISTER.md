# Development Control Register

Statuses: Not Started · In Development · Implemented · Tested · Partially Implemented · Blocked · Requires Configuration · Requires Owner Approval · Production Approved

| Phase | Module / Feature | Backend | Database | Tests | Status |
|---|---|---|---|---|---|
| 1 | Architecture docs | – | – | – | Implemented |
| 1 | Tenant context from verified token (skeleton) | Implemented | Migration written, not executed (G6) | Tested (in-memory) | Partially Implemented |
| 1 | RBAC permission check | Implemented | Migration written | Tested | Partially Implemented |
| 1 | Subscription entitlement gate | Implemented | Migration written | Tested | Partially Implemented |
| 1 | Audit log (append-only) | Implemented (in-memory) | Migration with immutability trigger | Tested | Partially Implemented |
| 2 | Tenant onboarding, status lifecycle, plan change (platform admin) | Implemented (in-memory) | Schema covers tenants/subscriptions | Tested | Partially Implemented |
| 2 | Plan limits (companies, brands, outlets, users) | Implemented | plan_limits | Tested | Partially Implemented |
| 2 | Billing, payments, invoices, resellers | – | – | – | Not Started (needs gateway, G3) |
| 3 | Companies, brands, outlets with tenant-checked hierarchy | Implemented | Migration written | Tested | Partially Implemented |
| 3 | Roles/users, anti-privilege-escalation, immediate deactivation | Implemented | Migration written | Tested | Partially Implemented |
| 3 | MFA, regions, departments, employees/HR profiles, approval engine | – | – | – | Not Started |
| 4 | Menu items, price history (integer minor units) | Implemented (in-memory) | Not yet in migration | Tested | Partially Implemented |
| 4 | Orders: idempotent create, price snapshots, status machine, history | Implemented (in-memory) | Not yet in migration | Tested | Partially Implemented |
| 4 | KDS tickets per station, order status driven by kitchen | Implemented (in-memory) | Not yet in migration | Tested | Partially Implemented |
| 4 | Payments: cash captured, others pending until verified; no overpay | Implemented (in-memory) | Not yet in migration | Tested | Partially Implemented (real gateway verification: G3) |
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
| 1 | CI/CD: GitHub Actions runs migrations + forced-RLS assertion + test suite against a real Postgres service container on every push | Implemented | Migration proven against real Postgres 16 (local) | Tested (37/37 passing in CI config, dry-run verified locally) | Implemented |
| 1 | Monitoring, design system | – | – | – | Not Started |
| 7–15 | All other modules | – | – | – | Not Started |
