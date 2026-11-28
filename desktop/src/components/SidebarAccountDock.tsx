import type * as React from "react";
import { PlusIcon } from "lucide-react";
import { DEFAULT_ACCOUNT_ID } from "../../../src/contracts/account.js";
import type { AccountSummary, ActiveWorkbenchAccount, Status } from "@/api";
import { AccountAvatar, PLATFORM_META, normalizePlatformId } from "@/components/PlatformBadge";
import { cn } from "@/lib/utils";

export interface SidebarAccountDockProps {
  collapsed: boolean;
  accounts: AccountSummary[];
  status: Status;
  activeAccount?: ActiveWorkbenchAccount | null | undefined;
  onQuickSelectAccount?: ((account: AccountSummary | null) => void) | undefined;
  onOpenAddAccount?: (() => void) | undefined;
  onOpenAccountsPage: () => void;
}

export function SidebarAccountDock({
  collapsed,
  accounts,
  status,
  activeAccount,
  onQuickSelectAccount,
  onOpenAddAccount,
  onOpenAccountsPage,
}: SidebarAccountDockProps): React.ReactElement | null {
  const effectiveRef = activeAccount?.accountRef ?? DEFAULT_ACCOUNT_ID;
  const hasVisibleAccounts = accounts.length > 0;
  if (!hasVisibleAccounts && !onOpenAddAccount) return null;

  const displayList = accounts.slice(0, 5);

  if (collapsed) {
    if (!hasVisibleAccounts) return null;
    return (
      <div className="flex flex-col items-center gap-2 border-t border-sidebar-border/80 pt-3">
        {displayList.slice(0, 4).map((acc) => {
          const isCurrent = acc.accountRef === effectiveRef;
          const isPrimary = acc.id === DEFAULT_ACCOUNT_ID;
          const avatarKey =
            isPrimary && status.account?.identity ? status.account.identity : acc.ownId || acc.accountRef;
          return (
            <button
              key={acc.accountRef}
              type="button"
              title={acc.displayLabel}
              onClick={() =>
                onQuickSelectAccount
                  ? onQuickSelectAccount(isPrimary ? null : acc)
                  : onOpenAccountsPage()
              }
              className={cn(
                "cursor-pointer rounded-lg p-0.5 transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                isCurrent && "ring-2 ring-primary/60",
              )}
            >
              <AccountAvatar
                label={acc.displayLabel}
                platform={acc.platform}
                avatarKey={avatarKey}
                accountRef={acc.accountRef}
                size="sm"
                statusDot={
                  acc.status === "ERROR"
                    ? "error"
                    : acc.status === "PAUSED"
                      ? "warn"
                      : acc.status === "ACTIVE"
                        ? "online"
                        : "idle"
                }
              />
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div className="border-t border-sidebar-border/80 pt-3">
      <div className="mb-1.5 flex items-center justify-between px-2">
        <span className="text-[10.5px] font-semibold tracking-wide text-muted-foreground/85">
          值守账号（{accounts.length}）
        </span>
        {onOpenAddAccount && (
          <button
            type="button"
            onClick={onOpenAddAccount}
            className="inline-flex cursor-pointer items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-primary hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <PlusIcon className="size-3" />
            接入
          </button>
        )}
      </div>

      {hasVisibleAccounts ? (
        <div className="space-y-1">
          {displayList.map((acc) => {
            const isCurrent = acc.accountRef === effectiveRef;
            const isPrimary = acc.id === DEFAULT_ACCOUNT_ID;
            const avatarKey =
              isPrimary && status.account?.identity ? status.account.identity : acc.ownId || acc.accountRef;
            const pf = PLATFORM_META[normalizePlatformId(acc.platform)];
            const stateHint =
              acc.status === "DISCONNECTED"
                ? "已解绑"
                : acc.status === "ERROR"
                  ? "连接异常"
                  : acc.status === "PAUSED"
                    ? "已暂停"
                    : acc.autoReplyEnabled
                      ? "自动值守中"
                      : "仅人工回复";

            return (
              <button
                key={acc.accountRef}
                type="button"
                onClick={() =>
                  onQuickSelectAccount
                    ? onQuickSelectAccount(isPrimary ? null : acc)
                    : onOpenAccountsPage()
                }
                className={cn(
                  "flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  isCurrent ? "bg-card shadow-xs ring-1 ring-primary/25" : "hover:bg-card/85",
                )}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <AccountAvatar
                    label={acc.displayLabel}
                    platform={acc.platform}
                    avatarKey={avatarKey}
                    accountRef={acc.accountRef}
                    size="sm"
                    statusDot={
                      acc.status === "ERROR"
                        ? "error"
                        : acc.status === "PAUSED"
                          ? "warn"
                          : acc.status === "ACTIVE"
                            ? "online"
                            : "idle"
                    }
                  />
                  <div className="min-w-0 leading-tight">
                    <div className="truncate text-[12px] font-medium text-foreground">
                      {acc.displayLabel}
                    </div>
                    <div className="truncate text-[10px] text-muted-foreground">
                      {pf.name} · {stateHint}
                    </div>
                  </div>
                </div>
                {isCurrent && (
                  <span className="shrink-0 rounded-md bg-primary/12 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                    当前
                  </span>
                )}
              </button>
            );
          })}
        </div>
      ) : (
        <button
          type="button"
          onClick={onOpenAccountsPage}
          className="flex w-full cursor-pointer items-center justify-between rounded-xl border border-dashed border-border/80 px-2.5 py-2 text-left text-[11px] text-muted-foreground hover:border-primary/40 hover:text-foreground"
        >
          <span>查看主账号通道状态</span>
          <span className="text-primary">管理</span>
        </button>
      )}
    </div>
  );
}
