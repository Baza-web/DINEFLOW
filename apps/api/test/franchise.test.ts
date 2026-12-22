import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { createPool, withPlatform } from '../src/db.ts';
import * as F from '../src/foundation.ts';

const pool = createPool(process.env.DATABASE_URL ?? 'postgresql://dineflow:dineflow_dev@localhost:5432/dineflow_dev');
let server: Server;
let base: string;

before(async () => {
  await F.seedPlans(pool, [
    // 'enterprise' carries both 'finance' (so sales post to account 4000, which the royalty
    // engine reads) and 'franchise' (so the tenant can view agreements/statements it's a party
    // to) - mirrors apps/api/src/seed.ts's real DEFAULT_PLANS enterprise entry exactly.
    { code: 'enterprise', name: 'enterprise', modules: ['organisation', 'pos', 'inventory', 'procurement', 'finance', 'franchise'], limits: {} },
    // A plan with 'pos' but no 'finance' - used to prove the franchisee-finance-module guard.
    { code: 'pos-only', name: 'pos-only', modules: ['organisation', 'pos'], limits: {} },
  ]);
  await F.seedPlatformAdmin(pool, 'root@dineflow', 'platform-pass', ['platform.tenant.manage']);
  server = createApp(pool, 'secret', { loginLimit: 1000 });
  await new Promise<void>(r => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });

const api = async (token: string | null, method: string, path: string, body?: object) => {
  const r = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: r.status, body: (await r.json()) as any };
};
const login = async (tenantId: string, email: string, password: string) =>
  (await api(null, 'POST', '/auth/login', { tenantId, email, password })).body.token as string;
const platformAdmin = async () => login('platform', 'root@dineflow', 'platform-pass');

async function onboard(name: string, planCode = 'enterprise') {
  const admin = await platformAdmin();
  const r = await api(admin, 'POST', '/platform/tenants', { name, country: 'LK', currency: 'LKR', timezone: 'Asia/Colombo', planCode, ownerEmail: `owner@${name}`, ownerPassword: 'owner-pass-1' });
  assert.equal(r.status, 201);
  const tenantId = r.body.tenant.id as string;
  const owner = await login(tenantId, `owner@${name}`, 'owner-pass-1');
  const outlet = (await api(owner, 'POST', '/outlets', { name: 'Main' })).body;
  return { admin, tenantId, owner, outletId: outlet.id as string };
}
type Tenant = Awaited<ReturnType<typeof onboard>>;

// Sells `qty` burgers at 100000 minor units each, fully paid in cash, so the real sale posts
// through finance.ts's existing autoPost -> account 4000 path, same route a real POS sale takes.
async function sell(t: Tenant, qty: number, key: string) {
  const item = (await api(t.owner, 'POST', '/menu/items', { name: `Burger-${key}`, priceMinor: 100000, station: 'grill' })).body;
  for (let i = 0; i < qty; i++) {
    const o = (await api(t.owner, 'POST', '/orders', { idempotencyKey: `${key}-${i}`, outletId: t.outletId, type: 'dine_in', items: [{ itemId: item.id, qty: 1 }] })).body;
    await api(t.owner, 'POST', `/orders/${o.id}/status`, { status: 'preparing' });
    await api(t.owner, 'POST', `/orders/${o.id}/payments`, { idempotencyKey: `${key}-${i}-pay`, method: 'cash', amountMinor: 100000 });
  }
  return item;
}

// Royalties can only be worked out for days that are over, while sales post at the moment they
// happen. Tests sell as usual, then move the shop's ledger back ten days to land in this period.
const iso = (d: Date) => d.toISOString().slice(0, 10);
const now = new Date();
const PERIOD_START = iso(new Date(now.getTime() - 13 * 86_400_000));
const PERIOD_END = iso(new Date(now.getTime() - 7 * 86_400_000));
// A period guaranteed to contain none of this run's sales - used to prove period scoping.
const EMPTY_PERIOD_START = '2000-01-01';
const EMPTY_PERIOD_END = '2000-01-02';

