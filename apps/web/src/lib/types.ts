import type { Charges, Rates, Tax } from './charges';

export interface Outlet { id: string; name: string; brandId: string | null; companyId: string | null; qrMode: 'off' | 'menu' | 'order'; serviceBp: number; taxes: Tax[]; taxIncluded: boolean; taxNumber: string | null; stayRates: Rates }
export interface MenuItem { id: string; name: string; category: string; station: string; available: boolean; priceMinor: number; parts: ComboPart[] }
export interface ComboPart { id: string; name: string; items: { itemId: string; extraMinor: number }[] }
export interface Choice { id: string; name: string; priceMinor: number; available: boolean; uses?: { ingredientId: string; qty: number }[] }
export interface OptionGroup { id: string; name: string; min: number; max: number; choices: Choice[]; itemIds: string[] }
export interface OrderLine { id: string; itemId: string; name: string; unitPriceMinor: number; qty: number; station: string; choices: { group: string; name: string; priceMinor: number }[]; note: string | null; partOf: string | null; comboName?: string }
export interface OrderPayment { id: string; method: string; amountMinor: number; refundedMinor: number; status: 'pending' | 'captured' | 'voided'; createdAt: number }
export type OrderStatus = 'new' | 'preparing' | 'ready' | 'completed' | 'cancelled';
export interface Order {
  code?: string; id: string; number: number; outletId: string; type: string; status: OrderStatus; tableLabel: string | null; note: string | null; createdAt: number; tillRef: string | null; guestName: string | null;
  lines: OrderLine[]; subtotalMinor: number; discountMinor: number; discountReason: string | null; cancelReason?: string | null; totalMinor: number;
  serviceBp: number; serviceMinor: number; taxes: Charges['taxes']; taxIncluded: boolean;
  history: { status: string; by: string; at: number }[]; payments: OrderPayment[]; paidMinor: number; pendingMinor: number;
}
export interface TaxReport { from: string; to: string; outlets: { outletId: string; name: string; rooms: boolean; taxNumber: string | null; totalMinor: number; salesMinor: number; serviceMinor: number; taxMinor: number; taxes: { name: string; bp: number; minor: number }[] }[] }
export interface Ticket {
  id: string; orderId: string; outletId: string; station: string; status: 'new' | 'preparing'; orderNumber: number; orderType: string;
  tableLabel: string | null; guestName: string | null; note: string | null; createdAt: number; lines: OrderLine[];
}
export interface Shift {
  id: string; outletId: string; openedBy: string; openedAt: number; openingFloatMinor: number; closedBy: string | null; closedAt: number | null;
  expectedMinor: number; countedMinor: number | null; varianceMinor: number | null; note: string | null;
  lateMinor: number; openingNote: string | null; bankedMinor: number | null; movements: CashMovement[];
  recounts: { countedMinor: number; bankedMinor: number; reason: string; by: string; at: number }[];
}
export interface CashMovement { id: string; kind: string; amountMinor: number; reason: string; at: number; undone: boolean; undoes: boolean }
export interface Ingredient { id: string; name: string; unit: string; reorderLevel: number }
export interface Stock { outletId: string; ingredientId: string; name: string; unit: string; qty: number; valueMinor: number; lastUnitCostMinor: number; low: boolean; negative: boolean }
export interface Movement { id: string; outletId: string; ingredientId: string; type: string; reason?: string; qty: number; valueMinor: number; ref?: string; at: number; undone?: boolean; undoes?: string }
export interface RecipeVersion { version: number; lines: { ingredientId: string; qty: number }[] }
export interface FoodCost { orders: number; revenueMinor: number; costMinor: number; grossProfitMinor: number; foodCostBp: number | null; itemsWithoutRecipe: string[] }
export interface Supplier { id: string; name: string; contact?: string; active: boolean }
export interface PurchaseOrder {
  id: string; number: number; supplierId: string; outletId: string; status: 'draft' | 'approved' | 'partial' | 'received' | 'cancelled';
  lines: { ingredientId: string; qty: number; totalMinor: number; receivedQty: number; receivedMinor: number }[]; createdBy: string; totalMinor: number;
  deliveries: { key: string; at: number; lines: { ingredientId: string; qty: number }[]; cancelled: boolean }[];
}
export interface Invoice {
  id: string; supplierId: string; purchaseOrderId: string; purchaseOrderNumber: number; invoiceNumber: string; invoiceDate: string; dueDate: string;
  outletId: string; totalMinor: number; matchedMinor: number; paidMinor: number; status: 'unpaid' | 'part_paid' | 'paid' | 'cancelled';
  creditMinor: number; dueMinor: number; moneyBackMinor: number; cancelReason: string | null;
  payments: { id: string; kind: 'payment' | 'credit' | 'money_back'; amountMinor: number; method: 'cash' | 'bank' | null; reason: string | null; at: number; undone: boolean }[];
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
export interface Tenant { id: string; name: string; country: string; currency: string; timezone: string; status: string; plan: string | null; owners: string[] }
export interface AuditRow { id: number; email: string | null; action: string; entity: string | null; entityId: string | null; at: number }
export interface Agreement {
  id: string; counterpartName: string; status: 'active' | 'terminated'; royaltyModel: 'flat' | 'tiered'; flatRateBp: number | null; minimumGuaranteedMinor: number | null;
  tiers: { tierOrder: number; salesFromMinor: number; salesToMinor: number | null; rateBp: number }[]; role: 'franchisor' | 'franchisee'; startsOn: string; endsOn: string | null;
}
export interface AnyAgreement { id: string; franchisor: string; franchisee: string; status: 'active' | 'terminated'; startsOn: string; endsOn: string | null }
export interface RoyaltyStatement {
  id: string; agreementId: string; periodStart: string; periodEnd: string; grossSalesMinor: number; computedRoyaltyMinor: number; royaltyDueMinor: number;
  role: 'franchisor' | 'franchisee'; paidOn: string | null;
}

// ---------- Hotel ----------
export interface RoomType { id: string; outletId: string; name: string; sleeps: number; rateMinor: number; weekendRateMinor: number | null; supplies: { ingredientId: string; qty: number }[]; rates: { id: string; name: string; firstNight: string; lastNight: string; rateMinor: number }[] }
export interface Room { id: string; outletId: string; roomTypeId: string; number: string; housekeeping: 'clean' | 'dirty'; inService: boolean; occupied: boolean }
export interface HotelSetup { today: string; types: RoomType[]; rooms: Room[] }
export interface Guest { id?: string; name: string; phone?: string | null; email?: string | null }
export interface Booking {
  code: string; id: string; number: number; outletId: string; roomId: string; roomNumber: string; roomTypeId: string; roomTypeName: string; guest: Guest & { id: string }; guestsCount: number;
  arrival: string; departure: string; status: 'booked' | 'in_house' | 'checked_out' | 'cancelled' | 'no_show'; source: string; note: string | null; closedReason: string | null;
  stayRates: Rates; stay: { totalMinor: number; serviceMinor: number; taxes: Charges['taxes'] };
  nights: { night: string; rateMinor: number; totalMinor: number; charged: boolean }[];
  entries: { id: string; kind: string; description: string; amountMinor: number; method: 'cash' | 'card' | 'bank' | null; orderId: string | null; at: number; undone: boolean; undoes: boolean }[];
  balanceMinor: number; toComeMinor: number; dueMinor: number; refundableMinor: number;
}
export interface FreeType { roomTypeId: string; name: string; sleeps: number; totalMinor: number; nights: { night: string; rateMinor: number }[]; rooms: { id: string; number: string; clean: boolean }[] }
export interface Occupancy { rooms: number; daily: { date: string; sold: number; revenueMinor: number }[]; sold: number; revenueMinor: number; occupancyBp: number | null; averageRateMinor: number | null; revenuePerRoomMinor: number | null }

// ---------- Tables ----------
export interface DiningTable { id: string; label: string; area: string; seats: number; active: boolean; seatedId: string | null; openOrders: number }
export interface Reservation {
  code: string; id: string; outletId: string; tableId: string; table: string; seats: number; party: number; status: 'booked' | 'seated' | 'done' | 'cancelled' | 'no_show'; note: string | null;
  guest: Guest & { id: string }; date: string; time: string; minutes: number; orders: { id: string; number: number; status: string; totalMinor: number }[];
}

// ---------- Platform ----------
export interface Plan { code: string; name: string; priceUsdCents: number | null; modules: string[]; limits: Record<string, number> }
export interface Monitor { checks: { code: string; about: string }[]; runs: { at: number; tookMs: number; tenants: number; checks: number; problems: { check: string; tenantId: string; tenant: string; count: number; example: string }[] }[] }
