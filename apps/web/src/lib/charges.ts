// Service charge and taxes on a bill. The web app has the same file (apps/web/src/lib/charges.ts), so
// that a till without internet asks for the same amount; a test keeps the two equal.
// Rates are in hundredths of a percent. A tax that is `onTop` is charged on the taxes before it as well.
export interface Tax { name: string; bp: number; onTop: boolean }
export interface Rates { serviceBp: number; taxes: Tax[]; taxIncluded: boolean }
export interface Charges { serviceMinor: number; taxes: (Tax & { minor: number })[]; taxMinor: number; netMinor: number; totalMinor: number }

export const NO_CHARGES: Rates = { serviceBp: 0, taxes: [], taxIncluded: false };
// Service charge is for being served at a table.
export const ratesFor = (r: Rates, orderType: string): Rates => (orderType === 'dine_in' ? r : { ...r, serviceBp: 0 });

// What each tax comes to for every 10,000 of the price before tax.
function perTenThousand(taxes: Tax[]): number[] {
  let before = 0;
  return taxes.map(t => { const x = t.onTop ? Math.round(t.bp * (10_000 + before)) / 10_000 : t.bp; before += x; return x; });
}
const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);

// `priceMinor` is the food and drink as priced on the menu, less any discount.
export function chargesOn(priceMinor: number, r: Rates): Charges {
  const serviceMinor = Math.round((priceMinor * r.serviceBp) / 10_000);
  const bill = priceMinor + serviceMinor, each = perTenThousand(r.taxes), whole = 10_000 + (r.taxIncluded ? sum(each) : 0);
  const taxes = r.taxes.map((t, i) => ({ ...t, minor: Math.round((bill * each[i]!) / whole) }));
  return finish(priceMinor, serviceMinor, taxes, r.taxIncluded);
}

function finish(priceMinor: number, serviceMinor: number, taxes: Charges['taxes'], taxIncluded: boolean): Charges {
  const bill = priceMinor + serviceMinor, taxMinor = sum(taxes.map(t => t.minor)), beforeTax = taxIncluded ? bill - taxMinor : bill;
  return { serviceMinor, taxes, taxMinor, netMinor: beforeTax - (bill ? Math.round((beforeTax * serviceMinor) / bill) : 0), totalMinor: bill + (taxIncluded ? 0 : taxMinor) };
}

// The other way round: the price that makes a bill come to exactly `totalMinor`, for when money is
// given back. Rounding can leave a cent or two that no price reaches; it goes to the last tax.
export function chargesForTotal(totalMinor: number, r: Rates): Charges & { priceMinor: number } {
  const grown = (1 + r.serviceBp / 10_000) * (1 + (r.taxIncluded ? 0 : sum(perTenThousand(r.taxes)) / 10_000));
  let priceMinor = Math.ceil(totalMinor / grown), c = chargesOn(priceMinor, r);
  while (c.totalMinor > totalMinor) c = chargesOn(--priceMinor, r);
  const left = totalMinor - c.totalMinor;
  if (!left) return { priceMinor, ...c };
  const onTax = c.taxes.length > 0 && !r.taxIncluded;
  return { priceMinor, ...finish(priceMinor, c.serviceMinor + (onTax ? 0 : left), c.taxes.map((t, i) => (onTax && i === c.taxes.length - 1 ? { ...t, minor: t.minor + left } : t)), r.taxIncluded) };
}
