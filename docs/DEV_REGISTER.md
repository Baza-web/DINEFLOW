# Development Control Register

Statuses: Not Started · In Development · Implemented · Tested · Partially Implemented · Blocked · Requires Configuration · Requires Owner Approval · Production Approved

| Phase | Module / Feature | Backend | Database | Tests | Status |
|---|---|---|---|---|---|
| 1 | Architecture docs | – | – | – | Implemented |
| 1 | Tenant context from verified token (skeleton) | Implemented | Migration written, not executed (G6) | Tested (in-memory) | Partially Implemented |
| 1 | RBAC permission check | Implemented | Migration written | Tested | Partially Implemented |
| 1 | Subscription entitlement gate | Implemented | Migration written | Tested | Partially Implemented |
| 1 | Audit log (append-only) | Implemented (in-memory) | Migration with immutability trigger | Tested | Partially Implemented |
| 2 | Tenant onboarding, status lifecycle, plan change (platform admin) | Implemented (in-memory) | Schema covers tenants/subscriptions | Tested | Partially Implemented |
| 2 | Plan limits (companies, brands, outlets, users) | Implemented | plan_limits | Tested | Partially Implemented |
| 2 | Billing, payments, invoices, resellers | – | – | – | Not Started (needs gateway, G3) |
| 3 | Companies, brands, outlets with tenant-checked hierarchy | Implemented | Migration written | Tested | Partially Implemented |
| 3 | Roles/users, anti-privilege-escalation, immediate deactivation | Implemented | Migration written | Tested | Partially Implemented |
| 3 | MFA, regions, departments, employees/HR profiles, approval engine | – | – | – | Not Started |
| 1 | CI/CD, monitoring, design system | – | – | – | Not Started |
| 4–15 | All other modules | – | – | – | Not Started |
