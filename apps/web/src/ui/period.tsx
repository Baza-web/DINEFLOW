import { useState, type ReactNode } from 'react';
import { addDays, today } from '../lib/format';
import { Notice, Segmented } from './ui';

// This month, last month, this year or any two days. Children are drawn only for a period that makes sense.
export function Period({ children }: { children: (from: string, to: string) => ReactNode }) {
  const now = today(), month = now.slice(0, 8) + '01', lastEnd = addDays(month, -1);
  const presets: Record<string, [string, string]> = { month: [month, now], last: [lastEnd.slice(0, 8) + '01', lastEnd], year: [now.slice(0, 5) + '01-01', now] };
  const [range, setRange] = useState<[string, string]>(presets.month!);
  const [from, to] = range;
  return <>
    <div className="toolbar">
      <Segmented label="Period" value={Object.keys(presets).find(k => presets[k]!.join() === range.join()) ?? ''} options={[['month', 'This month'], ['last', 'Last month'], ['year', 'This year']]} onChange={k => setRange(presets[k]!)} />
      <input type="date" aria-label="From" value={from} max={to} onChange={e => setRange([e.target.value, to])} /><span>to</span><input type="date" aria-label="To" value={to} min={from} onChange={e => setRange([from, e.target.value])} />
    </div>
    {from && to && from <= to ? children(from, to) : <Notice>Choose a start date that is on or before the end date.</Notice>}
  </>;
}
