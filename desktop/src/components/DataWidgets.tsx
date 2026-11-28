import * as React from "react";
import { PLATFORM_META, normalizePlatformId } from "@/components/PlatformBadge";
import { cn } from "@/lib/utils";

export function MiniSparkline({
  values,
  color = "var(--chart-1)",
  width = 84,
  height = 28,
}: {
  values: number[];
  color?: string;
  width?: number;
  height?: number;
}): React.ReactElement {
  const uid = React.useId().replace(/[^a-zA-Z0-9_-]/gu, "");
  const safeValues =
    values.length >= 2
      ? values.map((v) => (Number.isFinite(v) ? Math.max(0, v) : 0))
      : values.length === 1
        ? [Math.max(0, values[0]!), Math.max(0, values[0]!)]
        : [0, 0];
  const max = Math.max(...safeValues, 1);
  const min = Math.min(...safeValues, 0);
  const span = Math.max(max - min, 1);
  const step = width / Math.max(safeValues.length - 1, 1);
  const pts = safeValues.map((v, i) => ({
    x: i * step,
    y: height - 3 - ((v - min) / span) * (height - 6),
  }));
  const d = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  const area = `${d} L${width} ${height} L0 ${height} Z`;
  const lastPt = pts[pts.length - 1]!;

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
      className="shrink-0 overflow-visible"
    >
      <defs>
        <linearGradient id={uid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.22" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${uid})`} />
      <path
        d={d}
        fill="none"
        stroke={color}
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx={lastPt.x} cy={lastPt.y} r="2.2" fill={color} />
    </svg>
  );
}

export function UptimePulseBar({
  slots,
  title = "通道近 16 小时状态脉冲（历史按小时心跳待采集时显示待命灰槽）",
}: {
  slots: Array<"ok" | "warn" | "idle">;
  title?: string;
}): React.ReactElement {
  return (
    <div className="flex items-center gap-[2.5px]" title={title}>
      {slots.map((s, i) => (
        <span
          key={i}
          className={cn(
            "h-3.5 w-[4px] rounded-[2px]",
            s === "ok" ? "bg-primary/75" : s === "warn" ? "bg-warning" : "bg-border",
          )}
        />
      ))}
    </div>
  );
}

export function QuotaProgress({
  used,
  limit,
  tone = "primary",
}: {
  used: number;
  limit: number | null;
  tone?: "primary" | "amber";
}): React.ReactElement {
  if (limit === null || limit <= 0) {
    return (
      <div className="flex items-center gap-2">
        <div className="h-1.5 w-20 overflow-hidden rounded-full bg-muted">
          <div className={cn("h-full w-1/3 rounded-full opacity-45", tone === "amber" ? "bg-chart-2" : "bg-primary")} />
        </div>
        <span className="text-[11px] text-muted-foreground tabular-nums">无上限</span>
      </div>
    );
  }
  const pct = Math.min(100, Math.round((Math.max(0, used) / limit) * 100));
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 w-20 overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full", tone === "amber" ? "bg-chart-2" : "bg-primary")}
          style={{ width: `${pct}%` }}
        />
      </div>
      <span className="text-[11px] text-muted-foreground tabular-nums">{pct}%</span>
    </div>
  );
}

export function ChannelSplitBar({
  items,
}: {
  items: Array<{ platform: string; count: number; color: string }>;
}): React.ReactElement {
  const total = items.reduce((sum, item) => sum + item.count, 0);
  if (total <= 0) {
    return (
      <div className="space-y-2">
        <div className="h-2 w-full rounded-full bg-muted" />
        <p className="text-[11px] text-muted-foreground">当前统计周期暂无跨平台送达分布</p>
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <div className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-muted">
        {items.map((it) => {
          const meta = PLATFORM_META[normalizePlatformId(it.platform)];
          return (
            <div
              key={it.platform}
              style={{ width: `${(it.count / total) * 100}%`, backgroundColor: it.color }}
              className="h-full first:rounded-l-full last:rounded-r-full"
              title={`${meta.name}: ${it.count}`}
            />
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11.5px]">
        {items.map((it) => {
          const meta = PLATFORM_META[normalizePlatformId(it.platform)];
          return (
            <span key={it.platform} className="inline-flex items-center gap-1.5 text-muted-foreground tabular-nums">
              <span className="size-2 rounded-full" style={{ backgroundColor: it.color }} />
              <span className="font-medium text-foreground">{meta.name}</span>
              <span>{((it.count / total) * 100).toFixed(1)}%</span>
            </span>
          );
        })}
      </div>
    </div>
  );
}

const PRESET_GLYPH: Record<string, { label: string; bg: string; fg: string }> = {
  deepseek: {
    label: "DS",
    bg: "bg-[#1d4f8a]/12 dark:bg-[#4b8fd9]/20",
    fg: "text-[#1d4f8a] dark:text-[#8ec2f5]",
  },
  qwen: {
    label: "QW",
    bg: "bg-[#0f5c52]/12 dark:bg-[#30a08e]/20",
    fg: "text-[#0f5c52] dark:text-[#7ed9c8]",
  },
  openai: {
    label: "OA",
    bg: "bg-[#1f2423]/10 dark:bg-white/12",
    fg: "text-foreground",
  },
  anthropic: {
    label: "CL",
    bg: "bg-[#b86b14]/14 dark:bg-[#e09632]/20",
    fg: "text-[#92530a] dark:text-[#f5bc69]",
  },
  gemini: {
    label: "GM",
    bg: "bg-[#2c6db2]/14 dark:bg-[#4b8fd9]/22",
    fg: "text-[#1f4f85] dark:text-[#85baf0]",
  },
  doubao: {
    label: "DB",
    bg: "bg-[#16805b]/14 dark:bg-[#1ea674]/22",
    fg: "text-[#0e6043] dark:text-[#5cd4a6]",
  },
  siliconflow: {
    label: "SF",
    bg: "bg-[#7c4b1e]/12 dark:bg-[#e29d47]/20",
    fg: "text-[#7c4b1e] dark:text-[#e8bf8c]",
  },
  openrouter: {
    label: "OR",
    bg: "bg-[#4c4d3a]/14 dark:bg-[#cbcbb6]/16",
    fg: "text-[#4c4d3a] dark:text-[#cbcbb6]",
  },
};

export function ProviderGlyph({ presetId }: { presetId: string }): React.ReactElement {
  const m = PRESET_GLYPH[presetId] ?? { label: "AI", bg: "bg-muted", fg: "text-foreground" };
  return (
    <span
      className={cn(
        "inline-flex size-9 shrink-0 items-center justify-center rounded-xl font-mono text-xs font-bold ring-1 ring-black/6 dark:ring-white/10",
        m.bg,
        m.fg,
      )}
    >
      {m.label}
    </span>
  );
}

export function StyleRadarBars({
  metrics,
}: {
  metrics: Array<{ label: string; value: number; note: string }>;
}): React.ReactElement {
  return (
    <div className="space-y-3">
      {metrics.map((m) => (
        <div key={m.label} className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-foreground">{m.label}</span>
            <span className="text-muted-foreground tabular-nums">
              {m.note} · <strong className="text-foreground">{m.value}%</strong>
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-primary/80" style={{ width: `${m.value}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}
