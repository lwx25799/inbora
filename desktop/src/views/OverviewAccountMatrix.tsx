import * as React from "react";
import { ActivityIcon, ArrowRightIcon, LayersIcon, PlusIcon, SearchIcon } from "lucide-react";
import { DEFAULT_ACCOUNT_ID } from "../../../src/contracts/account.js";
import type { AnalyticsSummary } from "../../../src/contracts/analytics.js";
import {
  requestForAccount,
  type AccountSummary,
  type SchedulerRuntimeSnapshot,
  type Status,
} from "@/api";
import type { DesktopPageId } from "@/components/AppSidebar";
import { QuotaProgress } from "@/components/DataWidgets";
import { describeAccountPulse } from "@/components/FleetSchedulerCard";
import { AccountAvatar, PLATFORM_META, normalizePlatformId } from "@/components/PlatformBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardFrame,
  CardFrameAction,
  CardFrameDescription,
  CardFrameHeader,
  CardFrameTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { compactTime, time } from "@/presentation";

export interface OverviewAccountMatrixProps {
  status: Status;
  accounts: AccountSummary[];
  analytics: AnalyticsSummary | null;
  activeAccountRef?: string;
  scheduler?: SchedulerRuntimeSnapshot | null | undefined;
  busy: string;
  pendingAutoReply: boolean | null;
  onToggleAuto: (enabled: boolean) => void | Promise<void>;
  onToggleAccountAuto?: ((accountRef: string, enabled: boolean) => void | Promise<void>) | undefined;
  onNavigate: (page: DesktopPageId) => void;
  onOpenAddAccount?: (() => void) | undefined;
  onOpenAccountDetail?: ((account: AccountSummary) => void) | undefined;
}

