// In-memory store standing in for PostgreSQL in Phase 1 tests.
// Every tenant-owned read goes through tenant-scoped methods, mirroring RLS.

export interface User { id: string; tenantId: string | null; email: string; passwordHash: string; active: boolean; roleIds: string[] }
export interface Role { id: string; tenantId: string | null; name: string; permissions: string[] }
export interface Tenant { id: string; name: string; country: string; currency: string; timezone: string; status: string }
export interface Company { id: string; tenantId: string; name: string; country: string; currency: string }
export interface Brand { id: string; tenantId: string; companyId: string; name: string }
export interface Outlet { id: string; tenantId: string; companyId?: string; brandId?: string; name: string }
export interface Plan { code: string; modules: string[]; limits: Record<string, number> }
export interface Subscription { tenantId: string; planCode: string; status: string }
export interface AuditEntry { tenantId: string | null; userId: string | null; action: string; entity?: string; entityId?: string; at: number }

export interface MenuItem { id: string; tenantId: string; name: string; station: string; available: boolean; prices: { priceMinor: number; at: number }[] }
export interface OrderLine { itemId: string; name: string; unitPriceMinor: number; qty: number; station: string }
export interface Order {
  id: string; tenantId: string; number: number; outletId: string; type: string; idempotencyKey: string;
  lines: OrderLine[]; totalMinor: number; status: string; consumed?: boolean; costMinor?: number; history: { status: string; by: string; at: number }[];
}
export interface Ticket { id: string; tenantId: string; orderId: string; station: string; lines: OrderLine[]; status: string }
export interface Payment { id: string; tenantId: string; orderId: string; method: string; amountMinor: number; status: 'pending' | 'captured'; idempotencyKey: string }

export interface Ingredient { id: string; tenantId: string; name: string; unit: 'g' | 'ml' | 'each'; reorderLevel: number }
export interface StockBalance { tenantId: string; outletId: string; ingredientId: string; qty: number; valueMinor: number; lastUnitCostMinor: number }
export interface Movement { id: string; tenantId: string; outletId: string; ingredientId: string; type: 'receipt' | 'consumption' | 'adjustment' | 'transfer_out' | 'transfer_in'; reason?: string; qty: number; valueMinor: number; ref?: string; by: string; at: number; idempotencyKey?: string }
export interface Recipe { itemId: string; version: number; lines: { ingredientId: string; qty: number }[]; at: number }

export interface Supplier { id: string; tenantId: string; name: string; contact?: string; active: boolean }
export interface PoLine { ingredientId: string; qty: number; unitCostMinor: number; receivedQty: number }
export interface PurchaseOrder { id: string; tenantId: string; number: number; supplierId: string; outletId: string; status: 'draft' | 'approved' | 'partial' | 'received' | 'cancelled'; lines: PoLine[]; createdBy: string; approvedBy?: string; receiptKeys: string[] }

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
export interface Account { id: string; tenantId: string; code: string; name: string; type: AccountType }
export interface JournalLine { accountId: string; debitMinor: number; creditMinor: number }
export interface JournalEntry { id: string; tenantId: string; number: number; memo: string; lines: JournalLine[]; source: string; sourceKey?: string; reverses?: string; reversedBy?: string; by: string; at: number }

export class Store {
  accounts = new Map<string, Account>();
  journal = new Map<string, JournalEntry>();
  suppliers = new Map<string, Supplier>();
  purchaseOrders = new Map<string, PurchaseOrder>();
  ingredients = new Map<string, Ingredient>();
  balances = new Map<string, StockBalance>();
  movements: Movement[] = [];
  recipes = new Map<string, Recipe[]>();
  menuItems = new Map<string, MenuItem>();
  orders = new Map<string, Order>();
  tickets = new Map<string, Ticket>();
  payments = new Map<string, Payment>();
  orderSeq = new Map<string, number>();
  users = new Map<string, User>();
  roles = new Map<string, Role>();
  tenants = new Map<string, Tenant>();
  companies = new Map<string, Company>();
  brands = new Map<string, Brand>();
  outlets = new Map<string, Outlet>();
  plans = new Map<string, Plan>();
  subscriptions = new Map<string, Subscription>();
  private audit: AuditEntry[] = [];
  private seq = 0;

  snapshot(): string {
    const maps = Object.fromEntries(Object.entries(this).filter(([, v]) => v instanceof Map).map(([k, v]) => [k, [...(v as Map<unknown, unknown>)]]));
    return JSON.stringify({ v: 1, maps, movements: this.movements, audit: this.audit, seq: this.seq });
  }

  restore(json: string) {
    const d = JSON.parse(json);
    if (d.v !== 1) throw new Error('unsupported snapshot version');
    for (const [k, entries] of Object.entries(d.maps as Record<string, [unknown, unknown][]>)) {
      const m = (this as any)[k];
      if (m instanceof Map) { m.clear(); for (const [a, b] of entries) m.set(a, b); }
    }
    this.movements = d.movements.map((m: Movement) => Object.freeze(m));
    this.audit = d.audit.map((a: AuditEntry) => Object.freeze(a));
    for (const [k, j] of this.journal) this.journal.set(k, Object.freeze(j));
    this.seq = d.seq;
  }

  id(prefix: string): string { return `${prefix}_${++this.seq}`; }

  userByEmail(tenantId: string | null, email: string) {
    return [...this.users.values()].find(u => u.tenantId === tenantId && u.email === email);
  }

  outletsFor(tenantId: string): Outlet[] {
    return [...this.outlets.values()].filter(o => o.tenantId === tenantId);
  }

  scoped<T extends { tenantId: string }>(m: Map<string, T>, tenantId: string): T[] {
    return [...m.values()].filter(x => x.tenantId === tenantId);
  }

  scopedGet<T extends { tenantId: string }>(m: Map<string, T>, tenantId: string, id: string): T | undefined {
    const x = m.get(id);
    return x && x.tenantId === tenantId ? x : undefined;
  }

  usersFor(tenantId: string): User[] {
    return [...this.users.values()].filter(u => u.tenantId === tenantId);
  }

  outletFor(tenantId: string, id: string): Outlet | undefined {
    const o = this.outlets.get(id);
    return o && o.tenantId === tenantId ? o : undefined;
  }

  permissionsOf(user: User): Set<string> {
    return new Set(user.roleIds.flatMap(id => this.roles.get(id)?.permissions ?? []));
  }

  log(entry: Omit<AuditEntry, 'at'>) { this.audit.push(Object.freeze({ ...entry, at: Date.now() })); }
  auditFor(tenantId: string): readonly AuditEntry[] { return this.audit.filter(a => a.tenantId === tenantId); }
}
