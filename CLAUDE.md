# DINEFLOW OS — project memory

Read `docs/ARCHITECTURE.md` and `docs/DEV_REGISTER.md` first for the full technical state — this file is a short, durable summary of context that doesn't belong in a commit message and would otherwise get lost between sessions.

## Who's asking
The person directing this build identifies themselves as **Basith**. They will handle creating/providing the real platform-admin login for the admin panel themselves — don't invent or seed a production admin account as if it were real.

## Product direction (set 2026-12-03)
DINEFLOW OS is explicitly meant to serve the **full range** of restaurant businesses on one platform, tiered by plan, not by separate products:
- **Street** — single-outlet, informal vendors (Basith's own example: a roadside chai wala). Full tenant, just the sales/ordering core — no inventory/procurement/finance complexity forced on them.
- **Pro** — real multi-outlet restaurant businesses. Full operational stack.
- **Enterprise** — multi-million-dollar franchise networks. No limits; franchise-specific tooling (royalty engine, etc.) targets this tier first.

This is implemented as plan data (`apps/api/src/seed.ts`'s `DEFAULT_PLANS`), not separate code paths — see `docs/ARCHITECTURE.md` §19 for the verified implementation.

**Open question for Basith**: asked to "get the logic from gem SaaS" for this tiering — never clarified what that refers to (possibly "gym SaaS," unconfirmed). The tier structure built so far comes from this project's own SaaS-pricing research, not that reference. Ask again if it resurfaces.

## Working pattern established in this project
- Real Postgres (not in-memory) is being migrated in module-by-module, each as its own milestone: foundation layer → menu/orders/KDS/payments → inventory → procurement, in that order. Finance's own ledger (accounts, journal entries) is the one business-domain module still in-memory.
- Large milestones get delegated to a background fork with strict scope and a directive to stop-and-report rather than guess past ambiguity; the coordinating session always independently re-runs the full test suite and reads the real diff before committing anything — never trusts a fork's self-report at face value.
- Every commit that claims something works has actually been verified (tests re-run personally, often a real HTTP end-to-end check too) — this project treats "tests pass" as necessary, not sufficient.
- A `creative-hub/` folder (gitignored, not DINEFLOW application code) holds brand/marketing artifacts (`brand-profile.md`, `audience.md`, `content-pillars.md`, `content-calendar.md`) for Basith's own content/marketing work, built using the `social-media-skills` and `social-media-research-skills` Claude Skills packs installed under `.claude/skills/` (also gitignored).