const tenDaysAgo = (t: Tenant) => withPlatform(pool, async c => {
  await c.query('ALTER TABLE journal_entries DISABLE TRIGGER journal_entries_no_change');
  await c.query("UPDATE journal_entries SET at = at - interval '10 days' WHERE tenant_id = $1", [t.tenantId]);
  await c.query('ALTER TABLE journal_entries ENABLE TRIGGER journal_entries_no_change');
});
const statement = async (hq: Tenant, shop: Tenant, agreementId: string, periodStart = PERIOD_START, periodEnd = PERIOD_END) => {
  await tenDaysAgo(shop);
  return api(hq.owner, 'POST', `/franchise/agreements/${agreementId}/royalty-statements`, { periodStart, periodEnd });
};
const net = async (t: Tenant, code: string) => {
  const r = (await api(t.owner, 'GET', '/reports/trial-balance')).body.rows.find((x: any) => x.code === code);
  return r ? r.debitMinor - r.creditMinor : 0;
};

async function createFlatAgreement(admin: string, franchisor: Tenant, franchisee: Tenant, rateBp = 500, minimumGuaranteedMinor?: number) {
  const r = await api(admin, 'POST', '/franchise/agreements', {
    franchisorTenantId: franchisor.tenantId, franchiseeTenantId: franchisee.tenantId, royaltyModel: 'flat', flatRateBp: rateBp, minimumGuaranteedMinor,
  });
  assert.equal(r.status, 201);
  return r.body;
}

test('agreement creation is platform-admin-only and requires two real, distinct tenants', async () => {
  const admin = await platformAdmin();
  const franchisor = await onboard('royal-burger-hq');
  const franchisee = await onboard('royal-burger-colombo');

  assert.equal((await api(franchisor.owner, 'POST', '/franchise/agreements', { franchisorTenantId: franchisor.tenantId, franchiseeTenantId: franchisee.tenantId, royaltyModel: 'flat', flatRateBp: 500 })).status, 401);
  assert.equal((await api(admin, 'POST', '/franchise/agreements', { franchisorTenantId: franchisor.tenantId, franchiseeTenantId: franchisor.tenantId, royaltyModel: 'flat', flatRateBp: 500 })).body.error, 'same_tenant');
  assert.equal((await api(admin, 'POST', '/franchise/agreements', { franchisorTenantId: franchisor.tenantId, franchiseeTenantId: '00000000-0000-0000-0000-000000000000', royaltyModel: 'flat', flatRateBp: 500 })).body.error, 'unknown_tenant');
  assert.equal((await api(admin, 'POST', '/franchise/agreements', { franchisorTenantId: franchisor.tenantId, franchiseeTenantId: franchisee.tenantId, royaltyModel: 'flat', flatRateBp: 20000 })).body.error, 'invalid_flat_rate');

  const agreement = await createFlatAgreement(admin, franchisor, franchisee);
  assert.equal(agreement.franchisorTenantId, franchisor.tenantId);
  assert.equal(agreement.franchiseeTenantId, franchisee.tenantId);

  // A second active agreement between the same pair is rejected.
  assert.equal((await api(admin, 'POST', '/franchise/agreements', { franchisorTenantId: franchisor.tenantId, franchiseeTenantId: franchisee.tenantId, royaltyModel: 'flat', flatRateBp: 300 })).body.error, 'active_agreement_exists');

  // Audit-logged on BOTH tenants, not just one.
  const franchisorAudit = await F.auditFor(pool, franchisor.tenantId);
  const franchiseeAudit = await F.auditFor(pool, franchisee.tenantId);
  assert.ok(franchisorAudit.some((e: any) => e.action === 'franchise.agreement.create' && e.entity_id === agreement.id));
  assert.ok(franchiseeAudit.some((e: any) => e.action === 'franchise.agreement.create' && e.entity_id === agreement.id));
});

test('tiered rejection: malformed tier sets are rejected before any row is written', async () => {
  const admin = await platformAdmin();
  const a = await onboard('tier-hq');
  const b = await onboard('tier-franchisee');
  const bad = (tiers: object[]) => api(admin, 'POST', '/franchise/agreements', { franchisorTenantId: a.tenantId, franchiseeTenantId: b.tenantId, royaltyModel: 'tiered', tiers });
  assert.equal((await bad([])).body.error, 'invalid_tiers');
  assert.equal((await bad([{ salesFromMinor: 100, salesToMinor: 1000000, rateBp: 300 }])).body.error, 'invalid_tiers'); // must start at 0
  assert.equal((await bad([{ salesFromMinor: 0, salesToMinor: 1000000, rateBp: 300 }, { salesFromMinor: 2000000, rateBp: 500 }])).body.error, 'invalid_tiers'); // gap
  assert.equal((await bad([{ salesFromMinor: 0, salesToMinor: 1000000, rateBp: 300 }, { salesFromMinor: 1000000, salesToMinor: 2000000, rateBp: 500 }])).body.error, 'invalid_tiers'); // last tier not open-ended
  assert.deepEqual(await F.listCompanies(pool, b.tenantId), []); // nothing partially written
});

