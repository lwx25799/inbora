import { useEffect, useRef, useState } from "react";
import type * as React from "react";
import {
  ActivityIcon,
  BookOpenIcon,
  ClockIcon,
  InboxIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
} from "lucide-react";
import { DEFAULT_ACCOUNT_ID } from "../../../src/contracts/account.js";
import type { AnalyticsRange, AnalyticsSummary } from "../../../src/contracts/analytics.js";
import {
  modelPresetNames,
  requestForAccount,
  type AccountSummary,
  type Inbox,
  type SchedulerRuntimeSnapshot,
  type Status,
} from "@/api";
import type { DesktopPageId } from "@/components/AppSidebar";
import { MiniSparkline, QuotaProgress } from "@/components/DataWidgets";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatSyncLabel, modes } from "@/presentation";
import type { AuditRow } from "@/useWorkbenchRefresh";
import { OverviewAccountMatrix } from "@/views/OverviewAccountMatrix";
import { OverviewChartsSection } from "@/views/OverviewChartsSection";

export type { DesktopPageId };

export interface OverviewViewProps {
  status: Status;
  inbox: Inbox;
  busy: string;
  pendingAutoReply: boolean | null;
  activeAccountRef?: string | null | undefined;
  accounts?: AccountSummary[];
  audit?: AuditRow[];
  scheduler?: SchedulerRuntimeSnapshot | null | undefined;
  onNavigate: (page: DesktopPageId) => void;
  onSync: () => void | Promise<void>;
  onSelectEvent: (eventId: string) => void;
  onToggleAuto: (enabled: boolean) => void | Promise<void>;
  onToggleAccountAuto?: ((accountRef: string, enabled: boolean) => void | Promise<void>) | undefined;
  onOpenAddAccount?: (() => void) | undefined;
  onOpenAccountDetail?: ((account: AccountSummary) => void) | undefined;
}

const RANGE_LABELS: Record<AnalyticsRange, string> = {
  "7d": "近 7 天",
  "14d": "近 14 天",
  "30d": "近 30 天",
};

function isValidAnalyticsSummary(value: unknown): value is AnalyticsSummary {
  return Boolean(
    value &&
      typeof value === "object" &&
      "totals" in value &&
      "dailySeries" in value &&
      "accountBreakdown" in value,
  );
}

