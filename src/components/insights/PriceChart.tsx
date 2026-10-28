import type { HistoryDay } from "../catalogue/types";
import { formatCents } from "../catalogue/money";
import styles from "./insights.module.css";

export function priceTicks(min: number, max: number): number[] {
  const span = max - min || 1;
  return [...new Set([min, Math.round(min + span / 2), max])];
}

// Accessible SVG line chart of USD reference history. It never interpolates:
// days with missing/incomparable/non-USD points are rendered as gaps, and no
// line is drawn across a segment break. The adjacent data table is the
// authoritative accessible equivalent.
export function PriceChart({ days }: { days: readonly HistoryDay[] }) {
  const width = 640;
  const height = 240;
  const pad = { left: 44, right: 16, top: 16, bottom: 32 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const values = days.flatMap((day) => (day.points.length === 1 && day.reason === null ? [Number(day.points[0]!.value.amount_cents)] : []));
  const max = values.length ? Math.max(...values) : 0;
  const min = values.length ? Math.min(...values) : 0;
  const span = max - min || 1;
  const xFor = (index: number) => pad.left + (days.length <= 1 ? plotW / 2 : (index * plotW) / (days.length - 1));
  const yFor = (value: number) => pad.top + plotH - ((value - min) / span) * plotH;

  const points: { x: number; y: number; day: HistoryDay }[] = [];
  days.forEach((day, index) => {
    if (day.points.length === 1 && day.reason === null) points.push({ x: xFor(index), y: yFor(Number(day.points[0]!.value.amount_cents)), day });
  });

  const segments: { x1: number; y1: number; x2: number; y2: number }[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const aIndex = days.indexOf(a.day);
    const bIndex = days.indexOf(b.day);
    const separated = days.slice(aIndex + 1, bIndex + 1).some((d) => d.break_before);
    if (bIndex - aIndex === 1 && !days[bIndex]!.break_before && !separated) {
      segments.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
    }
  }

  const yTicks = priceTicks(min, max);

  return (
    <figure className={styles.chartWrap}>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="USD reference price history chart">
        <line x1={pad.left} y1={pad.top} x2={pad.left} y2={pad.top + plotH} stroke="var(--line)" />
        <line x1={pad.left} y1={pad.top + plotH} x2={pad.left + plotW} y2={pad.top + plotH} stroke="var(--line)" />
        {yTicks.map((value) => (
          <g key={value}>
            <line x1={pad.left} y1={yFor(value)} x2={pad.left + plotW} y2={yFor(value)} stroke="var(--separator)" strokeDasharray="3 3" />
            <text x={pad.left - 6} y={yFor(value) + 4} textAnchor="end" fontSize="11" fill="var(--muted)">{formatCents(String(value))}</text>
          </g>
        ))}
        {segments.map((s, i) => <line key={i} x1={s.x1} y1={s.y1} x2={s.x2} y2={s.y2} stroke="var(--primary)" strokeWidth="2" />)}
        {points.map((p) => <circle key={p.day.day} cx={p.x} cy={p.y} r="3.5" fill="var(--primary)" />)}
        {days[0] && <text x={pad.left} y={height - 8} fontSize="11" fill="var(--muted)">{days[0].day}</text>}
        {days[days.length - 1] && <text x={pad.left + plotW} y={height - 8} textAnchor="end" fontSize="11" fill="var(--muted)">{days[days.length - 1]!.day}</text>}
      </svg>
      <figcaption className="support">USD only. Gaps are missing or non-comparable days and are never interpolated.</figcaption>
    </figure>
  );
}
