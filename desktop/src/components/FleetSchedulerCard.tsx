import { useCallback, useEffect, useRef, useState } from "react";
import type * as React from "react";
import { listen } from "@tauri-apps/api/event";
import { DEFAULT_ACCOUNT_ID } from "../../../src/contracts/account.js";
import type {
  AccountPulseSnapshot,
  AccountSummary,
  DiagnosticsSnapshot,
  FleetBrowserResourcesSnapshot,
  SchedulerRuntimeSnapshot,
} from "@/api";
import { reasons, requestForAccount } from "@/api";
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
import { time } from "@/presentation";

export interface FleetSchedulerCardProps {
  fleetBrowserResources?: FleetBrowserResourcesSnapshot | null | undefined;
  scheduler?: SchedulerRuntimeSnapshot | null | undefined;
}

export interface AccountPulseDisplay {
  label: string;
  badgeVariant: "success" | "warning" | "error" | "info" | "secondary";
  detail?: string;
}

const WORK_LABELS: Record<NonNullable<AccountPulseSnapshot["activeWork"]>, string> = {
  collect: "巡检中",
  autoReply: "自动回复中",
  verify: "送达核验中",
  keepalive: "通道保活中",
  leaseRenew: "状态续期中",
};

const RESOURCE_STATE_LABELS: Record<FleetBrowserResourcesSnapshot["state"], string> = {
  WAITING: "等待采样",
  AVAILABLE: "采样正常",
  UNAVAILABLE: "采样暂不可用",
  STALE: "采样已过期",
  CLOSED: "监测已结束",
};

const RESOURCE_REASON_LABELS: Record<string, string> = {
  NO_OWNER: "等待后台浏览器运行",
  UNSUPPORTED_PLATFORM: "当前系统暂不支持资源采样",
  PROCESS_UNAVAILABLE: "后台浏览器暂未运行",
  PROCESS_AMBIGUOUS: "进程归属确认中",
  ACCESS_DENIED: "暂无法读取进程内存",
  TIMEOUT: "本次资源采样超时",
  CANCELLED: "本次资源采样已取消",
  INVALID_SAMPLE: "本次采样数据不完整",
  OWNER_CHANGED: "浏览器已重启，等待新样本",
  REPORT_WRITE_FAILED: "资源摘要写入延迟",
  SAMPLE_STALE: "最近有效采样已超过 150 秒",
  CLOSED: "资源监测已停止",
};

