import { ApiError, getSession } from './api';

// A guest's page has no session, only a place.
let placeCurrency: string | undefined;
export const setCurrency = (code: string) => { placeCurrency = code; };
const currency = () => placeCurrency ?? getSession()?.currency ?? 'USD';
const zone = () => getSession()?.timezone;

// Amounts are typed with a decimal point, so they are shown with one too, even where the browser's
// language would use a comma.
const NUMBERS = new Intl.NumberFormat().formatToParts(1.5).some(p => p.type === 'decimal' && p.value === '.') ? undefined : 'en';

// Amounts are whole minor units: cents for most currencies, fils (1/1000) for some, none for yen.
export const decimals = (code = currency()) => new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits ?? 2;
export const minorPerUnit = () => 10 ** decimals();
export const money = (minor: number) =>
  new Intl.NumberFormat(NUMBERS, { style: 'currency', currency: currency(), currencyDisplay: 'narrowSymbol' }).format(minor / minorPerUnit());
export const moneyShort = (minor: number) =>
  new Intl.NumberFormat(NUMBERS, { style: 'currency', currency: currency(), currencyDisplay: 'narrowSymbol', notation: 'compact', minimumFractionDigits: 0, maximumFractionDigits: 1 }).format(minor / minorPerUnit());
export const count = (n: number) => new Intl.NumberFormat(NUMBERS).format(n);
export const percent = (bp: number) => `${bp / 100}%`;
export const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;

// Commas count only as thousands separators ("1,250" or "1,25,000"). "12,50" is refused rather than
// read as 1250, because the person almost certainly meant twelve and a half.
const plain = (v: string) => { const s = v.replace(/\s/g, ''); return /^\d+(\.\d+)?$/.test(s) ? s : /^\d{1,3}(,\d{2,3})*,\d{3}(\.\d+)?$/.test(s) ? s.replaceAll(',', '') : undefined; };

// "1,250.50" -> 125050. Undefined when it is not a plain amount the currency can hold.
export function parseMoney(v: string, places = decimals()): number | undefined {
  const [whole, frac = ''] = plain(v)?.split('.') ?? [];
  if (whole === undefined || frac.length > places) return undefined;
  const minor = Number(whole + frac.padEnd(places, '0'));
  return Number.isSafeInteger(minor) ? minor : undefined;
}
export const parseWhole = (v: string): number | undefined => {
  const n = Number(plain(v) ?? NaN);
  return Number.isSafeInteger(n) && !v.includes('.') ? n : undefined;
};
export const moneyInput = (minor: number) => (minor / minorPerUnit()).toFixed(decimals());

