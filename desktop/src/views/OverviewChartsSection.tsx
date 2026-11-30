import * as React from "react";
import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  MessageSquareIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "lucide-react";
import type { AnalyticsRange, AnalyticsSummary } from "../../../src/contracts/analytics.js";
import type { Inbox, Status } from "@/api";
import { ChannelSplitBar } from "@/components/DataWidgets";
import { ContactAvatar, normalizePlatformId } from "@/components/PlatformBadge";
import {
  DonutGauge,
  HourlyHistogram,
  IntentBreakdownBars,
  InteractiveTrendChart,
} from "@/components/RichVisuals";
import { resolveCustomerAvatarKey } from "@/components/CachedAvatar";
import type { DesktopPageId } from "@/components/AppSidebar";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardFrame,
  CardFrameAction,
  CardFrameDescription,
  CardFrameHeader,
  CardFrameTitle,
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { compactTime, replyStatusLabel, time } from "@/presentation";
import type { AuditRow } from "@/useWorkbenchRefresh";

const HOURLY_SKELETON = ["09", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19"].map(
  (hour) => ({ hour, auto: 0, human: 0 }),
);

const PLATFORM_COLORS = [
  "var(--chart-1)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-2)",
  "var(--chart-5)",
];

const AUDIT_LABELS: Record<string, string> = {
  EMERGENCY_STOPPED: "触发全局急停",
  EMERGENCY_RESUMED: "恢复后台运行",
  PERSISTENT_GRANT_ENABLED: "启用持续授权",
  PERSISTENT_GRANT_REVOKED: "撤销持续授权",
  SECURITY_CHANNEL_HELD: "通道触发安全待核验",
  SECURITY_CHANNEL_RESOLVED: "通道解除安全待核验",
  CONFIRMED: "回复确认送达",
  UNCERTAIN: "发送结果待核验",
  CLICK_INTENT_RECORDED: "记录外发意图",
};

export interface OverviewChartsSectionProps {
  status: Status;
  inbox: Inbox;
  analytics: AnalyticsSummary | null;
  analyticsStatus?: "loading" | "ready" | "error";
  range: AnalyticsRange;
  audit: AuditRow[];
  accountRef: string;
  onRangeChange: (next: AnalyticsRange) => void;
  onNavigate: (page: DesktopPageId) => void;
  onSelectEvent: (eventId: string) => void;
}

