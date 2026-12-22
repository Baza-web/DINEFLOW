import type pg from 'pg';
import { OWNER_PERMISSIONS } from './app.ts';
import * as F from './foundation.ts';
import * as RPG from './restaurant-pg.ts';

// Three tiers spanning a single roadside stall up to a multi-million-dollar franchise group.
// Pricing itself is still an Owner decision and lives outside this code (plans/modules/limits
// are data, never hardcoded prices) - see docs/ARCHITECTURE.md for the reasoning.
const DEFAULT_PLANS: { code: string; name: string; modules: string[]; limits: Record<string, number> }[] = [
  // "Street": a single-outlet vendor (a roadside chai stall, a small cafe) - full tenant,
  // just the sales/ordering core. No inventory/procurement/finance modules: this tier isn't
  // doing formal costing or accounting, and forcing that complexity on them would be the
  // opposite of "basic." Deliberately tight limits (1 outlet, 2 users) since this tier is
  // priced for a single small operator, not a team.
  { code: 'street', name: 'Street', modules: ['organisation', 'pos'], limits: { companies: 1, brands: 1, outlets: 1, users: 2 } },
  // "Pro": a real multi-outlet restaurant business - full operational stack (inventory,
  // procurement, finance) plus room to grow to several outlets/brands before Enterprise.
  { code: 'pro', name: 'Pro', modules: ['organisation', 'pos', 'inventory', 'procurement', 'finance'], limits: { companies: 3, brands: 5, outlets: 10, users: 50 } },
  // "Enterprise": multi-million-dollar franchise groups - no limits; franchise-specific
  // modules (royalty engine, etc.) land here first once built. A franchisEE tenant also needs
  // 'franchise' (to view its own agreement/statements) and 'finance' (so its real sales post to
  // account 4000, which the royalty engine reads) - plan assignment is already a per-tenant
  // platform-admin decision (setTenantPlan), not fixed by business size, so onboarding a
  // franchisee under an agreement should put it on this plan too even if it's a small, single-
  // outlet business. Documented operational note, not a code gap: see docs/ARCHITECTURE.md.
  { code: 'enterprise', name: 'Enterprise', modules: ['organisation', 'pos', 'inventory', 'procurement', 'finance', 'franchise'], limits: {} },
];

export async function seedPlatform(pool: pg.Pool, email: string, password: string): Promise<F.PgUser> {
  await F.seedPlans(pool, DEFAULT_PLANS);
  return F.seedPlatformAdmin(pool, email, password, ['platform.tenant.manage']);
}

// Fictional demo group for demonstrations and training only. Org hierarchy (tenant,
// subscription, roles, users, company, brand, outlet) AND the demo menu items are now all
// Postgres-backed (foundation.ts / restaurant-pg.ts) and persist across restarts on their
// own - see docs/ARCHITECTURE.md for the restart-persistence bug this fixed.
export async function seedDemo(pool: pg.Pool, admin: F.PgUser, ownerPassword: string) {
  // Idempotent across restarts: a second boot must not create a duplicate "DINEFLOW Demo
  // Group" tenant, NOR silently leave it with no menu items (the bug this replaces - the
  // old check only looked at the tenant's existence in Postgres, so a restart left an
  // existing-in-Postgres demo tenant with its menu items gone, since those used to live
  // only in the in-memory store). Re-seeding menu items is itself idempotent (createMenuItem
  // has no existence check, so this function must only ever call it from the "tenant did
  // not exist yet" branch below - never on the already-seeded skip path).
  const existing = (await F.listTenants(pool)).find((t: { name: string }) => t.name === 'DINEFLOW Demo Group');
  if (existing) {
    console.log('Demo group already seeded; skipping.');
    return;
  }
  const created = await F.createTenant(pool, admin, {
    name: 'DINEFLOW Demo Group', country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode: 'enterprise',
    ownerEmail: 'owner@demo.dineflow', ownerPassword, ownerPermissions: [...OWNER_PERMISSIONS],
  });
  if ('error' in created) { console.error(`Demo seed failed: ${created.error}`); return; }
  const { tenant } = created;
  const owner = (await F.findUserForLogin(pool, tenant.id, 'owner@demo.dineflow'))!;
  const ctx = { user: owner, tenantId: tenant.id as string };

  const company = await F.createCompany(pool, ctx, { name: 'Demo Hospitality Ltd', country: 'LK', currency: 'LKR' });
  if ('error' in company) { console.error(`Demo seed failed: ${company.error}`); return; }
  const brand = await F.createBrand(pool, ctx, { name: 'Urban Table', companyId: company.id });
  if ('error' in brand) { console.error(`Demo seed failed: ${brand.error}`); return; }
  await F.createOutlet(pool, ctx, { name: 'Colombo', brandId: brand.id });

  const items: [string, string, number, string][] = [['Grilled Chicken Burger', 'Mains', 185000, 'grill'], ['Seafood Fried Rice', 'Mains', 220000, 'kitchen'], ['Masala Tea', 'Drinks', 45000, 'bar'], ['Iced Coffee', 'Drinks', 70000, 'bar']];
  for (const [name, category, priceMinor, station] of items) {
    await RPG.createMenuItem(pool, ctx, { name, category, priceMinor, station });
  }
}
