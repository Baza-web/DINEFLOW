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

**Hosting (set 2026-12-24, replaces the earlier "do not host yet")**: Basith asked to put the latest version online at baza-boutique.com, with DNS at Hostinger, to show clients. That is a demonstration with fictional businesses; it does not mean the system is ready for real orders. The files are in `deploy/`, the steps in `docs/DEPLOYMENT.md`. Keep rechecking, and say plainly when it is 100% ready for real business.

**Open question for Basith**: asked to "get the logic from gem SaaS" for this tiering — never clarified what that refers to (possibly "gym SaaS," unconfirmed). The tier structure built so far comes from this project's own SaaS-pricing research, not that reference. Ask again if it resurfaces.

## Working pattern established in this project
- Real Postgres (not in-memory) migration is DONE as of finance (commit e5b34a6): foundation layer → menu/orders/KDS/payments → inventory → procurement → finance's own ledger, each its own milestone. Every business-domain entity now lives in Postgres with RLS. The old in-memory `Store` has been removed. Rules every new write path must follow (atomic posting, lock order, idempotency) are in `docs/ARCHITECTURE.md` §24.
- Franchise royalty engine (the #1 differentiator per this project's own market research) is built: franchisees are separate, fully independent tenants linked to a franchisor tenant by a `franchise_agreements` row; exactly two tables (`franchise_agreements`, `royalty_statements`) carry a deliberate dual-tenant-visible RLS exception, every other table stays single-tenant as before. Flat and tiered royalty models, minimum-guarantee floor, reuses finance's own "real sale" definition (account 4000 credits). Gated to the Enterprise plan only. See `docs/ARCHITECTURE.md` §21 — including a real Postgres RLS bug (uncorrelated-subquery-in-a-CASE InitPlan hoisting) found and fixed during independent review, not caught by the fork's own test suite.
- Large milestones get delegated to a background fork with strict scope and a directive to stop-and-report rather than guess past ambiguity; the coordinating session always independently re-runs the full test suite and reads the real diff before committing anything — never trusts a fork's self-report at face value.
- Every commit that claims something works has actually been verified (tests re-run personally, often a real HTTP end-to-end check too) — this project treats "tests pass" as necessary, not sufficient.
- A `creative-hub/` folder (gitignored, not DINEFLOW application code) holds brand/marketing artifacts (`brand-profile.md`, `audience.md`, `content-pillars.md`, `content-calendar.md`) for Basith's own content/marketing work, built using the `social-media-skills` and `social-media-research-skills` Claude Skills packs installed under `.claude/skills/` (also gitignored).
- `.claude/agents/` (committed, unlike `.claude/skills/`) holds a curated subset of Claude Code subagent definitions vendored from `msitarzewski/agency-agents` (MIT, `LICENSE-agency-agents.md` kept alongside), picked to match this project's actual stack/domain rather than installing its full ~280-agent roster — see `docs/ARCHITECTURE.md` §23 for the full list and why each was chosen. Committed rather than gitignored because these are engineering tooling for anyone/any session working on DINEFLOW itself, not Basith's separate marketing work.

## UI/UX design direction (set 2026-12-03, approved by Basith)
After two iterations, the approved look for DINEFLOW's admin web app: **light theme** (Stripe/Linear/Notion-style — explicitly NOT dark), real `<table>` markup for list-heavy screens instead of ad-hoc rows, a genuine mobile bottom-nav (not a squeezed sidebar) since Street-tier users are realistically on a phone, **Manrope** as the typeface (replacing the system-font stack — a deliberate, distinctive choice), and a subtle gradient accent used ONLY on the brand wordmark, not elsewhere. Amber stays the single accent color, used sparingly.

**Worth reusing on Basith's other projects, if asked**: Manrope + the sparing-gradient-on-wordmark technique came from evaluating `adrianhajdin/project_modern_ui_ux_gpt3` (a dark-theme marketing-landing-page template) — note that repo's own aesthetic (dark navy bg, bold purple→orange gradients, marketing hero sections) is NOT what was adopted; only the font and the restrained gradient-text technique were worth taking, deliberately separated from that repo's much louder dark/marketing-site look. Don't assume "use that repo's style" means dark theme — it specifically doesn't, here.