export function OverviewChartsSection({
  status,
  inbox,
  analytics,
  analyticsStatus = "ready",
  range,
  audit,
  accountRef,
  onRangeChange,
  onNavigate,
  onSelectEvent,
}: OverviewChartsSectionProps): React.ReactElement {
  const [rightTab, setRightTab] = React.useState<"todo" | "feed">("todo");

  const trendData = (analytics?.dailySeries ?? []).map((point) => ({
    date: point.date,
    label: point.label,
    auto: point.autoConfirmed + point.faqDirectConfirmed,
    human: point.humanConfirmed,
  }));

  const platformTotals = new Map<string, number>();
  for (const row of analytics?.accountBreakdown ?? []) {
    const pid = normalizePlatformId(row.platform);
    platformTotals.set(pid, (platformTotals.get(pid) ?? 0) + row.totalConfirmed);
  }
  const channelMix = Array.from(platformTotals.entries())
    .filter(([, count]) => count > 0)
    .map(([platform, count], index) => ({
      platform,
      count,
      color: PLATFORM_COLORS[index % PLATFORM_COLORS.length]!,
    }));

  const totals = analytics?.totals;
  const confirmedTotal = totals?.confirmedTotal ?? 0;
  const autoCount = (totals?.autoConfirmed ?? 0) + (totals?.faqDirectConfirmed ?? 0);
  const humanCount = totals?.humanConfirmed ?? 0;
  const unknownCount = totals?.unknownConfirmed ?? 0;
  const autoPct = confirmedTotal > 0 ? ((autoCount / confirmedTotal) * 100).toFixed(1) : "0.0";

  const donutSegments = [
    { label: "AI 自动确认", value: totals?.autoConfirmed ?? 0, color: "var(--chart-1)" },
    { label: "FAQ 直出", value: totals?.faqDirectConfirmed ?? 0, color: "var(--chart-3)" },
    { label: "人工确认回复", value: humanCount, color: "var(--chart-2)" },
    ...(unknownCount > 0
      ? [{ label: "历史未知来源", value: unknownCount, color: "var(--chart-4)" }]
      : []),
  ];

  const handoffBuckets = [...(analytics?.handoffSummary.byCategory ?? [])]
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  const unresolvedTotal = (status.automation?.unresolvedSends ?? []).reduce(
    (sum, item) => sum + item.count,
    0,
  );

  const priorityItems = [
    ...inbox.items.filter(
      (item) => item.replyStatus === "WAITING" || item.replyStatus === "MANUAL_ONLY",
    ),
    ...inbox.items.filter(
      (item) => item.replyStatus !== "WAITING" && item.replyStatus !== "MANUAL_ONLY",
    ),
  ].slice(0, 5);

  const recentAudit = audit.slice(0, 5);

  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1.32fr_0.96fr_1.02fr]">
      {/* Col 1: Trend Line + Hourly Skeleton + Channel Mix */}
      <CardFrame>
        <CardFrameHeader>
          <CardFrameTitle>回复趋势与高峰时段</CardFrameTitle>
          <CardFrameDescription>
            已确认送达趋势、分时段分布与平台占比
          </CardFrameDescription>
          <CardFrameAction>
            <div className="flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
              {(["7d", "14d", "30d"] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => onRangeChange(r)}
                  className={`cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-medium ${
                    range === r
                      ? "bg-card text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {r === "7d" ? "7天" : r === "14d" ? "14天" : "30天"}
                </button>
              ))}
            </div>
          </CardFrameAction>
        </CardFrameHeader>
        <Card className="space-y-3.5 px-4 py-4">
          {analyticsStatus === "loading" && !analytics ? (
            <div className="flex h-[166px] items-center justify-center rounded-xl border border-dashed border-border/80 bg-muted/20 px-4 text-center text-xs text-muted-foreground">
              正在读取该账号与周期的回复统计…
            </div>
          ) : analyticsStatus === "error" ? (
            <div className="flex h-[166px] items-center justify-center rounded-xl border border-warning/35 bg-warning/8 px-4 text-center text-xs text-warning-foreground">
              当前统计数据读取失败，请点击右上角「同步收件箱」或稍后重试。
            </div>
          ) : (
            <InteractiveTrendChart
              data={trendData}
              emptyText={confirmedTotal === 0 ? "当前周期暂无已确认回复趋势数据。" : undefined}
            />
          )}
          <Separator />
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground">今日分时段咨询分布（09:00 - 19:00）</span>
              <Badge variant="outline" size="sm">
                待接入
              </Badge>
            </div>
            <HourlyHistogram data={HOURLY_SKELETON} placeholder />
            <p className="text-[11px] text-muted-foreground">
              分时段聚合统计待后端接入，当前显示 0 基线分布骨架。
            </p>
          </div>
          <Separator />
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-foreground">各平台消息占比</span>
              <button
                type="button"
                onClick={() => onNavigate("analytics")}
                className="inline-flex cursor-pointer items-center gap-0.5 text-[11px] font-medium text-primary hover:underline"
              >
                详细报表
                <ArrowUpRightIcon className="size-3" />
              </button>
            </div>
            <ChannelSplitBar items={channelMix} />
          </div>
        </Card>
      </CardFrame>

      {/* Col 2: Automation Donut Ring + Handoff / Intent Breakdown */}
      <CardFrame>
        <CardFrameHeader>
          <CardFrameTitle>处理构成与热门意图</CardFrameTitle>
          <CardFrameDescription>
            当期已确认自动解决占比与转人工归因分布
          </CardFrameDescription>
        </CardFrameHeader>
        <Card className="flex flex-col justify-between space-y-4 px-4 py-4">
          <div className="flex items-center gap-4">
            <DonutGauge
              segments={donutSegments}
              centerValue={`${autoPct}%`}
              centerLabel="AI 自动解决"
              size={106}
              stroke={11}
            />
            <div className="min-w-0 flex-1 space-y-2 text-xs">
              {donutSegments.map((s) => (
                <div key={s.label} className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                    <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: s.color }} />
                    <span className="truncate">{s.label}</span>
                  </span>
                  <strong className="font-medium text-foreground tabular-nums">{s.value} 条</strong>
                </div>
              ))}
            </div>
          </div>

          <Separator />

          <div className="space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-foreground">
                {handoffBuckets.length > 0 ? "转人工归因 Top 5" : "热门客户咨询意图 Top 5"}
              </span>
              <Badge variant="outline" size="sm">
                {handoffBuckets.length > 0 ? "真实归因" : "待接入"}
              </Badge>
            </div>
            {handoffBuckets.length > 0 ? (
              <IntentBreakdownBars
                items={handoffBuckets.map((bucket, idx) => ({
                  label: bucket.label || bucket.key,
                  count: bucket.count,
                  pct: bucket.percentage,
                  tone: PLATFORM_COLORS[idx % PLATFORM_COLORS.length],
                }))}
              />
            ) : (
              <div className="rounded-xl border border-dashed border-border/80 bg-muted/25 px-3.5 py-5 text-center text-[11.5px] text-muted-foreground">
                咨询意图自动聚类统计待后端接入，触发转人工后将自动展示归因分布。
              </div>
            )}
          </div>

          <div className="flex items-center justify-between rounded-xl border border-border/75 bg-muted/35 px-3 py-2 text-[11.5px]">
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <ShieldCheckIcon className="size-3.5 text-primary" />
              防重复发送保护已开启
            </span>
            <span className="font-mono text-primary tabular-nums">
              {unresolvedTotal > 0 ? `${unresolvedTotal} 待核对` : "0 重复"}
            </span>
          </div>
        </Card>
      </CardFrame>

      {/* Col 3: Priority Queue / Live Audit Feed */}
      <CardFrame>
        <CardFrameHeader>
          <CardFrameTitle>值守队列与实时动态</CardFrameTitle>
          <CardFrameDescription>待处理消息直达与最近脱敏操作流水</CardFrameDescription>
          <CardFrameAction>
            <div className="flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
              <button
                type="button"
                onClick={() => setRightTab("todo")}
                className={`cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-medium ${
                  rightTab === "todo" ? "bg-card text-foreground shadow-xs" : "text-muted-foreground"
                }`}
              >
                待确认 ({priorityItems.length})
              </button>
              <button
                type="button"
                onClick={() => setRightTab("feed")}
                className={`cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-medium ${
                  rightTab === "feed" ? "bg-card text-foreground shadow-xs" : "text-muted-foreground"
                }`}
              >
                实时动态
              </button>
            </div>
          </CardFrameAction>
        </CardFrameHeader>

        <Card className="flex flex-col justify-between divide-y divide-border/70">
          <div className="divide-y divide-border/70">
            {rightTab === "todo" ? (
              priorityItems.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
                  <MessageSquareIcon className="size-6 text-muted-foreground/60" />
                  <p className="text-sm font-medium text-foreground">当前没有待处理消息</p>
                  <p className="max-w-xs text-xs text-muted-foreground">
                    点击「同步收件箱」读取最新私信与评论，新消息会第一时间出现在此队列。
                  </p>
                </div>
              ) : (
                priorityItems.map((item) => {
                  const author = item.author || "当前联系人";
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onSelectEvent(item.resumeEventId ?? item.id)}
                      className="flex w-full cursor-pointer items-center justify-between gap-2.5 px-4 py-3 text-left transition-colors hover:bg-muted/45 first:rounded-t-xl"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <ContactAvatar
                          name={author}
                          platform={item.source || "douyin"}
                          avatarKey={resolveCustomerAvatarKey(item)}
                          accountRef={accountRef}
                          size="sm"
                          unreadDot={item.unread}
                        />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-[13px] font-medium text-foreground">
                              {author}
                            </span>
                            <Badge variant="outline" size="sm">
                              {item.channel === "DIRECT_MESSAGE" ? "私信" : "评论"}
                            </Badge>
                            <Badge
                              variant={
                                item.replyStatus === "MANUAL_ONLY"
                                  ? "warning"
                                  : item.replyStatus === "REPLIED"
                                    ? "success"
                                    : "secondary"
                              }
                              size="sm"
                            >
                              {replyStatusLabel(item.replyStatus)}
                            </Badge>
                          </div>
                          <p className="mt-0.5 truncate text-[11.5px] text-muted-foreground">
                            {item.previewDirection === "OUTGOING" ? "我：" : ""}
                            {item.displayText || item.preview || "（无文字摘要）"}
                          </p>
                        </div>
                      </div>
                      <span
                        className="shrink-0 text-[11px] text-muted-foreground tabular-nums"
                        title={item.time ? time(item.time) : undefined}
                      >
                        {item.time ? compactTime(item.time) : ""}
                      </span>
                    </button>
                  );
                })
              )
            ) : recentAudit.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
                <SparklesIcon className="size-6 text-muted-foreground/60" />
                <p className="text-sm font-medium text-foreground">当前暂无实时动态</p>
                <p className="max-w-xs text-xs text-muted-foreground">
                  回复送达、规则变更或安全核验流水会实时记入脱敏审计账本。
                </p>
              </div>
            ) : (
              recentAudit.map((row, idx) => (
                <div
                  key={`${row.time}-${row.entity_id}-${idx}`}
                  className="flex items-start justify-between gap-2.5 px-4 py-3 first:rounded-t-xl"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <Badge variant="secondary" size="sm">
                        {AUDIT_LABELS[row.event_type] ?? row.event_type}
                      </Badge>
                      <span className="truncate font-mono text-[11px] text-muted-foreground">
                        {row.entity_id}
                      </span>
                    </div>
                    <p className="line-clamp-1 text-[11.5px] text-muted-foreground">
                      {row.detail_redacted || "本地状态更新"}
                    </p>
                  </div>
                  <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                    {compactTime(row.time)}
                  </span>
                </div>
              ))
            )}
          </div>

          <div className="flex items-center justify-between rounded-b-xl bg-muted/25 px-4 py-2.5 text-[11.5px] text-muted-foreground">
            <span>共 {inbox.total} 条会话与评论记录</span>
            <button
              type="button"
              onClick={() => onNavigate("inbox")}
              className="inline-flex cursor-pointer items-center gap-1 font-medium text-primary hover:underline"
            >
              进入会话中心
              <ArrowRightIcon className="size-3" />
            </button>
          </div>
        </Card>
      </CardFrame>
    </div>
  );
}
