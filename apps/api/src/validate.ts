import type { Rates } from './charges.ts';

export const isMinor = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
export const isPosInt = (v: unknown): v is number => isMinor(v) && v > 0;

// A real calendar day as YYYY-MM-DD (rejects 2026-02-30).
export const isDate = (v: unknown): v is string => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};

// ?from=&to=, both inclusive.
export function dateRange(url: URL): { from: string; to: string } | undefined {
  const from = url.searchParams.get('from'), to = url.searchParams.get('to');
  return isDate(from) && isDate(to) && from <= to ? { from, to } : undefined;
}

const isRate = (v: unknown): v is number => isMinor(v) && v <= 10_000;
export function readCharges(b: Record<string, unknown>, str: (v: unknown) => string | undefined): (Rates & { taxNumber: string | null }) | undefined {
  const { serviceBp, taxIncluded, taxes } = b, taxNumber = str(b.taxNumber) ?? null;
  if (!isRate(serviceBp) || typeof taxIncluded !== 'boolean' || !Array.isArray(taxes) || taxes.length > 4 || (taxNumber?.length ?? 0) > 40) return undefined;
  const list = taxes.map(t => ({ name: str(t?.name) ?? '', bp: t?.bp, onTop: t?.onTop }));
  const good = (t: (typeof list)[number]): t is Rates['taxes'][number] => t.name.length > 0 && t.name.length <= 20 && isPosInt(t.bp) && t.bp <= 10_000 && typeof t.onTop === 'boolean';
  return list.every(good) && new Set(list.map(t => t.name.toLowerCase())).size === list.length ? { serviceBp, taxIncluded, taxes: list, taxNumber } : undefined;
}

export const isCountry = (v: string) => /^[A-Z]{2}$/.test(v);
export const isCurrency = (v: string) => /^[A-Z]{3}$/.test(v);
