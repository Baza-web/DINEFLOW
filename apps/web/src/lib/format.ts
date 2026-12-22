import { ApiError, getSession } from './api';

const currency = () => getSession()?.currency ?? 'USD';
const zone = () => getSession()?.timezone;

// Amounts are whole minor units: 1/100 of the currency unit.
export const money = (minor: number) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency: currency(), currencyDisplay: 'narrowSymbol', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(minor / 100);
export const moneyShort = (minor: number) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency: currency(), currencyDisplay: 'narrowSymbol', notation: 'compact', maximumFractionDigits: 1 }).format(minor / 100);
export const count = (n: number) => new Intl.NumberFormat().format(n);
export const percent = (bp: number) => `${bp / 100}%`;
export const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;

// "1,250.50" -> 125050. Undefined when it is not a plain amount with at most two decimals.
export function parseMoney(v: string): number | undefined {
  const s = v.replace(/[,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return undefined;
  const [whole, frac = ''] = s.split('.');
  const minor = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return Number.isSafeInteger(minor) ? minor : undefined;
}
export const parseWhole = (v: string): number | undefined => {
  const s = v.replace(/[,\s]/g, '');
  return /^\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : undefined;
};
export const moneyInput = (minor: number) => (minor / 100).toFixed(2);

export const dateTime = (ms: number) => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: zone() }).format(ms);
export const timeOnly = (ms: number) => new Intl.DateTimeFormat(undefined, { timeStyle: 'short', timeZone: zone() }).format(ms);
// A calendar day (YYYY-MM-DD) has no time zone, so it is formatted as UTC to avoid shifting it.
export const day = (iso: string, opts: Intl.DateTimeFormatOptions = { dateStyle: 'medium' }) =>
  new Intl.DateTimeFormat(undefined, { ...opts, timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`));
export const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: zone() }).format(new Date());
export const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export function ago(ms: number, now = Date.now()) {
  const min = Math.max(0, Math.floor((now - ms) / 60_000));
  return min < 1 ? 'just\u00a0now' : min < 60 ? `${min}\u00a0min` : min < 1440 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${Math.floor(min / 1440)} d`;
}

export const words = (code: string) => { const s = code.replaceAll('_', ' '); return s.charAt(0).toUpperCase() + s.slice(1); };
export const orderType = (t: string) => ({ dine_in: 'Dine-in', takeaway: 'Takeaway', pickup: 'Pickup', delivery: 'Delivery' })[t] ?? words(t);

const MESSAGES: Record<string, string> = {
  invalid_credentials: 'That restaurant, email and password do not match. Check each one and try again.',
  too_many_attempts: 'Too many attempts. Wait a minute, then try again.',
  unauthenticated: 'Your session has ended. Sign in again.',
  forbidden: 'Your role does not allow this. Ask the account owner for access.',
  module_not_available: 'Your plan does not include this.',
  invalid_input: 'Some details are missing or not valid. Check the form and try again.',
  bad_request: 'Some details are missing or not valid. Check the form and try again.',
  conflict: 'That already exists or was changed by someone else. Refresh and try again.',
  internal_error: 'Something went wrong on our side and nothing was saved. Try again.',
  invalid_transition: 'This was already moved on by someone else. Refresh to see the latest.',
  order_not_fully_paid: 'Take the full payment before completing this order. If you gave money back on purpose, add a discount for that amount.',
  refund_before_cancelling: 'Refund the payment first, then cancel the order.',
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
  currencies_differ: 'Both restaurants must use the same currency.',
  invalid_timezone: 'Choose a time zone from the list.',
  invalid_country_or_currency: 'Enter the country as two letters and the currency as three, for example LK and LKR.',
  order_cancelled: 'This order has been cancelled.',
  order_closed: 'This order is already finished.',
  discount_exceeds_total: 'The discount is larger than the order.',
  discount_needs_amount_and_reason: 'Enter a discount amount and a reason.',
  already_paid_more_than_that: 'The customer has already paid more than the discounted total. Refund the difference first.',
  invalid_item: 'An item on this order is no longer on sale. Remove it and try again.',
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
  active_agreement_exists: 'These two already have an active agreement.',
  outlet_limit_reached: 'Your plan has no more outlets available.',
  brand_limit_reached: 'Your plan has no more brands available.',
  company_limit_reached: 'Your plan has no more companies available.',
  user_limit_reached: 'Your plan has no more active users available.',
  email_in_use: 'Someone on your team already uses that email.',
  password_too_short: 'Use a password of at least 8 characters.',
  wrong_current_password: 'Your current password is not right.',
  cannot_change_own_access: 'You cannot change your own access.',
  cannot_manage_user_with_more_access: 'This person has more access than you, so only someone at their level can do this.',
  cannot_grant_permissions_you_do_not_hold: 'You can only give access that you have yourself.',
};
export const errorText = (e: unknown) =>
  e instanceof ApiError ? MESSAGES[e.message] ?? `${words(e.message)}.`
    : e instanceof TypeError ? 'Could not reach the server. Check your connection and try again.'
      : e instanceof Error ? e.message : 'Something went wrong.';