test('flat-rate royalty computes the right number and blocks double-computation for the same period', async () => {
  const admin = await platformAdmin();
  const franchisor = await onboard('flat-hq');
  const franchisee = await onboard('flat-store');
  const agreement = await createFlatAgreement(admin, franchisor, franchisee, 500); // 5%

  await sell(franchisee, 10, 'flat'); // 10 * 100000 = 1,000,000 minor gross sales
  const r = await statement(franchisor, franchisee, agreement.id);
  assert.equal(r.status, 201);
  assert.equal(r.body.grossSalesMinor, 1000000);
  assert.equal(r.body.computedRoyaltyMinor, 50000); // 5% of 1,000,000
  assert.equal(r.body.royaltyDueMinor, 50000);
  assert.equal(r.body.status, 'computed');

  const dup = await api(franchisor.owner, 'POST', `/franchise/agreements/${agreement.id}/royalty-statements`, { periodStart: PERIOD_START, periodEnd: PERIOD_END });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error, 'period_already_computed');

  // A disjoint period that cannot contain this run's sales computes independently, to zero.
  const empty = await api(franchisor.owner, 'POST', `/franchise/agreements/${agreement.id}/royalty-statements`, { periodStart: EMPTY_PERIOD_START, periodEnd: EMPTY_PERIOD_END });
  assert.equal(empty.status, 201);
  assert.equal(empty.body.grossSalesMinor, 0);
});

test('minimum guarantee floor kicks in when computed royalty falls below it', async () => {
  const admin = await platformAdmin();
  const franchisor = await onboard('min-hq');
  const franchisee = await onboard('min-store');
  const agreement = await createFlatAgreement(admin, franchisor, franchisee, 500, 100000); // 5% with a 100,000 floor

  await sell(franchisee, 1, 'min'); // 100,000 gross -> 5% = 5,000, below the 100,000 floor
  const r = await statement(franchisor, franchisee, agreement.id);
  assert.equal(r.status, 201);
  assert.equal(r.body.grossSalesMinor, 100000);
  assert.equal(r.body.computedRoyaltyMinor, 5000); // raw formula output, floor NOT yet applied
  assert.equal(r.body.royaltyDueMinor, 100000); // floor applied
});

test('tiered royalty applies marginal rates per bracket, like a tax table', async () => {
  const admin = await platformAdmin();
  const franchisor = await onboard('tiered-hq');
  const franchisee = await onboard('tiered-store');
  const r0 = await api(admin, 'POST', '/franchise/agreements', {
    franchisorTenantId: franchisor.tenantId, franchiseeTenantId: franchisee.tenantId, royaltyModel: 'tiered',
    tiers: [
      { salesFromMinor: 0, salesToMinor: 1000000, rateBp: 300 },      // 3% on the first 1,000,000
      { salesFromMinor: 1000000, salesToMinor: 2000000, rateBp: 500 }, // 5% on the next 1,000,000
      { salesFromMinor: 2000000, rateBp: 800 },                        // 8% on everything above 2,000,000
    ],
  });
  assert.equal(r0.status, 201);
  const agreement = r0.body;

  await sell(franchisee, 25, 'tier'); // 25 * 100,000 = 2,500,000 gross
  const r = await statement(franchisor, franchisee, agreement.id);
  assert.equal(r.status, 201);
  assert.equal(r.body.grossSalesMinor, 2500000);
  // 1,000,000*3% + 1,000,000*5% + 500,000*8% = 30,000 + 50,000 + 40,000 = 120,000
  assert.equal(r.body.computedRoyaltyMinor, 120000);
  assert.equal(r.body.royaltyDueMinor, 120000);
});

test('computing requires the franchisee tenant to carry the finance module', async () => {
  const admin = await platformAdmin();
  const franchisor = await onboard('nofin-hq');
  const franchisee = await onboard('nofin-store', 'pos-only'); // no finance module -> account 4000 never populated
  const agreement = await createFlatAgreement(admin, franchisor, franchisee, 500);
  const r = await statement(franchisor, franchisee, agreement.id);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'franchisee_finance_module_required');
});

