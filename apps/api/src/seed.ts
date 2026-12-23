import type pg from 'pg';
import { OWNER_PERMISSIONS } from './app.ts';
import * as F from './foundation.ts';
import * as RPG from './restaurant-pg.ts';

// One platform, from a roadside cart to a franchise network. A plan is data: the modules it includes,
// how much of each thing it allows (no entry = no limit) and its monthly price in US cents.
// Launch prices, confirmed by Basith. The website repeats this list
// (apps/web/src/site/plans.ts) and a test keeps the two the same.
export const DEFAULT_PLANS: F.Plan[] = [
  // Carts, stalls, food-court counters: selling only, nothing to set up beyond a menu.
  { code: 'street', name: 'Street', priceUsdCents: 900, modules: ['organisation', 'pos'], limits: { companies: 1, brands: 1, outlets: 1, users: 2 } },
  { code: 'restaurant', name: 'Restaurant', priceUsdCents: 4900, modules: ['organisation', 'pos', 'dining', 'inventory'], limits: { companies: 1, brands: 1, outlets: 1, users: 15 } },
  { code: 'pro', name: 'Pro', priceUsdCents: 19900, modules: ['organisation', 'pos', 'dining', 'inventory', 'procurement', 'finance'], limits: { companies: 3, brands: 5, outlets: 10, users: 50 } },
  { code: 'hotel', name: 'Hotel', priceUsdCents: 59900, modules: ['organisation', 'pos', 'dining', 'inventory', 'procurement', 'finance', 'hotel'], limits: { companies: 3, brands: 5, outlets: 10, users: 150 } },
  // A franchisee also needs 'franchise', to see its own agreement and statements, and 'finance', because
  // royalties are worked out from sales in its ledger.
  { code: 'enterprise', name: 'Enterprise', priceUsdCents: 150000, modules: ['organisation', 'pos', 'dining', 'inventory', 'procurement', 'finance', 'hotel', 'franchise'], limits: {} },
];

export const PLATFORM_PERMISSIONS = ['platform.tenant.manage'];
export async function seedPlatform(pool: pg.Pool, email: string, password: string): Promise<F.PgUser> {
  await F.seedPlans(pool, DEFAULT_PLANS);
  // Only the first start makes an administrator, so a changed setting never leaves a second one behind.
  const [admin] = await F.platformAdmins(pool);
  if (admin && admin.email.toLowerCase() !== email.toLowerCase()) console.warn('PLATFORM_ADMIN_EMAIL is not the administrator in the database. To change it, run: npm run admin');
  return admin ?? F.seedPlatformAdmin(pool, email, password, PLATFORM_PERMISSIONS);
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
