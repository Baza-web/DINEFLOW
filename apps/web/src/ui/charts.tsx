import { useEffect, useRef, useState } from 'react';
import { day, money, moneyShort, plural } from '../lib/format';

function niceMax(v: number) {
  if (v <= 0) return 0;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map(m => m * p).find(m => m >= v)!;
}

// `unit` is what is counted beside the money: orders sold, or rooms.
export function DailySales({ days, unit = 'order' }: { unit?: string; days: { date: string; salesMinor: number; orders: number }[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  const [active, setActive] = useState<number | null>(null);
  useEffect(() => {
    const o = new ResizeObserver(([e]) => setW(e!.contentRect.width));
    o.observe(box.current!);
    return () => o.disconnect();
  }, []);

  const H = 240, left = 60, bottom = 26, top = 10;
  const max = niceMax(Math.max(...days.map(d => d.salesMinor))) || 10000;
  // Refunds can exceed takings on a day; the scale then extends below zero.
  const min = -niceMax(-Math.min(0, ...days.map(d => d.salesMinor)));
  const plotH = H - top - bottom;
  const y = (v: number) => top + ((max - v) / (max - min)) * plotH;
  const step = Math.max(0, w - left) / days.length;
  const barW = Math.min(34, Math.max(1, step - 2));
  const labelEvery = Math.max(1, Math.ceil(56 / Math.max(1, step)));
  const at = active === null ? null : days[active]!;
  const bar = (x: number, v: number) => {
    const h = Math.abs(y(v) - y(0)), r = Math.min(6, barW / 2, h), up = v >= 0 ? 1 : -1, end = y(v);
    return `M${x},${y(0)}V${end + up * r}Q${x},${end} ${x + r},${end}H${x + barW - r}Q${x + barW},${end} ${x + barW},${end + up * r}V${y(0)}Z`;
  };

  return (
    <div className="chart" ref={box} onPointerLeave={() => setActive(null)}>
      {w > 0 && (
        <svg width={w} height={H} role="group" aria-label="Income for each day. Use the arrow keys to read each day.">
          {[...new Set([min, 0, max / 2, max])].map(v => (
            <g key={v}><line x1={left} x2={w} y1={y(v)} y2={y(v)} className={v === 0 ? 'axis' : 'grid'} /><text x={left - 8} y={y(v) + 4} textAnchor="end">{moneyShort(v)}</text></g>
          ))}
          {days.map((d, i) => {
            const x = left + i * step + (step - barW) / 2;
            return (
              <g key={d.date}>
                {d.salesMinor !== 0 && <path d={bar(x, d.salesMinor)} className={active === i ? 'bar on' : i === days.length - 1 ? 'bar latest' : 'bar'} />}
                {(days.length - 1 - i) % labelEvery === 0 && <text x={left + (i + .5) * step} y={H - 6} textAnchor="middle">{day(d.date, days.length <= 7 ? { weekday: 'short', day: 'numeric' } : { day: 'numeric', month: 'short' })}</text>}
                <rect x={left + i * step} y={0} width={step} height={H - bottom} className="hit" tabIndex={i === (active ?? days.length - 1) ? 0 : -1}
                  role="img" aria-label={`${day(d.date)}: ${money(d.salesMinor)}, ${plural(d.orders, unit)}`}
                  onPointerEnter={() => setActive(i)} onPointerDown={() => setActive(i)} onFocus={() => setActive(i)} onBlur={() => setActive(null)}
                  onKeyDown={e => {
                    const n = e.key === 'ArrowLeft' ? i - 1 : e.key === 'ArrowRight' ? i + 1 : i;
                    if (n === i || n < 0 || n >= days.length) return;
                    e.preventDefault();
                    (e.currentTarget.ownerSVGElement!.querySelectorAll<SVGRectElement>('.hit')[n])!.focus();
                  }} />
              </g>
            );
          })}
        </svg>
      )}
      {at && <div className="tip" style={{ left: Math.min(Math.max(left + (active! + .5) * step, 80), w - 80) }} aria-hidden><strong>{money(at.salesMinor)}</strong><span>{plural(at.orders, unit)} · {day(at.date)}</span></div>}
    </div>
  );
}

// Ranked amounts with the value written beside each bar, so no tooltip is needed to read them.
export function RankedBars({ rows }: { rows: { key: string; name: string; valueMinor: number; note?: string }[] }) {
  const max = Math.max(1, ...rows.map(r => r.valueMinor));
  return (
    <ul className="ranked">
      {rows.map(r => (
        <li key={r.key}>
          <div><span>{r.name}</span><span>{r.note && <small>{r.note}</small>}<strong>{money(r.valueMinor)}</strong></span></div>
          <i style={{ width: `${Math.max(0, (r.valueMinor / max) * 100)}%` }} />
        </li>
      ))}
    </ul>
  );
}
