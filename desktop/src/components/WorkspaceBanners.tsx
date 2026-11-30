import type * as React from "react";
import { XIcon } from "lucide-react";
import { EmergencyStopNotice } from "@/EmergencyStopNotice";
import { reasons, type Status } from "@/api";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

const syncNames = { works: "评论", dm: "私信" };
const syncStates = {
  PENDING: "等待同步",
  RUNNING: "同步中",
  SUCCEEDED: "本轮同步完成",
  DEFERRED: "后台继续收取",
  FAILED: "同步失败",
  SKIPPED: "未继续同步",
  CANCELLED: "同步已停止",
};

export function buildSyncSignature(status: Status): string {
  if (!status.sync.runId) return "";
  return `${status.sync.runId}:${status.sync.results
    .map((result) => `${result.source}:${result.state}:${result.error ?? ""}`)
    .join("|")}`;
}

export interface WorkspaceBannersProps {
  status: Status;
  busy: string;
  error: string;
  notice: string;
  safetyNotice: string;
  dismissedSyncKey: string;
  act: (label: string, fn: () => Promise<void>) => Promise<void>;
  updateStatus: (status: Status) => void;
  onDismissSync: (signature: string) => void;
  onClearSafetyNotice: () => void;
  onClearError: () => void;
  onClearNotice: () => void;
  onRecoveryActiveChange: (active: boolean) => void;
}

export function WorkspaceBanners({
  status,
  busy,
  error,
  notice,
  safetyNotice,
  dismissedSyncKey,
  act,
  updateStatus,
  onDismissSync,
  onClearSafetyNotice,
  onClearError,
  onClearNotice,
  onRecoveryActiveChange,
}: WorkspaceBannersProps): React.ReactElement {
  const syncFailed = status.sync.results.some((result) => result.state === "FAILED");
  const syncSignature = buildSyncSignature(status);
  const showSyncBar =
    Boolean(status.sync.runId) &&
    (status.sync.running || dismissedSyncKey !== syncSignature);

  return (
    <>
      <EmergencyStopNotice
        status={status}
        busy={busy}
        act={act}
        update={updateStatus}
        onRecoveryActiveChange={onRecoveryActiveChange}
      />

      {showSyncBar && (
        <div
          className={cn(
            "message flex shrink-0 items-center justify-between gap-3 border-b px-5 py-2 text-xs leading-relaxed",
            syncFailed
              ? "error border-destructive/30 bg-destructive/8 text-destructive-foreground"
              : "border-border/75 bg-muted/45 text-muted-foreground",
          )}
          role={syncFailed ? "alert" : "status"}
          data-testid="inbox-sync-progress"
        >
          <span>
            {status.sync.results
              .map(
                (result) =>
                  `${syncNames[result.source]}${syncStates[result.state]}${result.error ? "：" + (reasons[result.error] ?? result.error) : ""}`,
              )
              .join("；")}
          </span>
          {!status.sync.running && (
            <button
              type="button"
              aria-label="关闭同步提示"
              onClick={() => onDismissSync(syncSignature)}
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <XIcon aria-hidden="true" className="size-3.5" />
            </button>
          )}
        </div>
      )}

      {safetyNotice && (
        <div
          className="message flex shrink-0 items-center justify-between gap-3 border-b border-primary/25 bg-primary/[0.06] px-5 py-2 text-xs leading-relaxed text-foreground"
          role="status"
        >
          <span>{safetyNotice}</span>
          <button
            type="button"
            aria-label="关闭安全回执"
            onClick={onClearSafetyNotice}
            className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-current/70 transition-colors hover:bg-black/5 hover:text-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/10"
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      )}

      {(error || notice || busy) && (
        <div
          className={cn(
            "message flex shrink-0 items-center justify-between gap-3 border-b px-5 py-2 text-xs leading-relaxed",
            error
              ? "error border-destructive/30 bg-destructive/8 font-medium text-destructive-foreground"
              : "border-primary/20 bg-primary/[0.05] text-foreground",
          )}
          role={error ? "alert" : "status"}
        >
          <span className="flex min-w-0 items-center gap-2">
            {!error && busy && <Spinner className="size-3.5 shrink-0 text-primary" />}
            <span>{error || busy || notice}</span>
          </span>
          {(error || (!busy && notice)) && (
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => {
                if (error) onClearError();
                else onClearNotice();
              }}
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-current/70 transition-colors hover:bg-black/5 hover:text-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/10"
            >
              <XIcon aria-hidden="true" className="size-3.5" />
            </button>
          )}
        </div>
      )}
    </>
  );
}