export function formatFleetMemory(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "--";
  return bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(2)} GiB`
    : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

export function formatNextPollTime(
  nextPollAt: number | null | undefined,
  nowMs = Date.now(),
): string {
  if (typeof nextPollAt !== "number" || !Number.isFinite(nextPollAt) || nextPollAt <= 0) {
    return "--";
  }
  const date = new Date(nextPollAt);
  if (Number.isNaN(date.getTime())) return "--";
  const now = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hhmmss = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return hhmmss;
  }
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function describeAccountPulse(
  account: Pick<AccountSummary, "status">,
  pulse: AccountPulseSnapshot | undefined,
  emergencyStopped: boolean,
): AccountPulseDisplay {
  if (account.status === "DISCONNECTED") {
    return { label: "已解绑", badgeVariant: "secondary" };
  }
  if (emergencyStopped) {
    return { label: "急停暂停", badgeVariant: "error" };
  }
  if (!pulse) {
    if (account.status === "ERROR") return { label: "异常", badgeVariant: "error" };
    if (account.status === "PAUSED") return { label: "已暂停", badgeVariant: "secondary" };
    return { label: "已启用", badgeVariant: "secondary" };
  }
  if (pulse.activeWork) {
    return { label: WORK_LABELS[pulse.activeWork], badgeVariant: "info" };
  }
  if (pulse.lastError) {
    return {
      label: "异常退避",
      badgeVariant: account.status === "ERROR" ? "error" : "warning",
      detail: reasons[pulse.lastError] ?? "发生临时异常，后台正在退避重试",
    };
  }
  if (pulse.hibernating) {
    return { label: "休眠省电", badgeVariant: "secondary" };
  }
  const tier = pulse.effectiveTier ?? pulse.configuredTier;
  if (tier === "ROTATING") {
    return { label: "轮转待机", badgeVariant: "secondary" };
  }
  if (pulse.transport === "official_api") {
    return { label: "直连待命", badgeVariant: "success" };
  }
  if (tier === "RESIDENT") {
    return { label: "常驻待命", badgeVariant: "success" };
  }
  return account.status === "ACTIVE"
    ? { label: "待命中", badgeVariant: "success" }
    : { label: "已暂停", badgeVariant: "secondary" };
}

const IGNORED_DIAGNOSTIC_EVENTS = new Set(["sidecar_response_too_large", "knowledge_updated"]);
const DIAGNOSTICS_PAGES = new Set<DesktopPageId>(["overview", "runtime", "accounts"]);

/** Fetches and refreshes global fleet diagnostics & scheduler snapshots for shell pages. */
export function useFleetDiagnostics(
  connected: boolean,
  page: DesktopPageId,
  inboxRevision?: number,
  accountsCount?: number,
) {
  const [diagnostics, setDiagnostics] = useState<DiagnosticsSnapshot | null>(null);
  const seqRef = useRef(0);
  const aliveRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const refreshDiagnostics = useCallback(async () => {
    if (!connected) {
      seqRef.current += 1;
      setDiagnostics(null);
      return;
    }
    const seq = ++seqRef.current;
    try {
      const next = await requestForAccount<DiagnosticsSnapshot>(DEFAULT_ACCOUNT_ID, {
        command: "getDiagnostics",
      });
      if (aliveRef.current && seqRef.current === seq && next && typeof next === "object") {
        setDiagnostics(next);
      }
    } catch {
      // Background fleet polling must not disturb active user workflows when transient errors occur.
    }
  }, [connected]);

  useEffect(() => {
    if (!connected) {
      seqRef.current += 1;
      setDiagnostics(null);
      return;
    }
    if (!DIAGNOSTICS_PAGES.has(page)) return;
    void refreshDiagnostics();
    let disposed = false;
    let stopListening: (() => void) | undefined;

    const scheduleSoon = () => {
      if (disposed || timerRef.current !== null) return;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (!disposed) void refreshDiagnostics();
      }, 150);
    };

    void listen<{ event?: unknown }>("inbora_status_updated", event => {
      const name = event.payload?.event;
      if (!disposed && typeof name === "string" && !IGNORED_DIAGNOSTIC_EVENTS.has(name)) {
        scheduleSoon();
      }
    })
      .then(stop => {
        if (disposed) stop();
        else stopListening = stop;
      })
      .catch(() => {});

    const pollTimer = setInterval(() => {
      if (!disposed) void refreshDiagnostics();
    }, 15_000);

    return () => {
      disposed = true;
      clearInterval(pollTimer);
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      stopListening?.();
    };
  }, [connected, page, inboxRevision, accountsCount, refreshDiagnostics]);

  return { diagnostics, refreshDiagnostics };
}

function resolveSlotCounts(
  fleetBrowserResources: FleetBrowserResourcesSnapshot | null | undefined,
  scheduler: SchedulerRuntimeSnapshot | null | undefined,
): { resident: number | null; rotating: number | null; hibernating: number | null } {
  const slots = fleetBrowserResources?.slots;
  if (slots) {
    return {
      resident: slots.activeResidentCount,
      rotating: slots.activeRotatingSlots,
      hibernating: slots.hibernatingCount,
    };
  }
  const accounts = scheduler?.accounts;
  if (!accounts) return { resident: null, rotating: null, hibernating: null };
  let resident = 0;
  let rotating = 0;
  let hibernating = 0;
  for (const acc of accounts) {
    const tier = acc.effectiveTier ?? acc.configuredTier;
    if (acc.hibernating) {
      hibernating += 1;
    } else if (tier === "ROTATING") {
      rotating += 1;
    } else if (tier === "RESIDENT") {
      resident += 1;
    }
  }
  return { resident, rotating, hibernating };
}

function describeQueueStatus(scheduler: SchedulerRuntimeSnapshot | null | undefined): {
  value: string;
  hint: string;
} {
  if (!scheduler) {
    return { value: "--", hint: "等待智能队列同步" };
  }
  if (scheduler.pausedByEmergency) {
    return { value: "已急停冻结", hint: "全局急停生效中，队列已暂停处理" };
  }
  const gate = scheduler.modelGate;
  const queuedTotal =
    (gate.queuedByPriority.HUMAN ?? 0) +
    (gate.queuedByPriority.AUTO ?? 0) +
    (gate.queuedByPriority.UTILITY ?? 0);
  if (gate.coolingConnections > 0) {
    return {
      value: "限流缓冲中",
      hint: `${gate.coolingConnections} 个模型通道冷却中${queuedTotal > 0 ? ` · 排队中 ${queuedTotal} 条` : ""}`,
    };
  }
  if (queuedTotal > 0) {
    return {
      value: `排队中 ${queuedTotal} 条`,
      hint: `生成中 ${gate.inFlightTotal} 条，优先保障人工交互`,
    };
  }
  if (gate.inFlightTotal > 0) {
    return {
      value: `处理中 ${gate.inFlightTotal} 条`,
      hint: "当前无排队积压",
    };
  }
  return { value: "空闲", hint: "模型响应通道畅通" };
}

export function FleetSchedulerCard({
  fleetBrowserResources,
  scheduler,
}: FleetSchedulerCardProps): React.ReactElement {
  const { resident, rotating, hibernating } = resolveSlotCounts(fleetBrowserResources, scheduler);
  const latest = fleetBrowserResources?.latest ?? null;
  const gate = scheduler?.modelGate ?? null;
  const queueSummary = describeQueueStatus(scheduler);

  const badgeProps = scheduler?.pausedByEmergency
    ? { variant: "error" as const, text: "急停冻结中" }
    : fleetBrowserResources?.state === "STALE" || fleetBrowserResources?.state === "UNAVAILABLE"
      ? {
          variant: "warning" as const,
          text: RESOURCE_STATE_LABELS[fleetBrowserResources.state],
        }
      : scheduler || fleetBrowserResources?.state === "AVAILABLE"
        ? { variant: "success" as const, text: "实时监测中" }
        : { variant: "secondary" as const, text: "等待调度数据" };

  const memoryValue = latest ? formatFleetMemory(latest.workingSetBytes) : "--";
  const memoryHint = latest
    ? "多账号独立浏览器的物理内存合计"
    : fleetBrowserResources?.reason
      ? (RESOURCE_REASON_LABELS[fleetBrowserResources.reason] ?? "等待后台浏览器采样")
      : fleetBrowserResources
        ? RESOURCE_STATE_LABELS[fleetBrowserResources.state]
        : "等待资源监测采样";

  return (
    <CardFrame>
      <CardFrameHeader>
        <CardFrameTitle>多账号值守调度与资源总览</CardFrameTitle>
        <CardFrameDescription>
          汇总查看各账号常驻/轮转值守分布、浏览器内存占用与智能回复排队状态
        </CardFrameDescription>
        <CardFrameAction>
          <Badge variant={badgeProps.variant} size="sm">
            {badgeProps.text}
          </Badge>
        </CardFrameAction>
      </CardFrameHeader>

      <Card className="overflow-hidden">
        <div className="grid grid-cols-1 divide-y divide-border/70 sm:grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-y-0">
          <div className="px-5 py-4">
            <div className="text-xs text-muted-foreground">常驻值守</div>
            <div className="mt-1 font-heading text-xl font-semibold text-foreground tabular-nums">
              {resident !== null ? `${resident} 个` : "--"}
            </div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              {resident !== null ? "保持在线实时响应的账号" : "等待调度状态"}
            </div>
          </div>

          <div className="px-5 py-4">
            <div className="text-xs text-muted-foreground">轮转待机 / 休眠省电</div>
            <div className="mt-1 font-heading text-xl font-semibold text-foreground tabular-nums">
              {rotating !== null && hibernating !== null ? `${rotating} / ${hibernating}` : "--"}
            </div>
            <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
              {rotating !== null && hibernating !== null
                ? `轮转待机 ${rotating} 个 · 休眠省电 ${hibernating} 个`
                : "等待槽位状态同步"}
            </div>
          </div>

          <div className="px-5 py-4">
            <div className="text-xs text-muted-foreground">多账号总内存</div>
            <div className="mt-1 font-heading text-xl font-semibold text-foreground tabular-nums">
              {memoryValue}
            </div>
            <div className="mt-0.5 text-xs text-muted-foreground">{memoryHint}</div>
          </div>

          <div className="px-5 py-4">
            <div className="text-xs text-muted-foreground">智能模型队列</div>
            <div className="mt-1 font-heading text-xl font-semibold text-foreground tabular-nums">
              {queueSummary.value}
            </div>
            <div className="mt-0.5 text-xs text-muted-foreground">{queueSummary.hint}</div>
          </div>
        </div>

        <div className="border-t border-border/75 bg-muted/20 px-5 py-3">
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer font-medium text-foreground select-none hover:text-primary">
              查看排障明细
            </summary>
            <div className="mt-3 grid grid-cols-1 gap-2 text-xs text-foreground tabular-nums sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border border-border/65 bg-background px-3 py-2">
                <div className="text-[11px] text-muted-foreground">进程树数量</div>
                <div className="mt-0.5 font-medium">
                  {latest ? `${latest.treeCount} 棵` : "暂无采样"}
                </div>
              </div>
              <div className="rounded-lg border border-border/65 bg-background px-3 py-2">
                <div className="text-[11px] text-muted-foreground">浏览器进程数</div>
                <div className="mt-0.5 font-medium">
                  {latest ? `${latest.processCount} 个` : "暂无采样"}
                </div>
              </div>
              <div className="rounded-lg border border-border/65 bg-background px-3 py-2">
                <div className="text-[11px] text-muted-foreground">采样周期</div>
                <div className="mt-0.5 font-medium">
                  {fleetBrowserResources
                    ? `${Math.max(1, Math.round(fleetBrowserResources.intervalMs / 1000))} 秒`
                    : "暂无配置"}
                </div>
              </div>
              <div className="rounded-lg border border-border/65 bg-background px-3 py-2">
                <div className="text-[11px] text-muted-foreground">单连接并发上限</div>
                <div className="mt-0.5 font-medium">
                  {gate ? `${gate.perConnectionCap} 路` : "暂无数据"}
                </div>
              </div>
            </div>

            {(latest || gate || scheduler || fleetBrowserResources?.sampledAt != null) && (
              <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
                {latest && (
                  <>
                    <span>私有提交内存：{formatFleetMemory(latest.privateBytes)}</span>
                    <span>累计 CPU 耗时：{latest.cpuSeconds.toFixed(1)} 秒</span>
                    <span>单次采样耗时：{Math.round(latest.elapsedMs)} ms</span>
                  </>
                )}
                {gate && (
                  <span>
                    排队明细：人工优先 {gate.queuedByPriority.HUMAN} · 自动回复{" "}
                    {gate.queuedByPriority.AUTO} · 后台辅助 {gate.queuedByPriority.UTILITY} ·
                    冷却连接 {gate.coolingConnections}
                  </span>
                )}
                {scheduler && <span>活跃调度任务：{scheduler.activeCount} 个</span>}
                {fleetBrowserResources?.sampledAt != null && (
                  <span>最近采样：{time(fleetBrowserResources.sampledAt)}</span>
                )}
              </div>
            )}
          </details>
        </div>
      </Card>
    </CardFrame>
  );
}
