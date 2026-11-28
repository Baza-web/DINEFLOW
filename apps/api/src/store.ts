// In-memory store standing in for PostgreSQL in Phase 1 tests.
// Every tenant-owned read goes through tenant-scoped methods, mirroring RLS.

export interface User { id: string; tenantId: string | null; email: string; passwordHash: string; active: boolean; roleIds: string[] }
export interface Role { id: string; tenantId: string | null; name: string; permissions: string[] }
export interface Outlet { id: string; tenantId: string; name: string }
export interface Plan { code: string; modules: string[]; limits: Record<string, number> }
export interface Subscription { tenantId: string; planCode: string; status: string }
export interface AuditEntry { tenantId: string | null; userId: string | null; action: string; entity?: string; entityId?: string; at: number }

export class Store {
  users = new Map<string, User>();
  roles = new Map<string, Role>();
  outlets = new Map<string, Outlet>();
  plans = new Map<string, Plan>();
  subscriptions = new Map<string, Subscription>();
  private audit: AuditEntry[] = [];
  private seq = 0;

  id(prefix: string): string { return `${prefix}_${++this.seq}`; }

  userByEmail(tenantId: string, email: string) {
    return [...this.users.values()].find(u => u.tenantId === tenantId && u.email === email);
  }

  outletsFor(tenantId: string): Outlet[] {
    return [...this.outlets.values()].filter(o => o.tenantId === tenantId);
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