// The year shows only when it is not this one.
export const dateTime = (ms: number) => new Intl.DateTimeFormat(undefined, { year: day0(ms).slice(0, 4) === today().slice(0, 4) ? undefined : 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: zone() }).format(ms);
const day0 = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: zone() }).format(ms);
export const timeOnly = (ms: number) => new Intl.DateTimeFormat(undefined, { timeStyle: 'short', timeZone: zone() }).format(ms);
// A calendar day (YYYY-MM-DD) has no time zone, so it is formatted as UTC to avoid shifting it.
export const day = (iso: string, opts: Intl.DateTimeFormatOptions = { dateStyle: 'medium' }) =>
  new Intl.DateTimeFormat(undefined, { ...opts, timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`));
export const today = () => day0(Date.now());
export const minuteOfDay = () => { const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: zone(), hour: '2-digit', minute: '2-digit' }).format(Date.now()).split(':').map(Number); return h! * 60 + m!; };
export const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export function ago(ms: number, now = Date.now()) {
  const min = Math.max(0, Math.floor((now - ms) / 60_000));
  return min < 1 ? 'just\u00a0now' : min < 60 ? `${min}\u00a0min` : min < 1440 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${Math.floor(min / 1440)} d`;
}

export const words = (code: string) => { const s = code.replaceAll('_', ' '); return s.charAt(0).toUpperCase() + s.slice(1); };
export const orderType = (t: string) => ({ dine_in: 'Dine-in', takeaway: 'Takeaway', pickup: 'Pickup', delivery: 'Delivery' })[t] ?? words(t);

const MESSAGES: Record<string, string> = {
  invalid_credentials: 'That restaurant, email and password do not match. Check each one and try again.',
  too_many_attempts: 'Too many attempts. Wait a while, then try again.',
  password_too_short: 'Use a password of at least 8 characters.',
  password_too_common: 'That password is easy to guess. Choose one that is not a common word, a number or your own name.',
  name_in_use: 'Another business already uses that name. Add the town or a second word, because people sign in with it.',
  cancel_needs_permission: 'The kitchen has started this order, so only a manager can cancel it.',
  cancel_needs_reason: 'Say why the order is cancelled.',
  drawer_counted_by_someone_else: 'This cash belongs in a drawer that someone else has counted. A manager has to sign in here and send it.',
  unauthenticated: 'Your session has ended. Sign in again.',
  forbidden: 'Your role does not allow this. Ask the account owner for access.',
  module_not_available: 'Your plan does not include this.',
  invalid_input: 'Some details are missing or not valid. Check the form and try again.',
  invalid_dates: 'Choose a leaving date after the arrival date.',
  arrival_in_past: 'The arrival date has already passed.',
  room_not_available: 'That room is already taken for some of those nights. Choose another room or other dates.',
  too_many_guests: 'That is more people than the room sleeps.',
  room_has_bookings: 'This room has guests or bookings. Move them to another room first.',
  rate_dates_overlap: 'Another price already covers some of those nights. Remove it first.',
  not_arrival_day: 'The guest is not due yet. Change the arrival date first if they came early.',
  stay_is_over: 'This stay is already over. Extend it first, or mark it as a no-show.',
  room_occupied: 'The last guest has not checked out of this room yet.',
  room_not_clean: 'This room still needs cleaning. Mark it clean first, or choose another room.',
  leaving_early: 'The guest is booked for longer. Shorten the stay first, so they are not charged for nights they do not use.',
  bill_not_settled: 'The bill has to be settled before checkout.',
  orders_unfinished: 'An order signed to this room is still open. Finish or cancel it first.',
  stayed_past_departure: 'The guest was due to leave earlier. Say whether they left on time, or change the leaving date.',
  refund_needs_permission: 'Only a manager can pay money back. Keep what was paid, or ask a manager.',
  price_needs_permission: "That room costs more. Charge the new room's price, or ask a manager for a free upgrade.",
  booking_closed: 'This booking is already finished.',
  already_arrived: 'The guest is already in the hotel, so this booking cannot be cancelled. Shorten the stay and check them out.',
  guest_not_in_house: 'This guest is not checked in.',
  guest_checked_out: 'This guest has already checked out. Refund them from their booking instead.',
  exceeds_deposit: 'That is more than the guest has paid.',
  refund_method_needed: 'Choose how the rest is paid back.',
  table_not_free: 'That table is already reserved at that time. Choose another table or time.',
  no_table_free: 'No table for that many people is free then. Try another time, or choose tables yourself.',
  table_occupied: 'Guests are still at this table. Free it first, or choose another table.',
  table_has_reservations: 'This table has reservations. Move them first.',
  time_in_past: 'That time has already passed.',
  orders_not_paid: 'An order for this table is not paid yet.',
  reservation_closed: 'This reservation is already finished.',
  invalid_reservation: 'This party is no longer at the table. Start the order again without them.',
  code_not_found: 'This code is no longer in use. Ask the staff.',
  ordering_closed: 'Orders from phones are switched off right now. Please order with the staff.',
  menu_changed: 'The menu or a price has just changed. Look at your order again, then send it.',
  too_many_waiting: 'Several orders from this code are still waiting for an answer. Please ask the staff.',
  name_needed: 'Enter your name, so we can call you when it is ready.',
  guest_order_changed: 'The menu or a price has changed since the guest sent this. Decline it and ask them to order again.',
  guest_order_gone: 'This order is no longer waiting. The guest took it back, or someone else answered it.',
  guest_party_left: 'The guests who sent this have left. Decline it.',
  room_not_occupied: 'This opens once you have checked in. Please ask at reception.',
  already_asked: 'We already have that request and are on it.',
  already_done: 'Someone has already done this.',
  bad_request: 'Some details are missing or not valid. Check the form and try again.',
  conflict: 'That already exists or was changed by someone else. Refresh and try again.',
  internal_error: 'Something went wrong on our side and nothing was saved. Try again.',
  invalid_transition: 'This was already moved on by someone else. Refresh to see the latest.',
  order_not_fully_paid: 'Take the full payment before completing this order. If you gave money back on purpose, add a discount for that amount.',
  refund_before_cancelling: 'Refund the payment first, then cancel the order.',
  not_enough_in_drawer: 'The drawer does not hold that much. Check the amount, or choose other cash.',
  cannot_be_undone: 'This cannot be undone here.',
  already_undone: 'This has already been undone.',
  next_drawer_opened: 'The next drawer was opened with this count, so it can no longer be changed.',
  shift_still_open: 'This drawer is still open. Count and close it first.',
  undo_payments_first: 'Undo the payments and credits on this invoice first, then cancel it.',
  invoice_cancelled: 'This invoice has been cancelled.',
  exceeds_paid: 'That is more than you paid on this invoice.',
  undo_money_back_first: 'The supplier gave some of this back. Undo that first.',
  cancel_invoice_first: 'An invoice covers these goods. Cancel the invoice first, then the delivery.',
  undo_refund_first: 'Some of this was already paid back to the guest. Undo that first.',
  stay_has_charges: 'There are already charges on this bill, so the check-in can no longer be undone. Undo them first, or check the guest out.',
  exceeds_outstanding: 'That is more than the amount still owed.',
  exceeds_refundable: 'That is more than can still be refunded on this payment.',
  payment_not_captured: 'This payment has not been confirmed yet, so there is nothing to refund.',
  payment_voided: 'This payment was cancelled.',
  payment_already_captured: 'This payment has already been confirmed. Refund it instead.',
  no_open_shift: 'The cash drawer for this outlet is closed. Open it first, or choose other cash.',
  float_differs_from_last_count: 'This is not what was left in the drawer last time. Say why in the note.',
  higher_price_needs_approver: 'This costs more than was ordered. Someone who can approve purchase orders, and did not raise this one, has to accept it.',
  insufficient_stock: 'There is not that much in stock to move.',
  only_manual_entries: 'Only entries made by hand can be reversed. Correct a sale with a refund, and stock with a count.',
  date_in_future: 'The date cannot be in the future.',
  period_not_finished: 'That period has not finished yet, so sales could be missed.',
  outside_agreement: 'The agreement does not cover that month.',
  overlaps_earlier_agreement: 'An earlier agreement between these two still covers that day. Start this one after it.',
  active_agreement_exists: 'These two already have an agreement. End it first.',
  already_billed_past_that: 'Royalties are already worked out past that day.',
  before_start: 'That is before the agreement starts.',
  agreement_ended: 'This agreement already has a last day.',
  already_settled: 'This is already recorded as paid.',
  before_period_end: 'Choose the day the money moved, after the month was over.',
  currencies_differ: 'Both restaurants must use the same currency.',
  invalid_timezone: 'Choose a time zone from the list.',
  invalid_country_or_currency: 'Enter the country as two letters and the currency as three, for example LK and LKR.',
  order_cancelled: 'This order has been cancelled.',
  order_closed: 'This order is already finished.',
  discount_exceeds_total: 'The discount is larger than the order.',
  discount_needs_amount_and_reason: 'Enter a discount amount and a reason.',
  already_paid_more_than_that: 'The customer has already paid more than the discounted total. Refund the difference first.',
  invalid_choice: 'Something on this order is no longer offered that way. Remove it and add it again.',
  menu_price_needs_permission: 'Your role cannot change prices. Leave the prices as they are, or ask someone who can.',
  duplicate_choice: 'Two choices have the same name.',
  combo_in_combo: 'A combo cannot be part of another combo.',
  invalid_item: 'An item on this order is no longer on sale. Remove it and try again.',
  total_changed: 'A price has changed. Check the new total with the customer, then try again.',
  sale_too_old: 'This was sold more than 14 days ago. Enter it as a new order, then remove it here.',
  shift_already_open: 'The cash drawer for this outlet is already open.',
  shift_already_closed: 'This cash drawer was already closed.',
  segregation_of_duties: 'You created this order, so someone else has to approve it.',
  over_receipt: 'That is more than was ordered.',
  invoice_already_entered: 'This supplier invoice number has already been entered.',
  exceeds_received_value: 'The invoice is for more than the goods received and not yet invoiced. Receive the rest first, or check the invoice.',
  already_reversed: 'This entry has already been reversed.',
  unbalanced: 'Debits and credits must be equal.',
  invalid_period: 'Choose a start date that is on or before the end date.',
  period_already_computed: 'A royalty statement already covers some of these days.',
  franchisee_finance_module_required: "The franchisee's plan must include finance before royalties can be worked out.",
  agreement_not_active: 'This agreement is no longer active.',
  outlet_limit_reached: 'Your plan has no more outlets available.',
  brand_limit_reached: 'Your plan has no more brands available.',
  company_limit_reached: 'Your plan has no more companies available.',
  user_limit_reached: 'Your plan has no more active users available.',
  email_in_use: 'Someone on your team already uses that email.',
  wrong_current_password: 'Your current password is not right.',
  cannot_change_own_access: 'You cannot change your own access.',
  cannot_manage_user_with_more_access: 'This person has more access than you, so only someone at their level can do this.',
  cannot_grant_permissions_you_do_not_hold: 'You can only give access that you have yourself.',
};
export const errorText = (e: unknown) =>
  e instanceof ApiError ? MESSAGES[e.message] ?? `${words(e.message)}.`
    : e instanceof TypeError || (e instanceof DOMException && e.name === 'TimeoutError') ? 'Could not reach the server. Check your connection and try again.'
      : e instanceof Error ? e.message : 'Something went wrong.';
