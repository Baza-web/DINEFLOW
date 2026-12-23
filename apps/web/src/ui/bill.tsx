// The foot of a bill: what is taken off and added between the dishes and the total.
import { Fragment, type ReactNode } from 'react';
import type { Charges } from '../lib/charges';
import { money, percent } from '../lib/format';

export interface Bill extends Partial<Pick<Charges, 'serviceMinor' | 'taxes'>> { subtotalMinor: number; discountMinor: number; discountReason: string | null; totalMinor: number; serviceBp?: number; taxIncluded?: boolean }

export function billRows(b: Bill, discount: ReactNode = `Discount${b.discountReason ? ` (${b.discountReason})` : ''}`): [ReactNode, number][] {
  const taxes = b.taxIncluded ? [] : b.taxes ?? [];
  const rows: [ReactNode, number][] = [
    ...(b.discountMinor > 0 ? [[discount, -b.discountMinor] as [ReactNode, number]] : []),
    ...(b.serviceMinor ? [[`Service charge ${percent(b.serviceBp ?? 0)}`, b.serviceMinor] as [ReactNode, number]] : []),
    ...taxes.map(t => [`${t.name} ${percent(t.bp)}`, t.minor] as [ReactNode, number]),
  ];
  return rows.length ? [['Subtotal', b.subtotalMinor], ...rows] : [];
}
export const taxInside = (b: Bill) => (b.taxIncluded && b.totalMinor > 0 && b.taxes?.length ? `Includes ${b.taxes.map(t => `${t.name} ${percent(t.bp)}, ${money(t.minor)}`).join(' and ')}` : '');
const signed = (minor: number) => (minor < 0 ? `−${money(-minor)}` : money(minor));

export function Totals({ bill, discount, children }: { bill: Bill; discount?: ReactNode; children?: ReactNode }) {
  return (
    <dl className="totals">
      {billRows(bill, discount).map(([label, minor], i) => <Fragment key={i}><dt>{label}</dt><dd>{signed(minor)}</dd></Fragment>)}
      <dt className="big">Total</dt><dd className="big">{money(bill.totalMinor)}</dd>
      {taxInside(bill) && <dt className="wide">{taxInside(bill)}</dt>}
      {children}
    </dl>
  );
}
export const PrintedTotals = ({ bill }: { bill: Bill }) => <>
  {billRows(bill, 'Discount').map(([label, minor], i) => <tr key={i}><td>{label}</td><td>{signed(minor)}</td></tr>)}
  <tr className="sum"><td>Total</td><td>{money(bill.totalMinor)}</td></tr>
  {taxInside(bill) && <tr><td colSpan={2}>{taxInside(bill)}</td></tr>}
</>;
