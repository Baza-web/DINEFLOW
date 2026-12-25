# DINEFLOW OS — project memory

Read `docs/ARCHITECTURE.md` and `docs/DEV_REGISTER.md` first for the full technical state — this file is a short, durable summary of context that doesn't belong in a commit message and would otherwise get lost between sessions.

## Who's asking
The person directing this build identifies themselves as **Basith**. They will handle creating/providing the real platform-admin login for the admin panel themselves — don't invent or seed a production admin account as if it were real.

## Product direction (set 2026-12-03, widened 2026-12-22)
DINEFLOW covers dining **and** hotels: carts and food courts, restaurants, franchise networks, 5-star hotels with rooms, bookings and housekeeping, and table reservations. The idea that ties it together: a hotel guest eats in the restaurant, signs it to the room and pays once at checkout. Plans run from **$9 a month (cart) to $1,500 (franchise enterprise)**: $9 Street, $49 Restaurant, $199 Pro, $599 Hotel, $1,500 Enterprise. Basith confirmed the middle three as launch prices on 2026-12-23. Basith also asked for demo data, a monitor that checks the logic, and a website with hotels as its second page.

One platform, tiered by plan, not by separate products:
- **Street** — single-outlet, informal vendors (Basith's own example: a roadside chai wala). Full tenant, just the sales/ordering core — no inventory/procurement/finance complexity forced on them.
- **Pro** — real multi-outlet restaurant businesses. Full operational stack.
- **Enterprise** — multi-million-dollar franchise networks. No limits; franchise-specific tooling (royalty engine, etc.) targets this tier first.

This is implemented as plan data (`apps/api/src/seed.ts`'s `DEFAULT_PLANS`), not separate code paths — see `docs/ARCHITECTURE.md` §19 and §26. The website's copy of the plans is `apps/web/src/site/plans.ts`; a test keeps the two equal.

**Hosting (set 2026-12-24)**: no hosting until a client likes it; then Basith will have it hosted at baza-boutique.com, with DNS at Hostinger. Until then clients are shown its appearance (screens and a walk-through from demo data). `deploy/` is ready for that day; the steps are in `docs/DEPLOYMENT.md`. Keep rechecking, and say plainly when it is 100% ready for real business.

**Open question for Basith**: asked to "get the logic from gem SaaS" for this tiering — never clarified what that refers to (possibly "gym SaaS," unconfirmed). The tier structure built so far comes from this project's own SaaS-pricing research, not that reference. Ask again if it resurfaces.

## Working pattern established in this project
- Real Postgres (not in-memory) migration is DONE as of finance (commit e5b34a6): foundation layer → menu/orders/KDS/payments → inventory → procurement → finance's own ledger, each its own milestone. Every business-domain entity now lives in Postgres with RLS. The old in-memory `Store` has been removed. Rules every new write path must follow (atomic posting, lock order, idempotency) are in `docs/ARCHITECTURE.md` §24.
- Franchise royalty engine (the #1 differentiator per this project's own market research) is built: franchisees are separate, fully independent tenants linked to a franchisor tenant by a `franchise_agreements` row; exactly two tables (`franchise_agreements`, `royalty_statements`) carry a deliberate dual-tenant-visible RLS exception, every other table stays single-tenant as before. Flat and tiered royalty models, minimum-guarantee floor, reuses finance's own "real sale" definition (account 4000 credits). Gated to the Enterprise plan only. See `docs/ARCHITECTURE.md` §21 — including a real Postgres RLS bug (uncorrelated-subquery-in-a-CASE InitPlan hoisting) found and fixed during independent review, not caught by the fork's own test suite.
- Large milestones get delegated to a background fork with strict scope and a directive to stop-and-report rather than guess past ambiguity; the coordinating session always independently re-runs the full test suite and reads the real diff before committing anything — never trusts a fork's self-report at face value.
- Every commit that claims something works has actually been verified (tests re-run personally, often a real HTTP end-to-end check too) — this project treats "tests pass" as necessary, not sufficient.
- A `creative-hub/` folder (gitignored, not DINEFLOW application code) holds brand/marketing artifacts (`brand-profile.md`, `audience.md`, `content-pillars.md`, `content-calendar.md`) for Basith's own content/marketing work, built using the `social-media-skills` and `social-media-research-skills` Claude Skills packs installed under `.claude/skills/` (also gitignored).
- `.claude/agents/` (committed, unlike `.claude/skills/`) holds a curated subset of Claude Code subagent definitions vendored from `msitarzewski/agency-agents` (MIT, `LICENSE-agency-agents.md` kept alongside), picked to match this project's actual stack/domain rather than installing its full ~280-agent roster — see `docs/ARCHITECTURE.md` §23 for the full list and why each was chosen. Committed rather than gitignored because these are engineering tooling for anyone/any session working on DINEFLOW itself, not Basith's separate marketing work.

## UI/UX design direction (changed 2026-12-25 at the owner's request: "matching to our ERP")
DINEFLOW wears the look of the group's ERP (GemLog OS, `Baza-web/BazaWeb`: `tailwind.config.ts`, `src/app/globals.css`). This replaces the light amber/Manrope look approved on 2026-12-03.
- **Colour**: near-black ink menu and phone top bar with a soft gold sheen, warm off-white page (`#faf8f5`), white cards, one gold family for every accent (`#a66316` for buttons and links; the lighter golds only on dark or as decoration). The tokens are at the top of `apps/web/src/styles.css`; use them, not new colours. Status colours (green, red, blue, orange) keep their meanings.
- **Type**: Cormorant Garamond for headings and ticket or table numbers, Montserrat for everything else and for all money.
- **Mark**: a serving dome cut like a gem, `src/ui/mark.tsx`. The favicon, app icons and share pictures use the same drawing.
- **Dishes**: `src/ui/dishicon.tsx` picks a drawn picture and a tint from the dish or category name, on the till and on the guest's menu. It is decoration: the name is always written beside it.
- **Figures**: cards with a gold top line; the first one on the dashboard is the large gold one.
- **Kept from before**: working screens stay light, real `<table>` markup for lists (each row a card on a phone), and a real bottom bar on phones rather than a squeezed menu.
- The website's screenshots (`apps/web/src/site/img`) and share pictures are taken from the running app with demo data. Take them again when the look changes, then save the preview in BazaWeb again (`scripts/previews/README.md` there).