test('a third, unrelated tenant sees neither the agreement nor its statements', async () => {
  const admin = await platformAdmin();
  const franchisor = await onboard('iso-hq');
  const franchisee = await onboard('iso-store');
  const outsider = await onboard('iso-outsider');
  const agreement = await createFlatAgreement(admin, franchisor, franchisee);
  await sell(franchisee, 1, 'iso');
  await statement(franchisor, franchisee, agreement.id);

  assert.deepEqual((await api(outsider.owner, 'GET', '/franchise/agreements')).body, []);
  assert.deepEqual((await api(outsider.owner, 'GET', '/franchise/royalty-statements')).body, []);

  const franchisorList = (await api(franchisor.owner, 'GET', '/franchise/agreements')).body;
  assert.ok(franchisorList.some((a: any) => a.id === agreement.id && a.role === 'franchisor'));
  const franchiseeList = (await api(franchisee.owner, 'GET', '/franchise/agreements')).body;
  assert.ok(franchiseeList.some((a: any) => a.id === agreement.id && a.role === 'franchisee'));
});

test('the franchisee cannot compute its own royalty statement', async () => {
  const admin = await platformAdmin();
  const franchisor = await onboard('selfcompute-hq');
  const franchisee = await onboard('selfcompute-store');
  const agreement = await createFlatAgreement(admin, franchisor, franchisee);
  await sell(franchisee, 1, 'self');
  const r = await api(franchisee.owner, 'POST', `/franchise/agreements/${agreement.id}/royalty-statements`, { periodStart: PERIOD_START, periodEnd: PERIOD_END });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'forbidden');
  // Confirm nothing was written despite the attempt.
  assert.deepEqual((await api(franchisor.owner, 'GET', '/franchise/royalty-statements')).body, []);
});

// The single sentence this whole feature's trust rests on: proven for real, over HTTP, against
// a running instance - not asserted as a unit-test shortcut. The franchisor's own token, used
// completely normally against the completely normal endpoints every other tenant uses, must
// never surface the franchisee's actual business data - only the computed statement.
test('the franchisor cannot read the franchisee\'s real orders, menu, outlets or ledger through normal endpoints', async () => {
  const admin = await platformAdmin();
  const franchisor = await onboard('leak-hq');
  const franchisee = await onboard('leak-store');
  await createFlatAgreement(admin, franchisor, franchisee, 500);
  const item = await sell(franchisee, 3, 'leak');
  const franchiseeOrders = (await api(franchisee.owner, 'GET', '/orders')).body;
  assert.equal(franchiseeOrders.length, 3);
  const realOrderId = franchiseeOrders[0].id as string;

  // Direct-by-id fetch of the franchisee's real order, using the franchisor's own token: must
  // be invisible (404), not merely absent from a filtered list.
  assert.equal((await api(franchisor.owner, 'GET', `/orders/${realOrderId}`)).status, 404);
  // The franchisor's own order list must not contain any of the franchisee's orders.
  const franchisorOrders = (await api(franchisor.owner, 'GET', '/orders')).body;
  assert.ok(!franchisorOrders.some((o: any) => o.id === realOrderId));
  // Same for outlets and menu items - the franchisee's real ids must not leak into the
  // franchisor's own-tenant results, nor be fetchable directly by id.
  assert.equal((await api(franchisor.owner, 'GET', `/outlets/${franchisee.outletId}`)).status, 404);
  const franchisorMenu = (await api(franchisor.owner, 'GET', '/menu/items')).body;
  assert.ok(!franchisorMenu.some((m: any) => m.id === item.id));
  // The franchisor's own trial balance must not include the franchisee's sales postings.
  const franchisorTrialBalance = (await api(franchisor.owner, 'GET', '/reports/trial-balance')).body;
  const franchisorSales = franchisorTrialBalance.rows.find((a: any) => a.code === '4000');
  assert.equal(franchisorSales?.creditMinor ?? 0, 0);
  // The franchisee's actual ledger, read with the FRANCHISEE's own token, does show the sale -
  // proving the absence above is real isolation, not a broken test fixture.
  const franchiseeTrialBalance = (await api(franchisee.owner, 'GET', '/reports/trial-balance')).body;
  assert.equal(franchiseeTrialBalance.rows.find((a: any) => a.code === '4000').creditMinor, 300000);
});

