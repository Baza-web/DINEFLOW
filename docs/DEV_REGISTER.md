# Development Control Register

Statuses: Not Started · Partially Implemented · Tested · Requires Configuration · Requires Owner Approval

"Tested" means covered by the automated API suite (`npm test`, run in CI on every push). Web screens are checked by hand in a browser; there are no automated web tests in the repository.

## Built

| Area | What works | Status |
|---|---|---|
| Tenants and access | Row-level security on every tenant table, roles and permissions, plan modules and limits, append-only activity log | Tested |
| Accounts | Sign-in with a limit on failures, session renewal, change and reset password, turn access on and off | Tested |
| Platform console | Add restaurants, change plan and status, create franchise agreements | Tested |
| Organisation | Companies, brands, outlets | Tested |
| Menu | Items, categories, stations, price history, on/off sale, recipes with food cost | Tested |
| Orders and till | Dine-in, takeaway, pickup, delivery; table and note; discounts; part payments; refunds; void a declined card; receipt printing | Tested |
| Kitchen | Tickets per station that drive the order's status | Tested |
| Cash drawer | Open and close with a count, over and short, petty cash, banking, safe | Tested |
| Inventory | Receipts at average cost, counts, waste, transfers, automatic use by recipe, low and below-zero stock | Tested |
| Purchasing | Suppliers, orders with second-person approval, part deliveries, invoices matched to deliveries, supplier payments | Tested |
| Finance | Double-entry ledger with automatic posting, profit and loss, balance sheet, journal, expenses, reversals | Tested |
| Franchise | Flat and banded royalties with a minimum, booked by both sides | Tested |
| Dashboard | Sales by day, best sellers, payment types, outlets, things needing attention | Tested |
| Web app | A screen for each area above, on desktop and phone | Partially Implemented (no automated web tests) |
| Delivery pipeline | CI on every push; Docker image; Render and Vercel configuration | Requires Configuration (accounts: G2) |

## Not built

| Area | Needs |
|---|---|
| Card gateways, subscription billing | Provider accounts (G3) |
| WhatsApp, SMS, email, delivery platforms, AI features | Credentials (G4) |
| Tax and VAT, payroll | Rules confirmed by a professional in each country (G5) |
| Plan prices | Owner decision (G7) |
| Modifiers, combos, table plan, offline till | – |
| Employees and HR, shifts and rotas, reservations, loyalty, online ordering | – |
| Batches and expiry dates, production and central kitchen | – |
| Bank reconciliation, period close, several currencies in one tenant | – |
| Access limited to one outlet or brand per user | – |
| Multi-factor sign-in, monitoring, automated web tests | – |
| Franchise: ending an agreement, marking a statement paid, currency conversion | – |

Known limits of what is built are listed at the end of `ARCHITECTURE.md` §24.
