# Development Control Register

Statuses: Not Started · Partially Implemented · Tested · Requires Configuration · Requires Owner Approval

"Tested" means covered by the automated API suite (`npm test`, run in CI on every push). Web screens are checked by hand in a browser; there are no automated web tests in the repository.

## Built

| Area | What works | Status |
|---|---|---|
| Tenants and access | Row-level security on every tenant table, roles and permissions, plan modules and limits, append-only activity log | Tested |
| Accounts | Sign-in with limits that strangers cannot use to lock an owner out, session renewal, change and reset password for staff, owners and the platform administrator, turn access on and off | Tested |
| Platform console | Add restaurants, change plan and status, reset an owner's password, start and end franchise agreements | Tested |
| Organisation | Companies, brands, outlets | Tested |
| Menu | Items, categories, stations, price history, on/off sale, recipes with food cost; options with extra prices and stock use; combos | Tested |
| Orders and till | Dine-in, takeaway, pickup, delivery; table; notes per order and per dish; options and combos; discounts; part payments; refunds; void a declined card; receipt printing; selling without internet | Tested |
| Kitchen | Tickets per station that drive the order's status | Tested |
| Cash drawer | Open and close with a count, over and short, petty cash, banking, safe | Tested |
| Inventory | Receipts at average cost, counts, waste, transfers, automatic use by recipe, low and below-zero stock | Tested |
| Purchasing | Suppliers, orders with second-person approval, part deliveries, invoices matched to deliveries, supplier payments | Tested |
| Finance | Double-entry ledger with automatic posting, profit and loss, balance sheet, journal, expenses, reversals | Tested |
| Franchise | Monthly flat and banded royalties with a minimum, booked by both sides, payment recorded by each side | Tested |
| Hotel | Room types, seasonal and weekend prices, bookings, check-in and out, moves and longer stays, guest bills, orders signed to the room, housekeeping with supplies, occupancy | Tested |
| Service charge and tax | Owner's own rates per outlet, on orders, receipts, guests' phones, offline sales and hotel bills; in the books and a report | Tested (rates need confirming by a professional, G5) |
| Ordering from the guest's phone | QR codes per table and counter, menu only or ordering, staff accept or decline, live progress for the guest, printable sheet | Tested |
| Codes for everything | Scan orders, receipts, bookings, reservations, tables, rooms and shelf labels with one button; guests follow orders and bookings, and ask for things from their room | Tested (camera reading needs a try on real phones) |
| Putting mistakes right | Undo drawer cash, recount a drawer, cancel invoices and deliveries, supplier credits, correct guest payments, undo a check-in, give back a kept deposit. History kept, books reversed | Tested |
| Reservations | Tables by area, best-fitting free table, seat, move, no-show, returning guests | Tested |
| Monitor | Hourly check of every tenant's books, stock, cash and bookings | Tested |
| Demo data | A cart, a restaurant group, a hotel and a franchisee (`npm run demo`) | Partially Implemented (run by hand; checked by the monitor) |
| Website | `/restaurants` and `/hotels`, with prices | Requires Owner Approval (not published) |
| Dashboard | Sales by day, best sellers, payment types, outlets, things needing attention | Tested |
| Web app | A screen for each area above, on desktop and phone | Partially Implemented (no automated web tests) |
| Delivery pipeline | CI on every push; Docker image; Render and Vercel configuration | Requires Configuration (accounts: G2) |

## Not built

| Area | Needs |
|---|---|
| Card gateways, subscription billing | Provider accounts (G3) |
| WhatsApp, SMS, email, delivery platforms, AI features | Credentials (G4) |
| Tax rules of each country built in, tax returns, payroll | Rules confirmed by a professional in each country (G5) |
| Online room booking, booking sites (OTA), door locks | Provider accounts (G4) |
| Employees and HR, shifts and rotas, loyalty, ordering for delivery from a website | – |
| Batches and expiry dates, production and central kitchen | – |
| Bank reconciliation, period close, several currencies in one tenant | – |
| Access limited to one outlet or brand per user | – |
| Multi-factor sign-in, alerts from the monitor by message, automated web tests | – |
| Franchise: currency conversion | – |

Known limits of what is built are listed at the end of `ARCHITECTURE.md` §24.