export function OverviewView({
  status,
  inbox,
  busy,
  pendingAutoReply,
  activeAccountRef,
  accounts = [],
  audit = [],
  scheduler,
  onNavigate,
  onSync,
  onSelectEvent,
  onToggleAuto,
  onToggleAccountAuto,
  onOpenAddAccount,
  onOpenAccountDetail,
}: OverviewViewProps): React.ReactElement {
  const resolvedAccountRef = activeAccountRef?.trim() || DEFAULT_ACCOUNT_ID;
  const [range, setRange] = useState<AnalyticsRange>("7d");
  const [analyticsState, setAnalyticsState] = useState<{
    accountRef: string;
    range: AnalyticsRange;
    status: "loading" | "ready" | "error";
    data: AnalyticsSummary | null;
  }>({
    accountRef: resolvedAccountRef,
    range: "7d",
    status: "loading",
    data: null,
  });
  const loadSeq = useRef(0);

  useEffect(() => {
    let active = true;
    const seq = ++loadSeq.current;
    setAnalyticsState((prev) => ({
      accountRef: resolvedAccountRef,
      range,
      status:
        prev.accountRef === resolvedAccountRef && prev.range === range && prev.data
          ? "ready"
          : "loading",
      data: prev.accountRef === resolvedAccountRef && prev.range === range ? prev.data : null,
    }));
    void requestForAccount<AnalyticsSummary>(resolvedAccountRef, {
      command: "getAnalytics",
      range,
    })
      .then((result) => {
        if (!active || loadSeq.current !== seq) return;
        if (isValidAnalyticsSummary(result)) {
          setAnalyticsState({
            accountRef: resolvedAccountRef,
            range,
            status: "ready",
            data: result,
          });
        } else {
          setAnalyticsState({
            accountRef: resolvedAccountRef,
            range,
            status: "error",
            data: null,
          });
        }
      })
      .catch(() => {
        if (active && loadSeq.current === seq) {
          setAnalyticsState({
            accountRef: resolvedAccountRef,
            range,
            status: "error",
            data: null,
          });
        }
      });
    return () => {
      active = false;
    };
  }, [resolvedAccountRef, range, status.automation?.inboxRevision]);

  const sameAnalyticsSlice =
    analyticsState.accountRef === resolvedAccountRef && analyticsState.range === range;
  const analytics = sameAnalyticsSlice ? analyticsState.data : null;
  const analyticsStatus: "loading" | "ready" | "error" = sameAnalyticsSlice
    ? analyticsState.status
    : "loading";

  const emergencyStopped = Boolean(status.automation?.emergencyStopped || status.paused);
  const hasPolicy = Boolean(status.automation?.replyPolicy);
  const autoOn = status.configuredMode === "LIMITED_AUTO" && hasPolicy;
  const effectiveAuto = pendingAutoReply ?? autoOn;

  const waitingCount = inbox.items.filter((item) => item.replyStatus === "WAITING").length;
  const manualCount = inbox.items.filter((item) => item.replyStatus === "MANUAL_ONLY").length;
  const unreadTotal = inbox.unreadTotal ?? inbox.items.filter((item) => item.unread).length;

  const modelBudget = status.budgets.find((b) => b.kind === "MODEL");
  const sendBudget = status.budgets.find((b) => b.kind === "SEND");

  const selection = status.modelProviders?.selection;
  const activeConn =
    selection && selection.connectionId !== null
      ? status.modelProviders?.connections.find((c) => c.id === selection.connectionId)
      : undefined;
  const activeModelId =
    selection && selection.connectionId !== null
      ? selection.modelId
      : status.settings.model || "尚未应用模型";
  const activeModelTitle =
    selection && selection.connectionId !== null && selection.modelDisplayName
      ? selection.modelDisplayName
      : activeModelId;
  const activePresetLabel = activeConn?.applied?.presetId
    ? modelPresetNames[activeConn.applied.presetId]
    : activeConn?.presetId
      ? modelPresetNames[activeConn.presetId]
      : null;

  const browserConnected = status.browser.state.startsWith("OPEN");
  const holdsCount = status.securityHolds?.length ?? 0;

  const totals = analytics?.totals;
  const confirmedTotal = totals?.confirmedTotal ?? 0;
  const autoConfirmed = (totals?.autoConfirmed ?? 0) + (totals?.faqDirectConfirmed ?? 0);
  const humanConfirmed = totals?.humanConfirmed ?? 0;
  const autoShare = confirmedTotal > 0 ? ((autoConfirmed / confirmedTotal) * 100).toFixed(1) : "0.0";
  const avgSecText =
    totals?.avgResponseMs != null ? `${(totals.avgResponseMs / 1000).toFixed(1)}s` : "--";
  const replySpark = (analytics?.dailySeries ?? []).map(
    (d) => d.autoConfirmed + d.faqDirectConfirmed + d.humanConfirmed + d.unknownConfirmed,
  );
  const scheduleHours = status.automation?.replyPolicy
    ? `${String(status.automation.replyPolicy.scope.startHour).padStart(2, "0")}:00 - ${String(status.automation.replyPolicy.scope.endHour).padStart(2, "0")}:00`
    : "未设定值守时段";

  return (
    <div className="mx-auto max-w-[1260px] space-y-4 px-6 py-5">
      {/* Studio Duty Header Band + Quick Action Shortcuts */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-border/80 bg-gradient-to-r from-primary/[0.06] via-card to-card px-5 py-3.5 shadow-xs/5">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="font-heading text-[18px] font-semibold text-foreground">
              客服值守台
            </h1>
            <Badge
              variant={emergencyStopped ? "error" : effectiveAuto ? "success" : "secondary"}
            >
              <span
                className={`size-1.5 rounded-full ${
                  emergencyStopped
                    ? "bg-destructive"
                    : effectiveAuto
                      ? "bg-success"
                      : "bg-muted-foreground"
                }`}
              />
              {emergencyStopped
                ? "全局急停中"
                : pendingAutoReply !== null
                  ? pendingAutoReply
                    ? "正在开启自动回复…"
                    : "正在关闭自动回复…"
                  : effectiveAuto
                    ? "规则自动回复值守中"
                    : modes[status.configuredMode]}
            </Badge>
            <Badge variant={browserConnected ? "outline" : "warning"} size="sm" className="bg-card/90 text-[11px]">
              <ClockIcon />
              值守 {scheduleHours} · {browserConnected ? "通道在线" : "等待连接"}
            </Badge>
            {holdsCount > 0 && (
              <Badge variant="warning" size="sm">
                <ShieldAlertIcon />
                {holdsCount} 个通道待核验
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground tabular-nums">
            {status.account?.identity ? "已绑定本地账号" : "尚未核验账号"} · 累计发送{" "}
            <strong className="text-foreground">{sendBudget?.used ?? 0}</strong> /{" "}
            {sendBudget?.maximum === null ? "无上限" : (sendBudget?.maximum ?? "未设")} · 生效模型{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
              {activeModelTitle}
            </code>
            {activePresetLabel ? `（${activePresetLabel}）` : ""}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="xs" onClick={() => onNavigate("knowledge")}>
            <BookOpenIcon />
            知识库核对
          </Button>
          <Button variant="outline" size="xs" onClick={() => onNavigate("runtime")}>
            <ActivityIcon />
            审计日志
          </Button>
          {hasPolicy ? (
            <Button
              variant="outline"
              size="xs"
              disabled={pendingAutoReply !== null || Boolean(busy) || emergencyStopped}
              onClick={() => void onToggleAuto(!effectiveAuto)}
            >
              <SparklesIcon />
              {effectiveAuto ? "暂停自动回复" : "开启自动回复"}
            </Button>
          ) : (
            <Button variant="outline" size="xs" onClick={() => onNavigate("automation")}>
              <SlidersHorizontalIcon />
              配置规则
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={Boolean(busy) || status.sync.running}
            onClick={() => void onSync()}
          >
            <RefreshCwIcon className={status.sync.running ? "animate-spin" : ""} />
            {formatSyncLabel(status.sync)}
          </Button>
          <Button size="sm" onClick={() => onNavigate("inbox")}>
            <InboxIcon />
            处理待办（{unreadTotal}）
          </Button>
        </div>
      </div>

      {/* Row 1: 4 Telemetry KPI Cards with Mini Sparklines */}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
        <button
          type="button"
          onClick={() => onNavigate("analytics")}
          className="cursor-pointer rounded-2xl border border-border/80 bg-card p-4 text-left shadow-xs/5 transition-colors hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{RANGE_LABELS[range]}已确认送达</span>
            <Badge variant={confirmedTotal > 0 ? "success" : "secondary"} size="sm">
              {RANGE_LABELS[range]}
            </Badge>
          </div>
          <div className="mt-2 flex items-end justify-between gap-2">
            <div className="min-w-0">
              <div className="font-heading text-[26px] font-semibold leading-none tracking-[-0.02em] text-foreground tabular-nums">
                {confirmedTotal.toLocaleString("zh-CN")}
              </div>
              <div className="mt-1.5 truncate text-[11.5px] text-muted-foreground tabular-nums">
                自动 {autoConfirmed} ({autoShare}%) · 人工 {humanConfirmed}
              </div>
            </div>
            <MiniSparkline values={replySpark} color="var(--chart-1)" width={70} />
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate("inbox")}
          className="cursor-pointer rounded-2xl border border-border/80 bg-card p-4 text-left shadow-xs/5 transition-colors hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>待处理会话</span>
            <Badge variant={manualCount > 0 ? "warning" : "secondary"} size="sm">
              {manualCount} 条需人工
            </Badge>
          </div>
          <div className="mt-2 flex items-end justify-between gap-2">
            <div className="min-w-0">
              <div className="font-heading text-[26px] font-semibold leading-none tracking-[-0.02em] text-foreground tabular-nums">
                {unreadTotal}
              </div>
              <div className="mt-1.5 truncate text-[11.5px] text-muted-foreground tabular-nums">
                待回复 {waitingCount} · 共 {inbox.total} 条记录
              </div>
            </div>
            <MiniSparkline
              values={[waitingCount, manualCount, unreadTotal]}
              color="var(--chart-2)"
              width={70}
            />
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate("models")}
          className="cursor-pointer rounded-2xl border border-border/80 bg-card p-4 text-left shadow-xs/5 transition-colors hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>平均首次响应</span>
            <Badge variant={status.modelAuthorized ? "success" : "secondary"} size="sm">
              {status.modelAuthorized ? "AI 已授权" : "仅人工"}
            </Badge>
          </div>
          <div className="mt-2 flex items-end justify-between gap-2">
            <div className="min-w-0">
              <div className="font-heading text-[26px] font-semibold leading-none tracking-[-0.02em] text-foreground tabular-nums">
                {avgSecText}
              </div>
              <div className="mt-1.5 truncate text-[11.5px] text-muted-foreground tabular-nums">
                模型请求 {modelBudget ? modelBudget.used : status.usage.requests} 次
              </div>
            </div>
            <MiniSparkline
              values={
                totals?.avgResponseMs != null
                  ? [totals.avgResponseMs / 1000, totals.avgResponseMs / 1000]
                  : [0, 0]
              }
              color="var(--chart-3)"
              width={70}
            />
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate("automation")}
          className="cursor-pointer rounded-2xl border border-border/80 bg-card p-4 text-left shadow-xs/5 transition-colors hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>累计发送额度</span>
            <Badge variant="outline" size="sm">
              {sendBudget ? (sendBudget.maximum === null ? "无上限" : "已设上限") : "未设定"}
            </Badge>
          </div>
          <div className="mt-2 flex items-end justify-between gap-2">
            <div className="w-full space-y-1.5">
              <div className="flex items-baseline gap-2">
                <span className="font-heading text-[26px] font-semibold leading-none tracking-[-0.02em] text-foreground tabular-nums">
                  {sendBudget ? sendBudget.used : 0}
                </span>
                <span className="text-[11.5px] text-muted-foreground tabular-nums">
                  / {sendBudget ? (sendBudget.maximum === null ? "无上限" : sendBudget.maximum) : "未设定"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <QuotaProgress used={sendBudget?.used ?? 0} limit={sendBudget?.maximum ?? null} />
                <span className="truncate text-[11px] text-muted-foreground">
                  {hasPolicy ? "策略生效" : "待配置规则"}
                </span>
              </div>
            </div>
          </div>
        </button>
      </div>

      {/* Row 2: 3-Column Multi-Chart Analytics & Operations Console */}
      <OverviewChartsSection
        status={status}
        inbox={inbox}
        analytics={analytics}
        analyticsStatus={analyticsStatus}
        range={range}
        audit={audit}
        accountRef={resolvedAccountRef}
        onRangeChange={setRange}
        onNavigate={onNavigate}
        onSelectEvent={onSelectEvent}
      />

      {/* Row 3: Multi-Account Operations Matrix */}
      <OverviewAccountMatrix
        status={status}
        accounts={accounts}
        analytics={analytics}
        activeAccountRef={resolvedAccountRef}
        scheduler={scheduler}
        busy={busy}
        pendingAutoReply={pendingAutoReply}
        onToggleAuto={onToggleAuto}
        onToggleAccountAuto={onToggleAccountAuto}
        onNavigate={onNavigate}
        onOpenAddAccount={onOpenAddAccount}
        onOpenAccountDetail={onOpenAccountDetail}
      />
    </div>
  );
}
