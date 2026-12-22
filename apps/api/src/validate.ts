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

export const isCountry = (v: string) => /^[A-Z]{2}$/.test(v);
export const isCurrency = (v: string) => /^[A-Z]{3}$/.test(v);
