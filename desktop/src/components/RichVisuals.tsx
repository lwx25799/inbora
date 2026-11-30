import * as React from "react";
import { cn } from "../lib/utils";

export function DonutGauge({
  segments,
  centerValue,
  centerLabel,
  size = 112,
  stroke = 11,
}: {
  segments: Array<{ label: string; value: number; color: string }>;
  centerValue: string;
  centerLabel: string;
  size?: number;
  stroke?: number;
}): React.ReactElement {
  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  const rawTotal = segments.reduce((s, x) => s + Math.max(0, x.value), 0);
  let offset = 0;

  return (
    <div
      className="relative inline-flex shrink-0 items-center justify-center"
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-hidden="true">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="var(--muted)"
          strokeWidth={stroke}
        />
        {rawTotal > 0 &&
          segments.map((seg) => {
            const val = Math.max(0, seg.value);
            if (val <= 0) return null;
            const frac = val / rawTotal;
            const dash = Math.max(frac * circ - 2, 1);
            const curOffset = offset;
            offset += frac * circ;
            return (
              <circle
                key={seg.label}
                cx={size / 2}
                cy={size / 2}
                r={r}
                fill="none"
                stroke={seg.color}
                strokeWidth={stroke}
                strokeDasharray={`${dash} ${circ}`}
                strokeDashoffset={-curOffset}
                strokeLinecap="round"
              />
            );
          })}
      </svg>
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
        <span className="text-[16px] font-semibold leading-none text-foreground tabular-nums">
          {centerValue}
        </span>
        <span className="mt-1 text-[10px] text-muted-foreground">{centerLabel}</span>
      </div>
    </div>
  );
}

