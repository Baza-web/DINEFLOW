export interface Outlet { id: string; name: string; brandId: string | null; companyId: string | null }
export interface MenuItem { id: string; name: string; category: string; station: string; available: boolean; priceMinor: number }
export interface OrderLine { itemId: string; name: string; unitPriceMinor: number; qty: number; station: string }
export interface OrderPayment { id: string; method: string; amountMinor: number; refundedMinor: number; status: 'pending' | 'captured' | 'voided'; createdAt: number }
export type OrderStatus = 'new' | 'preparing' | 'ready' | 'completed' | 'cancelled';
export interface Order {
  id: string; number: number; outletId: string; type: string; status: OrderStatus; tableLabel: string | null; note: string | null; createdAt: number;
  lines: OrderLine[]; subtotalMinor: number; discountMinor: number; discountReason: string | null; totalMinor: number;
  history: { status: string; by: string; at: number }[]; payments: OrderPayment[]; paidMinor: number; pendingMinor: number;
}
export interface Ticket {
  id: string; orderId: string; outletId: string; station: string; status: 'new' | 'preparing'; orderNumber: number; orderType: string;
  tableLabel: string | null; note: string | null; createdAt: number; lines: OrderLine[];
}
export interface Shift {
  id: string; outletId: string; openedBy: string; openedAt: number; openingFloatMinor: number; closedBy: string | null; closedAt: number | null;
  expectedMinor: number; countedMinor: number | null; varianceMinor: number | null; note: string | null;
  openingNote: string | null; bankedMinor: number | null; movements: { kind: string; amountMinor: number; reason: string; at: number }[];
}
export interface Ingredient { id: string; name: string; unit: string; reorderLevel: number }
export interface Stock { outletId: string; ingredientId: string; name: string; unit: string; qty: number; valueMinor: number; lastUnitCostMinor: number; low: boolean; negative: boolean }
export interface Movement { id: string; outletId: string; ingredientId: string; type: string; reason?: string; qty: number; valueMinor: number; at: number }
export interface RecipeVersion { version: number; lines: { ingredientId: string; qty: number }[] }
export interface FoodCost { orders: number; revenueMinor: number; costMinor: number; grossProfitMinor: number; foodCostBp: number | null; itemsWithoutRecipe: string[] }
export interface Supplier { id: string; name: string; contact?: string; active: boolean }
export interface PurchaseOrder {
  id: string; number: number; supplierId: string; outletId: string; status: 'draft' | 'approved' | 'partial' | 'received' | 'cancelled';
  lines: { ingredientId: string; qty: number; totalMinor: number; receivedQty: number; receivedMinor: number }[]; createdBy: string; totalMinor: number;
}
export interface Invoice {
  id: string; supplierId: string; purchaseOrderId: string; purchaseOrderNumber: number; invoiceNumber: string; invoiceDate: string; dueDate: string;
  outletId: string; totalMinor: number; matchedMinor: number; paidMinor: number; status: 'unpaid' | 'part_paid' | 'paid';
}
export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
export interface Account { id: string; code: string; name: string; type: AccountType }
export interface JournalEntry { id: string; number: number; memo: string; source: string; reverses?: string; reversedBy?: string; at: number; lines: { accountId: string; debitMinor: number; creditMinor: number }[] }
export interface StatementRow { accountId: string; code: string; name: string; amountMinor: number }
export interface ProfitAndLoss {
  from: string; to: string;
  revenue: StatementRow[]; costOfSales: StatementRow[]; expenses: StatementRow[];
  revenueMinor: number; costOfSalesMinor: number; expensesMinor: number; grossProfitMinor: number; netProfitMinor: number;
}
export interface BalanceSheet {
  asOf: string;
  assets: StatementRow[]; liabilities: StatementRow[]; equity: StatementRow[]; earningsMinor: number;
  assetsMinor: number; liabilitiesMinor: number; equityMinor: number; balanced: boolean; stockOnHandMinor: number;
}
export interface Dashboard {
  today: string; daily: { date: string; salesMinor: number; orders: number }[];
  current: Totals; previous: Totals; todaySalesMinor: number; todayOrders: number;
  topItems: { itemId: string; name: string; qty: number; valueMinor: number }[];
  byMethod: { name: string; salesMinor: number }[]; byOutlet: { name: string; salesMinor: number }[];
  attention: { openOrders: number; pendingPayments: number; openShifts: number | null; lowStock: number | null; ordersToApprove: number | null; overdueInvoices: number | null };
}
interface Totals { salesMinor: number; orders: number; averageOrderMinor: number | null }
export interface User { id: string; email: string; active: boolean; roleIds: string[] }
export interface Role { id: string; name: string; permissions: string[] }
export interface Tenant { id: string; name: string; country: string; currency: string; timezone: string; status: string; plan: string | null }
export interface AuditRow { id: number; email: string | null; action: string; entity: string | null; entityId: string | null; at: number }
export interface Agreement {
  id: string; counterpartName: string; status: 'active' | 'terminated'; royaltyModel: 'flat' | 'tiered'; flatRateBp: number | null; minimumGuaranteedMinor: number | null;
  tiers: { tierOrder: number; salesFromMinor: number; salesToMinor: number | null; rateBp: number }[]; role: 'franchisor' | 'franchisee';
}
export interface RoyaltyStatement {
  id: string; agreementId: string; periodStart: string; periodEnd: string; grossSalesMinor: number; computedRoyaltyMinor: number; royaltyDueMinor: number;
  status: 'computed' | 'invoiced' | 'paid'; role: 'franchisor' | 'franchisee';
}