test('royalty is due on sales less real refunds; a manual journal entry cannot lower it', async () => {
  const franchisor = await onboard('refund-hq'), franchisee = await onboard('refund-shop');
  await sell(franchisee, 3, 'r');
  const order = (await api(franchisee.owner, 'GET', '/orders')).body[0];
  await api(franchisee.owner, 'POST', `/orders/${order.id}/refunds`, { idempotencyKey: 'rf', paymentId: order.payments[0].id, amountMinor: 100000, reason: 'complaint' });
  const accounts = (await api(franchisee.owner, 'GET', '/accounts')).body as any[];
  const id = (code: string) => accounts.find(a => a.code === code).id;
  for (const code of ['4000', '4100']) {
    assert.equal((await api(franchisee.owner, 'POST', '/journal', { memo: 'x', lines: [{ accountId: id(code), debitMinor: 50000 }, { accountId: id('1000'), creditMinor: 50000 }] })).status, 201);
  }
  const agreement = await createFlatAgreement(franchisor.admin, franchisor, franchisee, 1000);
  const st = (await statement(franchisor, franchisee, agreement.id)).body;
  assert.deepEqual([st.grossSalesMinor, st.royaltyDueMinor], [200000, 20000]);
  const seen = (await api(franchisor.owner, 'GET', '/franchise/agreements')).body[0];
  assert.equal(seen.counterpartName, 'refund-shop');
});

test('royalty periods cannot overlap or be unfinished, and both sides book what is due', async () => {
  const hq = await onboard('book-hq'), shop = await onboard('book-shop');
  await sell(shop, 2, 'b');
  const accounts = (await api(shop.owner, 'GET', '/accounts')).body as any[];
  const id = (code: string) => accounts.find(a => a.code === code).id;
  const typo = (await api(shop.owner, 'POST', '/journal', { memo: 'typo', lines: [{ accountId: id('1000'), debitMinor: 900000 }, { accountId: id('4000'), creditMinor: 900000 }] })).body;
  assert.equal((await api(shop.owner, 'POST', `/journal/${typo.id}/reverse`)).status, 201);
  const agreement = await createFlatAgreement(hq.admin, hq, shop, 500);
  const compute = (periodStart: string, periodEnd: string) => api(hq.owner, 'POST', `/franchise/agreements/${agreement.id}/royalty-statements`, { periodStart, periodEnd });

  assert.equal((await compute(PERIOD_START, iso(new Date(now.getTime() + 86_400_000)))).body.error, 'period_not_finished');
  const st = await statement(hq, shop, agreement.id);
  assert.deepEqual([st.status, st.body.grossSalesMinor, st.body.royaltyDueMinor], [201, 200000, 10000], 'a reversed mistake is not billed');
  assert.equal((await compute(iso(new Date(now.getTime() - 20 * 86_400_000)), PERIOD_START)).body.error, 'period_already_computed');
  assert.equal((await compute(PERIOD_END, iso(new Date(now.getTime() - 5 * 86_400_000)))).body.error, 'period_already_computed');

  assert.deepEqual([await net(hq, '1100'), await net(hq, '4200')], [10000, -10000]);
  assert.deepEqual([await net(shop, '6400'), await net(shop, '2200')], [10000, -10000]);
  const pl = (await api(hq.owner, 'GET', `/reports/profit-and-loss?from=${PERIOD_START}&to=${PERIOD_END}`)).body;
  assert.equal(pl.revenueMinor, 10000, 'booked in the period it belongs to');
  assert.equal((await Promise.all([1, 2, 3].map(() => compute('2001-01-01', '2001-01-31')))).filter(r => r.status === 201).length, 1);

  const abroad = (await api(hq.admin, 'POST', '/platform/tenants', { name: 'abroad', country: 'AE', currency: 'AED', timezone: 'Asia/Dubai', planCode: 'enterprise', ownerEmail: 'o@abroad', ownerPassword: 'owner-pass-1' })).body.tenant;
  assert.equal((await api(hq.admin, 'POST', '/franchise/agreements', { franchisorTenantId: hq.tenantId, franchiseeTenantId: abroad.id, royaltyModel: 'flat', flatRateBp: 500 })).body.error, 'currencies_differ');
});