export function OverviewAccountMatrix({
  status,
  accounts,
  analytics,
  activeAccountRef,
  scheduler,
  busy,
  pendingAutoReply,
  onToggleAuto,
  onToggleAccountAuto,
  onNavigate,
  onOpenAddAccount,
  onOpenAccountDetail,
}: OverviewAccountMatrixProps): React.ReactElement {
  const [accFilter, setAccFilter] = React.useState("");
  const [pendingByAccount, setPendingByAccount] = React.useState<Record<string, boolean>>({});

  const resolvedActiveRef = activeAccountRef?.trim() || DEFAULT_ACCOUNT_ID;
  const isViewingPrimary = resolvedActiveRef === DEFAULT_ACCOUNT_ID;
  const sendBudget = isViewingPrimary ? status.budgets.find((b) => b.kind === "SEND") : undefined;
  const hasPolicy = isViewingPrimary && Boolean(status.automation?.replyPolicy);
  const emergencyStopped = Boolean(
    status.automation?.emergencyStopped || status.paused || scheduler?.pausedByEmergency,
  );
  const primaryAutoOn = isViewingPrimary && status.configuredMode === "LIMITED_AUTO" && hasPolicy;
  const effectivePrimaryAuto = isViewingPrimary ? (pendingAutoReply ?? primaryAutoOn) : false;

  const breakdownMap = new Map(
    (analytics?.accountBreakdown ?? []).map((row) => [row.accountId, row]),
  );
  const pulseMap = new Map(
    (scheduler?.accounts ?? []).map((item) => [item.accountId, item]),
  );

  const fallbackPrimary: AccountSummary = {
    id: DEFAULT_ACCOUNT_ID,
    accountRef: DEFAULT_ACCOUNT_ID,
    platform: "douyin",
    connector: "douyin",
    ownId: isViewingPrimary ? (status.account?.identity ?? null) : null,
    displayLabel: isViewingPrimary && status.account?.identity ? "本地主账号" : "当前工作台",
    status: isViewingPrimary && status.browser.state.startsWith("OPEN") ? "ACTIVE" : "PAUSED",
    autoReplyEnabled: effectivePrimaryAuto,
    profileRef: "profile",
    capabilities: {
      channels: ["DIRECT_MESSAGE", "COMMENT_NOTIFICATION"],
      loginRecovery: true,
      manualSecurityRecovery: true,
      preview: true,
      readback: true,
    },
    createdAt: status.lastSync[0]?.at ?? new Date(0).toISOString(),
    updatedAt: status.lastSync[0]?.at ?? new Date(0).toISOString(),
  };

  const rows = accounts.length > 0 ? accounts : [fallbackPrimary];
  const needle = accFilter.trim().toLowerCase();
  const filteredRows = rows.filter((acc) => {
    if (!needle) return true;
    const pf = PLATFORM_META[normalizePlatformId(acc.platform)];
    return (
      acc.displayLabel.toLowerCase().includes(needle) ||
      pf.name.toLowerCase().includes(needle) ||
      (acc.ownId ?? "").toLowerCase().includes(needle)
    );
  });

  const latestSyncAt = status.lastSync[0]?.at ?? null;

  return (
    <CardFrame>
      <CardFrameHeader>
        <CardFrameTitle>各渠道账号值守概览（{filteredRows.length}）</CardFrameTitle>
        <CardFrameDescription>
          查看各平台在线状态、周期送达量与自动回复开关
        </CardFrameDescription>
        <CardFrameAction>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-[176px]">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 z-10 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                size="sm"
                value={accFilter}
                onChange={(e) => setAccFilter(e.target.value)}
                placeholder="筛选账号或平台…"
                className="[&_input]:pl-7"
              />
            </div>
            <Button variant="outline" size="xs" onClick={() => onNavigate("accounts")}>
              全部管理
              <ArrowRightIcon />
            </Button>
            {onOpenAddAccount && (
              <Button size="xs" onClick={onOpenAddAccount}>
                <PlusIcon />
                接入账号
              </Button>
            )}
          </div>
        </CardFrameAction>
      </CardFrameHeader>
      <Card className="overflow-hidden">
        <div className="hidden grid-cols-[minmax(240px,1.3fr)_116px_150px_170px_144px] items-center gap-3 border-b border-border/80 bg-muted/35 px-5 py-2 text-[11px] font-medium text-muted-foreground lg:grid">
          <span>账号与渠道</span>
          <span>值守模式</span>
          <span>通道状态</span>
          <span>周期送达 / 额度</span>
          <span className="text-right">自动回复 / 操作</span>
        </div>
        <div className="divide-y divide-border/70">
          {filteredRows.length === 0 ? (
            <div className="px-5 py-8 text-center text-xs text-muted-foreground">
              未找到匹配「{accFilter}」的账号
            </div>
          ) : (
            filteredRows.map((acc) => {
              const pid = normalizePlatformId(acc.platform);
              const pf = PLATFORM_META[pid];
              const isPrimary =
                acc.id === DEFAULT_ACCOUNT_ID || acc.accountRef === DEFAULT_ACCOUNT_ID;
              const isLivePrimary = isPrimary && isViewingPrimary;
              const stat = breakdownMap.get(acc.accountRef) ?? breakdownMap.get(acc.id);
              const confirmedTotal = stat?.totalConfirmed ?? 0;
              const autoSent = stat ? stat.autoConfirmed + stat.faqDirectConfirmed : 0;
              const budgetUsed = sendBudget?.used ?? 0;
              const budgetLimit = sendBudget?.maximum ?? null;
              const avatarKey =
                isPrimary && status.account?.identity ? status.account.identity : acc.ownId || acc.accountRef;

              const regActive = acc.status === "ACTIVE";
              const runtimeOnline = isLivePrimary && status.browser.state.startsWith("OPEN");
              const statusBadgeVariant = isLivePrimary
                ? runtimeOnline
                  ? "success"
                  : acc.status === "ERROR"
                    ? "error"
                    : "secondary"
                : regActive
                  ? "secondary"
                  : acc.status === "ERROR"
                    ? "error"
                    : "secondary";
              const statusLabel = isLivePrimary
                ? runtimeOnline
                  ? "在线"
                  : acc.status === "ERROR"
                    ? "异常"
                    : "待连接"
                : regActive
                  ? "已启用"
                  : acc.status === "ERROR"
                    ? "异常"
                    : "已暂停";

              const pulse = pulseMap.get(acc.accountRef) ?? pulseMap.get(acc.id);
              const resolvedTier = pulse?.effectiveTier ?? pulse?.configuredTier;
              const tierLabel =
                pf.runtimeKind === "OFFICIAL_API"
                  ? "官方直连"
                  : pf.runtimeKind === "FOREGROUND_UIA"
                    ? "桌面协作"
                    : resolvedTier === "ROTATING"
                      ? "轮转节能"
                      : resolvedTier === "RESIDENT"
                        ? "常驻值守"
                        : "持续在线";

              const isViewingThisAccount = acc.accountRef === resolvedActiveRef;
              const viewingThisAutoOn =
                isViewingThisAccount &&
                status.configuredMode === "LIMITED_AUTO" &&
                Boolean(status.automation?.replyPolicy);
              const pendingRow = pendingByAccount[acc.accountRef];
              const isRowPending =
                pendingRow !== undefined ||
                ((isLivePrimary || isViewingThisAccount) && pendingAutoReply !== null);
              const liveSecondaryAuto =
                pulse?.autoReplyActive !== undefined
                  ? pulse.autoReplyActive
                  : isViewingThisAccount
                    ? viewingThisAutoOn
                    : acc.autoReplyEnabled;
              const switchChecked =
                pendingRow ??
                (isLivePrimary
                  ? effectivePrimaryAuto
                  : isViewingThisAccount
                    ? (pendingAutoReply ?? liveSecondaryAuto)
                    : liveSecondaryAuto);
              const secondaryCanTurnOn = Boolean(pulse?.autoReplyReady);
              const rowEligible = isLivePrimary
                ? !emergencyStopped && (hasPolicy || effectivePrimaryAuto)
                : acc.status === "ACTIVE" &&
                  !emergencyStopped &&
                  (secondaryCanTurnOn || switchChecked);
              const switchDisabled = isRowPending || Boolean(busy) || !rowEligible;
              const switchTitle = emergencyStopped
                ? "全局急停生效中，已禁止自动回复切换"
                : acc.status === "DISCONNECTED"
                  ? "该账号已解绑，无法切换自动回复"
                  : acc.status !== "ACTIVE"
                    ? "该账号未启用，请先恢复连接"
                    : isLivePrimary
                      ? rowEligible
                        ? "切换主账号自动回复开关"
                        : "请先在「自动化规则」完成自动回复授权"
                      : rowEligible
                        ? "切换该账号独立自动回复开关"
                        : "请先完成通道校准与自动回复授权";

              const pulseDisplay = scheduler
                ? describeAccountPulse(acc, pulse, emergencyStopped)
                : null;
              const pulseText = pulseDisplay ? pulseDisplay.label : "状态同步中";
              const pulseTitle = [
                pulseDisplay?.detail,
                pulse?.nextPollAt ? `下次巡检：${time(pulse.nextPollAt)}` : "",
              ]
                .filter(Boolean)
                .join(" · ") || undefined;

              return (
                <div
                  key={acc.accountRef}
                  className="grid grid-cols-1 items-center gap-3 px-5 py-3 transition-colors hover:bg-muted/35 lg:grid-cols-[minmax(240px,1.3fr)_116px_150px_170px_144px]"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <AccountAvatar
                      label={acc.displayLabel}
                      platform={acc.platform}
                      avatarKey={avatarKey}
                      accountRef={acc.accountRef}
                      size="sm"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13.5px] font-medium text-foreground">
                          {acc.displayLabel}
                        </span>
                        <Badge variant={statusBadgeVariant} size="sm">
                          {statusLabel}
                        </Badge>
                      </div>
                      <p className="truncate text-[11.5px] text-muted-foreground">
                        {pf.name}
                        {acc.ownId ? ` · ${acc.ownId}` : ""}
                        {isLivePrimary && latestSyncAt ? ` · 同步 ${compactTime(latestSyncAt)}` : ""}
                      </p>
                    </div>
                  </div>

                  <div>
                    <Badge variant="outline" size="sm" className="gap-1">
                      <LayersIcon className="size-3 text-primary" />
                      {tierLabel}
                    </Badge>
                  </div>

                  <div
                    className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground"
                    title={pulseTitle}
                  >
                    <ActivityIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span>{statusLabel}</span>
                    <span>· {pulseText}</span>
                  </div>

                  {isLivePrimary ? (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
                        <span>
                          额度 {budgetUsed} / {sendBudget ? (budgetLimit === null ? "无上限" : budgetLimit) : "未设定"}
                        </span>
                        <span>自动 {autoSent}</span>
                      </div>
                      <QuotaProgress used={budgetUsed} limit={budgetLimit} />
                    </div>
                  ) : (
                    <div className="space-y-0.5 text-[11px] text-muted-foreground tabular-nums">
                      <div>周期送达 {confirmedTotal} 条（自动 {autoSent}）</div>
                      <div className="text-[10.5px] text-muted-foreground/85">独立额度待接入</div>
                    </div>
                  )}

                  <div className="flex items-center justify-end gap-2">
                    <Switch
                      checked={switchChecked}
                      disabled={switchDisabled}
                      onCheckedChange={(checked) => {
                        if (!rowEligible || isRowPending) return;
                        if (isLivePrimary && !onToggleAccountAuto) {
                          void onToggleAuto(checked);
                          return;
                        }
                        const handler = onToggleAccountAuto
                          ? () => onToggleAccountAuto(acc.accountRef, checked)
                          : () =>
                              requestForAccount(acc.accountRef, {
                                command: "setAutomaticReply",
                                enabled: checked,
                              });
                        setPendingByAccount((prev) => ({ ...prev, [acc.accountRef]: checked }));
                        void Promise.resolve(handler()).finally(() => {
                          setPendingByAccount((prev) => {
                            if (!(acc.accountRef in prev)) return prev;
                            const next = { ...prev };
                            delete next[acc.accountRef];
                            return next;
                          });
                        });
                      }}
                      title={switchTitle}
                      aria-label={`${acc.displayLabel} 自动回复开关`}
                    />
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() =>
                        onOpenAccountDetail ? onOpenAccountDetail(acc) : onNavigate("accounts")
                      }
                    >
                      详情
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </Card>
    </CardFrame>
  );
}
