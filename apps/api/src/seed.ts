import { hashPassword } from './auth.ts';
import { OWNER_PERMISSIONS } from './app.ts';
import type { Store } from './store.ts';

export function seedPlatform(store: Store, email: string, password: string) {
  // Default plans are placeholders; pricing is an Owner decision and lives outside this code.
  store.plans.set('starter', { code: 'starter', modules: ['organisation', 'pos', 'inventory', 'procurement', 'finance'], limits: { companies: 1, brands: 1, outlets: 1, users: 10 } });
  store.plans.set('growth', { code: 'growth', modules: ['organisation', 'pos', 'inventory', 'procurement', 'finance'], limits: { companies: 3, brands: 5, outlets: 10, users: 50 } });
  store.plans.set('enterprise', { code: 'enterprise', modules: ['organisation', 'pos', 'inventory', 'procurement', 'finance'], limits: {} });
  const role = store.id('role');
  store.roles.set(role, { id: role, tenantId: null, name: 'Platform Super Admin', permissions: ['platform.tenant.manage'] });
  const id = store.id('user');
  store.users.set(id, { id, tenantId: null, email, passwordHash: hashPassword(password), active: true, roleIds: [role] });
}

// Fictional demo group for demonstrations and training only.
export function seedDemo(store: Store, ownerPassword: string) {
  const tenant = { id: store.id('tenant'), name: 'DINEFLOW Demo Group', country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', status: 'active' };
  store.tenants.set(tenant.id, tenant);
  store.subscriptions.set(tenant.id, { tenantId: tenant.id, planCode: 'enterprise', status: 'active' });
  const role = store.id('role');
  store.roles.set(role, { id: role, tenantId: tenant.id, name: 'Restaurant Group Owner', permissions: [...OWNER_PERMISSIONS] });
  const user = store.id('user');
  store.users.set(user, { id: user, tenantId: tenant.id, email: 'owner@demo.dineflow', passwordHash: hashPassword(ownerPassword), active: true, roleIds: [role] });
  const company = { id: store.id('company'), tenantId: tenant.id, name: 'Demo Hospitality Ltd', country: 'LK', currency: 'LKR' };
  store.companies.set(company.id, company);
  const brand = { id: store.id('brand'), tenantId: tenant.id, companyId: company.id, name: 'Urban Table' };
  store.brands.set(brand.id, brand);
  const outlet = { id: store.id('outlet'), tenantId: tenant.id, companyId: company.id, brandId: brand.id, name: 'Colombo' };
  store.outlets.set(outlet.id, outlet);
  const items: [string, number, string][] = [['Grilled Chicken Burger', 185000, 'grill'], ['Seafood Fried Rice', 220000, 'kitchen'], ['Masala Tea', 45000, 'bar'], ['Iced Coffee', 70000, 'bar']];
  for (const [name, priceMinor, station] of items) {
    const item = { id: store.id('item'), tenantId: tenant.id, name, station, available: true, prices: [{ priceMinor, at: Date.now() }] };
    store.menuItems.set(item.id, item);
  }
}