export function HourlyHistogram({
  data,
  placeholder = false,
}: {
  data: Array<{ hour: string; auto: number; human: number }>;
  placeholder?: boolean;
}): React.ReactElement {
  const max = Math.max(...data.map((d) => d.auto + d.human), 1);
  return (
    <div className="space-y-1.5">
      <div className="flex h-[74px] items-end gap-1.5 pt-2">
        {data.map((d) => {
          const total = Math.max(0, d.auto + d.human);
          const hPct = total > 0 ? Math.max(12, Math.round((total / max) * 100)) : 8;
          const autoPct = total > 0 ? Math.round((d.auto / total) * 100) : 0;
          return (
            <div
              key={d.hour}
              className="group flex h-full flex-1 flex-col items-center justify-end gap-1"
              title={
                placeholder && total === 0
                  ? `${d.hour}:00 分时段汇总待后端接入`
                  : `${d.hour}:00 共 ${total} 条（自动 ${d.auto} / 人工 ${d.human}）`
              }
            >
              <div
                className={cn(
                  "flex w-full flex-col justify-end overflow-hidden rounded-t-[4px] transition-opacity group-hover:opacity-85",
                  total > 0 ? "bg-chart-2/80" : "bg-muted",
                )}
                style={{ height: `${hPct}%` }}
              >
                {autoPct > 0 && (
                  <div className="w-full bg-primary/85" style={{ height: `${autoPct}%` }} />
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div className="flex items-center justify-between text-[10px] text-muted-foreground tabular-nums">
        {data.map((d, i) => (
          <span
            key={d.hour}
            className={i % 2 === 0 ? "flex-1 text-center" : "flex-1 text-center opacity-0 sm:opacity-100"}
          >
            {d.hour}
          </span>
        ))}
      </div>
    </div>
  );
}

export function IntentBreakdownBars({
  items,
}: {
  items: Array<{ label: string; count: number; pct: number; tone?: string }>;
}): React.ReactElement {
  return (
    <div className="space-y-2.5">
      {items.map((it) => (
        <div key={it.label} className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="truncate font-medium text-foreground">{it.label}</span>
            <span className="shrink-0 text-[11.5px] text-muted-foreground tabular-nums">
              {it.count} 条 · <strong className="text-foreground">{it.pct.toFixed(0)}%</strong>
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full"
              style={{
                width: `${Math.min(100, Math.max(0, it.pct))}%`,
                backgroundColor: it.tone ?? "var(--chart-1)",
              }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

export function PersonaRadarSvg({
  axes,
  currentLabel = "当前人格",
  baselineLabel = "基础基线",
}: {
  axes: Array<{ label: string; value: number; baseline: number }>;
  currentLabel?: string;
  baselineLabel?: string;
}): React.ReactElement {
  const size = 216;
  const cx = size / 2;
  const cy = size / 2;
  const maxR = 72;
  const n = Math.max(axes.length, 3);

  const pointAt = (i: number, pct: number) => {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / n;
    const clamped = Math.max(0, Math.min(100, pct));
    const r = (clamped / 100) * maxR;
    return [cx + r * Math.cos(angle), cy + r * Math.sin(angle)] as const;
  };

  const poly = (vals: number[]) =>
    vals
      .map((v, i) => {
        const [x, y] = pointAt(i, v);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");

  return (
    <div className="flex flex-col items-center">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="overflow-visible">
        {[25, 50, 75, 100].map((lvl) => (
          <polygon
            key={lvl}
            points={poly(axes.map(() => lvl))}
            fill="none"
            stroke="var(--border)"
            strokeWidth="1"
            strokeDasharray={lvl < 100 ? "2 2" : undefined}
          />
        ))}
        {axes.map((a, i) => {
          const [x, y] = pointAt(i, 100);
          const [lx, ly] = pointAt(i, 124);
          return (
            <g key={a.label}>
              <line x1={cx} y1={cy} x2={x} y2={y} stroke="var(--border)" strokeWidth="1" />
              <text
                x={lx}
                y={ly}
                textAnchor="middle"
                dominantBaseline="middle"
                fill="var(--muted-foreground)"
                fontSize="10.5"
                fontWeight="500"
              >
                {a.label}
              </text>
            </g>
          );
        })}
        <polygon
          points={poly(axes.map((a) => a.baseline))}
          fill="var(--muted-foreground)"
          fillOpacity="0.12"
          stroke="var(--muted-foreground)"
          strokeWidth="1.2"
          strokeDasharray="3 2"
        />
        <polygon
          points={poly(axes.map((a) => a.value))}
          fill="var(--primary)"
          fillOpacity="0.18"
          stroke="var(--primary)"
          strokeWidth="2"
        />
        {axes.map((a, i) => {
          const [x, y] = pointAt(i, a.value);
          return <circle key={a.label} cx={x} cy={y} r="3.2" fill="var(--primary)" />;
        })}
      </svg>
      <div className="mt-1 flex items-center gap-4 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-primary" />
          {currentLabel}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-[2px] w-3 border-t border-dashed border-muted-foreground" />
          {baselineLabel}
        </span>
      </div>
    </div>
  );
}

export function ModelLatencyChart({
  items,
}: {
  items: Array<{ id: string; name: string; ms: number; active: boolean; tested: boolean }>;
}): React.ReactElement {
  const maxMs = Math.max(...items.map((i) => i.ms), 900);
  if (items.length === 0) {
    return (
      <p className="py-6 text-center text-xs text-muted-foreground">
        暂无模型连接，添加连接并完成一次测速后在此对比耗时。
      </p>
    );
  }
  return (
    <div className="space-y-3">
      {items.map((it) => {
        const w = it.tested && it.ms > 0 ? Math.max(10, Math.round((it.ms / maxMs) * 100)) : 0;
        return (
          <div key={it.id} className="grid grid-cols-[128px_1fr_64px] items-center gap-3 text-xs">
            <span className="truncate font-medium text-foreground">{it.name}</span>
            <div className="h-2.5 overflow-hidden rounded-full bg-muted">
              {w > 0 ? (
                <div
                  className={cn(
                    "h-full rounded-full",
                    it.active ? "bg-primary" : it.ms > 750 ? "bg-chart-2" : "bg-chart-3",
                  )}
                  style={{ width: `${w}%` }}
                />
              ) : (
                <div className="h-full w-full bg-muted opacity-40" />
              )}
            </div>
            <span className="text-right font-mono text-[11.5px] text-muted-foreground tabular-nums">
              {it.tested && it.ms > 0 ? `${it.ms} ms` : "未测速"}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export interface TrendPoint {
  date?: string;
  label: string;
  auto: number;
  human: number;
}

export function InteractiveTrendChart({
  data,
  emptyText,
}: {
  data: TrendPoint[];
  emptyText?: string;
}): React.ReactElement {
  const uid = React.useId().replace(/[^a-zA-Z0-9_-]/gu, "");
  const [hovered, setHovered] = React.useState<number>(Math.max(0, data.length - 1));
  React.useEffect(() => {
    setHovered(Math.max(0, data.length - 1));
  }, [data.length]);

  if (data.length === 0) {
    return (
      <div className="flex h-[166px] items-center justify-center rounded-xl border border-dashed border-border/80 bg-muted/20 px-4 text-center text-xs text-muted-foreground">
        {emptyText ?? "当前统计周期暂无已确认回复趋势数据。"}
      </div>
    );
  }

  const safeData = data;

  const W = 500;
  const H = 166;
  const padL = 34;
  const padR = 12;
  const padT = 14;
  const padB = 26;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const rawMax = Math.max(...safeData.map((d) => Math.max(d.auto, d.human)), 0);
  const maxVal = rawMax > 0 ? rawMax * 1.18 : 10;

  const xAt = (i: number) =>
    safeData.length === 1 ? padL + innerW / 2 : padL + (i / (safeData.length - 1)) * innerW;
  const yAt = (v: number) => padT + innerH - (Math.max(0, v) / maxVal) * innerH;

  const autoPath = safeData
    .map((d, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)} ${yAt(d.auto).toFixed(1)}`)
    .join(" ");
  const humanPath = safeData
    .map((d, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)} ${yAt(d.human).toFixed(1)}`)
    .join(" ");
  const areaPath =
    safeData.length > 1
      ? `${autoPath} L${xAt(safeData.length - 1).toFixed(1)} ${(padT + innerH).toFixed(1)} L${xAt(0).toFixed(1)} ${(padT + innerH).toFixed(1)} Z`
      : "";

  const clampedIdx = Math.max(0, Math.min(hovered, safeData.length - 1));
  const active = safeData[clampedIdx]!;
  const labelStride = safeData.length > 16 ? 5 : safeData.length > 9 ? 2 : 1;

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-4">
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <span className="size-2 rounded-full bg-chart-1" />
            自动回复确认
          </span>
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <span className="size-2 rounded-full bg-chart-2" />
            人工接管回复
          </span>
        </div>
        <div className="flex items-center gap-2.5 rounded-lg bg-muted/65 px-2.5 py-1 text-[11px] tabular-nums">
          <span className="font-medium text-foreground">{active.label}</span>
          <span className="text-chart-1">自动 {active.auto}</span>
          <span className="text-chart-2">人工 {active.human}</span>
        </div>
      </div>

      <svg viewBox={`0 0 ${W} ${H}`} className="h-[166px] w-full overflow-visible" role="img" aria-label="自动与人工回复趋势图">
        <defs>
          <linearGradient id={uid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--chart-1)" stopOpacity="0.22" />
            <stop offset="100%" stopColor="var(--chart-1)" stopOpacity="0.01" />
          </linearGradient>
        </defs>
        {[0, 0.5, 1].map((t) => {
          const y = padT + innerH * (1 - t);
          return (
            <g key={t}>
              <line
                x1={padL}
                x2={W - padR}
                y1={y}
                y2={y}
                stroke="var(--border)"
                strokeDasharray={t === 0 ? undefined : "3 3"}
              />
              <text x={padL - 8} y={y + 3.5} textAnchor="end" fill="var(--muted-foreground)" fontSize="10">
                {Math.round(maxVal * t)}
              </text>
            </g>
          );
        })}

        <line
          x1={xAt(clampedIdx)}
          x2={xAt(clampedIdx)}
          y1={padT}
          y2={padT + innerH}
          stroke="var(--border)"
          strokeDasharray="2 2"
        />

        {areaPath && <path d={areaPath} fill={`url(#${uid})`} />}
        {safeData.length > 1 && (
          <>
            <path d={autoPath} fill="none" stroke="var(--chart-1)" strokeWidth="2.1" strokeLinejoin="round" />
            <path d={humanPath} fill="none" stroke="var(--chart-2)" strokeWidth="1.8" strokeLinejoin="round" />
          </>
        )}

        {safeData.map((d, i) => {
          const cx = xAt(i);
          const isHot = i === clampedIdx;
          const showLabel = i % labelStride === 0 || i === safeData.length - 1;
          return (
            <g key={d.date ?? `${d.label}-${i}`} className="cursor-pointer" onMouseEnter={() => setHovered(i)}>
              <rect x={cx - 18} y={padT} width={36} height={innerH + 22} fill="transparent" />
              <circle
                cx={cx}
                cy={yAt(d.auto)}
                r={isHot ? 4.4 : 2.6}
                fill="var(--card)"
                stroke="var(--chart-1)"
                strokeWidth="2"
              />
              <circle
                cx={cx}
                cy={yAt(d.human)}
                r={isHot ? 3.8 : 2.2}
                fill="var(--card)"
                stroke="var(--chart-2)"
                strokeWidth="1.8"
              />
              {showLabel && (
                <text
                  x={cx}
                  y={H - 5}
                  textAnchor="middle"
                  fill={isHot ? "var(--foreground)" : "var(--muted-foreground)"}
                  fontWeight={isHot ? "600" : "400"}
                  fontSize="10"
                >
                  {d.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
