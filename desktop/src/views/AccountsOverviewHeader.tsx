import { PlusIcon, SearchIcon, ShieldCheckIcon } from "lucide-react";
import type { AccountSummary } from "../api";
import { DonutGauge } from "../components/RichVisuals";
import { AccountAvatar, PLATFORM_META, PlatformMedallion, normalizePlatformId } from "../components/PlatformBadge";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { cn } from "../lib/utils";

export interface AccountsOverviewHeaderProps {
  accounts: AccountSummary[];
  activeAccountRef?: string;
  emergencyStopped?: boolean;
  platformFilter: string;
  onPlatformFilterChange: (platform: string) => void;
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  onOpenAddAccount?: (() => void) | undefined;
  onSelectAccount?: ((account: AccountSummary) => void) | undefined;
  onOpenDetail?: ((account: AccountSummary) => void) | undefined;
}

const FILTER_OPTIONS = [
  { id: "ALL", label: "全部平台" },
  { id: "douyin", label: "抖音" },
  { id: "wecom-aibot", label: "企业微信" },
  { id: "wechat-kf", label: "微信客服" },
  { id: "xiaohongshu", label: "小红书" },
  { id: "bilibili", label: "B 站" },
];

export function AccountsOverviewHeader({
  accounts,
  activeAccountRef,
  emergencyStopped = false,
  platformFilter,
  onPlatformFilterChange,
  searchQuery,
  onSearchQueryChange,
  onOpenAddAccount,
  onSelectAccount,
  onOpenDetail,
}: AccountsOverviewHeaderProps) {
  const total = accounts.length;
  const activeCount = accounts.filter(a => a.status === "ACTIVE").length;
  const autoCount = accounts.filter(a => a.autoReplyEnabled).length;
  const offlineCount = Math.max(0, total - activeCount);
  const platformCount = new Set(accounts.map(a => normalizePlatformId(a.platform))).size;

  const q = searchQuery.trim().toLowerCase();
  const filtered = accounts.filter(a => {
    const pid = normalizePlatformId(a.platform);
    if (platformFilter !== "ALL" && pid !== platformFilter) return false;
    if (!q) return true;
    return [a.displayLabel, a.accountRef, a.ownId ?? "", PLATFORM_META[pid].name]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
        <Card className="p-4">
          <div className="text-xs font-medium text-muted-foreground">已接入账号</div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-heading text-2xl font-bold text-foreground tabular-nums">
              {total}
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              覆盖 {platformCount} 个平台
            </span>
          </div>
          <p className="mt-2 text-[11.5px] text-muted-foreground">
            每账号独立配置隔离档案与收发队列
          </p>
        </Card>

        <Card className="flex items-center justify-between gap-3 p-4">
          <div className="min-w-0">
            <div className="text-xs font-medium text-muted-foreground">账号启停分布</div>
            <div className="mt-1.5 text-sm font-semibold text-foreground tabular-nums">
              {activeCount} 已启用 / {offlineCount} 停用
            </div>
            <p className="mt-1 text-[11px] text-muted-foreground">
              按账号注册启停态统计
            </p>
          </div>
          <DonutGauge
            size={64}
            stroke={7}
            centerValue={total > 0 ? `${activeCount}` : "0"}
            centerLabel="已启用"
            segments={
              total > 0
                ? [
                    { label: "已启用", value: activeCount, color: "var(--chart-1)" },
                    { label: "停用", value: offlineCount, color: "var(--border)" },
                  ]
                : [{ label: "空", value: 1, color: "var(--border)" }]
            }
          />
        </Card>

        <Card className="flex items-center justify-between gap-3 p-4">
          <div className="min-w-0">
            <div className="text-xs font-medium text-muted-foreground">自动回复授权</div>
            <div className="mt-1.5 text-sm font-semibold text-foreground tabular-nums">
              {autoCount} / {total} 个号
            </div>
            <p className="mt-1 text-[11px] text-muted-foreground">
              未授权号仅保留人工处理
            </p>
          </div>
          <DonutGauge
            size={64}
            stroke={7}
            centerValue={total > 0 ? `${Math.round((autoCount / total) * 100)}%` : "0%"}
            centerLabel="自动"
            segments={
              total > 0
                ? [
                    { label: "已授权", value: autoCount, color: "var(--chart-2)" },
                    {
                      label: "人工值守",
                      value: Math.max(0, total - autoCount),
                      color: "var(--border)",
                    },
                  ]
                : [{ label: "空", value: 1, color: "var(--border)" }]
            }
          />
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
            <span>风控与安全闸门</span>
            <ShieldCheckIcon className="size-4 text-primary" />
          </div>
          <div className="mt-2 flex items-center gap-2">
            <Badge variant={emergencyStopped ? "error" : "success"}>
              {emergencyStopped ? "全局急停中" : "正常运行态"}
            </Badge>
          </div>
          <p className="mt-2 text-[11.5px] text-muted-foreground">
            个人微信前台通道列为待接入隔离项
          </p>
        </Card>
      </div>

      <Card className="p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-1 rounded-lg bg-muted/85 p-0.5">
            {FILTER_OPTIONS.map(opt => {
              const active = platformFilter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onPlatformFilterChange(opt.id)}
                  className={cn(
                    "inline-flex h-7 cursor-pointer items-center rounded-md px-2.5 text-xs font-medium transition-colors",
                    active
                      ? "bg-card text-foreground shadow-xs/5"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                value={searchQuery}
                onChange={e => onSearchQueryChange(e.target.value)}
                placeholder="筛选账号名称或 ID…"
                aria-label="筛选账号"
                className="h-8 w-48 rounded-lg border border-input bg-background pl-8 pr-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
              />
            </div>
            {onOpenAddAccount && (
              <Button size="sm" onClick={onOpenAddAccount}>
                <PlusIcon className="size-3.5" />
                接入账号
              </Button>
            )}
          </div>
        </div>

        {filtered.length > 0 ? (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {filtered.map(acc => {
              const selected = acc.accountRef === activeAccountRef;
              return (
                <div
                  key={acc.accountRef}
                  className={cn(
                    "flex items-center justify-between gap-2.5 rounded-xl border p-2.5 transition-colors",
                    selected
                      ? "border-primary/50 bg-primary/5 ring-1 ring-primary/15"
                      : "border-border/75 bg-background/70 hover:bg-muted/35",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => onSelectAccount?.(acc)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
                  >
                    <AccountAvatar
                      label={acc.displayLabel}
                      platform={acc.platform}
                      accountRef={acc.accountRef}
                      size="sm"
                      statusDot={acc.status === "ACTIVE" ? "online" : "idle"}
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-foreground">
                          {acc.displayLabel}
                        </span>
                        <PlatformMedallion platform={acc.platform} size="xs" />
                      </div>
                      <div className="truncate font-mono text-[10.5px] text-muted-foreground">
                        {acc.ownId ?? acc.accountRef}
                      </div>
                    </div>
                  </button>
                  {onOpenDetail && (
                    <button
                      type="button"
                      onClick={() => onOpenDetail(acc)}
                      className="inline-flex h-6.5 shrink-0 cursor-pointer items-center rounded-md border border-input bg-card px-2 text-[11px] font-medium text-foreground hover:bg-accent"
                    >
                      详情
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="rounded-lg border border-dashed border-border/75 px-3 py-4 text-center text-xs text-muted-foreground">
            {total === 0 ? "尚未接入平台账号，可点击右上角「接入账号」开始配置。" : "当前筛选条件下无匹配账号。"}
          </div>
        )}
      </Card>
    </div>
  );
}
