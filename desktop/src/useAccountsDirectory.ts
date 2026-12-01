import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { DEFAULT_ACCOUNT_ID } from "../../src/contracts/account.js";
import {
  explain,
  listAccountsV2,
  requestForAccount,
  setActiveWorkbenchAccount,
  type AccountSummary,
  type ActiveWorkbenchAccount,
  type Inbox,
  type Status,
} from "@/api";
import type { TopBarNotice } from "@/components/TopBar";
import { compactTime } from "@/presentation";

export function hasBlockingModalOpen(): boolean {
  return Boolean(
    document.querySelector(
      'dialog[open]:not([data-command-palette="true"]), [role="dialog"][aria-modal="true"]:not([data-command-palette="true"])',
    ),
  );
}

export function isStickyNotice(text: string): boolean {
  return (
    text.includes("未重放发送") ||
    text.includes("全局急停") ||
    text.includes("开发内核已恢复") ||
    text.includes("恢复运行")
  );
}

export function readInitialTheme(): "light" | "dark" {
  try {
    return localStorage.getItem("inbora-theme") === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

export const UNSAVED_DRAFT_SWITCH_ERROR =
  "当前会话仍有未保存的人工回复草稿，请先保存或清空草稿后再切换账号。";

export const UNSAVED_DRAFT_WORKSPACE_ERROR =
  "仍有未保存的人工回复草稿（含其他会话缓冲），请先返回「会话中心」保存或清空后再切换目录或退出登录。";

export function focusMainHeading(): void {
  requestAnimationFrame(() => {
    const target =
      document.querySelector<HTMLElement>("#main-content h1, #main-content h2") ??
      document.getElementById("main-content");
    if (target) {
      if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
      target.focus({ preventScroll: true });
    }
  });
}

export function usePaletteShortcut(
  connected: boolean,
  recoveryModalActive: boolean,
  setPaletteOpen: Dispatch<SetStateAction<boolean>>,
): void {
  useEffect(() => {
    if (!connected) {
      setPaletteOpen(false);
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "k"
      ) {
        if (recoveryModalActive || hasBlockingModalOpen()) return;
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [connected, recoveryModalActive, setPaletteOpen]);
}

export function normalizeWorkbenchAccount(
  account: AccountSummary | ActiveWorkbenchAccount | null,
): ActiveWorkbenchAccount | null {
  if (!account) return null;
  const ref = account.accountRef?.trim() ?? "";
  if (!ref || ref === DEFAULT_ACCOUNT_ID) return null;
  return {
    accountRef: ref,
    displayLabel: account.displayLabel,
    platform: account.platform,
  };
}

export function buildTopBarNotices(status: Status, inboxSummary: Inbox): TopBarNotice[] {
  const notices: TopBarNotice[] = [];
  for (const hold of status.securityHolds ?? []) {
    notices.push({
      id: `hold:${hold.channel}:${hold.incidentId}`,
      time: compactTime(new Date(hold.heldAt).toISOString()),
      title: `${hold.channel === "DIRECT_MESSAGE" ? "私信通道" : "评论通道"}需要安全核验`,
      detail: "已暂停受影响通道外发，请前往「调度与审计」核验恢复",
      targetPage: "runtime",
    });
  }
  for (const unresolved of status.automation?.unresolvedSends ?? []) {
    if (unresolved.count > 0) {
      notices.push({
        id: `unresolved:${unresolved.channel}`,
        time: "保护中",
        title: `${unresolved.count} 条${unresolved.channel === "DIRECT_MESSAGE" ? "私信" : "评论"}发送状态待确认`,
        detail: "已暂停自动重发，请前往「会话中心」只读核对",
        targetPage: "inbox",
      });
    }
  }
  for (const item of inboxSummary.items) {
    if (notices.length >= 4) break;
    if (!item.unread && item.replyStatus !== "MANUAL_ONLY" && item.replyStatus !== "WAITING") continue;
    notices.push({
      id: `inbox:${item.id}`,
      time: item.time ? compactTime(item.time) : "待处理",
      title: `${item.author || "当前联系人"} · ${item.channel === "DIRECT_MESSAGE" ? "私信" : "评论"}`,
      detail: item.displayText || item.preview || "有新的客户消息待查看",
      targetPage: "inbox",
      eventId: item.resumeEventId ?? item.id,
    });
  }
  return notices.slice(0, 4);
}

export type FallbackWorkbenchResolution =
  | { shouldSwitch: false }
  | { shouldSwitch: true; account: AccountSummary | null };

/** Resolves which account should hold workbench focus when the primary or current target is unavailable. */
export function resolveFallbackWorkbenchAccount(
  accounts: readonly AccountSummary[],
  activeAccountRef: string | null | undefined,
  excludedRefs?: ReadonlySet<string>,
): FallbackWorkbenchResolution {
  if (accounts.length === 0) return { shouldSwitch: false };
  const isPrimary = (item: AccountSummary) =>
    item.id === DEFAULT_ACCOUNT_ID || item.accountRef === DEFAULT_ACCOUNT_ID;
  const isExcluded = (item: AccountSummary) =>
    Boolean(
      excludedRefs?.has(item.accountRef) ||
        (isPrimary(item) && excludedRefs?.has(DEFAULT_ACCOUNT_ID)),
    );
  const primaryActive =
    accounts.find((item) => isPrimary(item) && item.status === "ACTIVE" && !isExcluded(item)) ??
    null;
  const firstActive =
    accounts.find((item) => item.status === "ACTIVE" && !isExcluded(item)) ?? null;
  const currentRef = activeAccountRef?.trim() || null;

  if (!currentRef || currentRef === DEFAULT_ACCOUNT_ID) {
    if (primaryActive || !firstActive) return { shouldSwitch: false };
    return { shouldSwitch: true, account: firstActive };
  }

  const currentAccount = accounts.find((item) => item.accountRef === currentRef);
  if (currentAccount && currentAccount.status === "ACTIVE") {
    return { shouldSwitch: false };
  }

  if (primaryActive) return { shouldSwitch: true, account: null };
  if (firstActive) return { shouldSwitch: true, account: firstActive };
  if (excludedRefs?.has(DEFAULT_ACCOUNT_ID)) return { shouldSwitch: false };
  return { shouldSwitch: true, account: null };
}

export function useAccountsDirectory(connected: boolean, status: Status | null) {
  const [accounts, setAccountsState] = useState<AccountSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [settledRuntime, setSettledRuntime] = useState("");
  const seqRef = useRef(0);
  const runtimeRef = useRef(status?.runtime ?? "");
  const prevRuntimeRef = useRef(status?.runtime ?? "");
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const schema = status?.schema ?? 0;
  const runtime = status?.runtime ?? "";
  runtimeRef.current = runtime;
  const accountId = status?.account?.id ?? "";
  const inboxRevision = status?.automation?.inboxRevision ?? 0;

  const refreshAccounts = useCallback(async () => {
    if (!connected || !status || schema < 4) {
      seqRef.current += 1;
      setAccountsState([]);
      setSettledRuntime("");
      setLoading(false);
      return;
    }
    const seq = ++seqRef.current;
    const expectedRuntime = status.runtime;
    setLoading(true);
    try {
      const list = await listAccountsV2(status);
      if (aliveRef.current && seqRef.current === seq && runtimeRef.current === expectedRuntime) {
        setAccountsState(list);
        setSettledRuntime(expectedRuntime);
      }
    } catch {
      // Directory reads in shell stay silent; AccountsView exposes explicit error feedback.
    } finally {
      if (aliveRef.current && seqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [connected, schema, status]);

  const setAccounts = useCallback<Dispatch<SetStateAction<AccountSummary[]>>>(
    (next) => {
      setAccountsState(next);
      if (runtimeRef.current) setSettledRuntime(runtimeRef.current);
    },
    [],
  );

  useEffect(() => {
    if (!connected || !status || schema < 4) {
      prevRuntimeRef.current = "";
      seqRef.current += 1;
      setAccountsState([]);
      setSettledRuntime("");
      setLoading(false);
      return;
    }
    if (prevRuntimeRef.current !== runtime) {
      prevRuntimeRef.current = runtime;
      setAccountsState([]);
      setSettledRuntime("");
    }
    void refreshAccounts();
  }, [connected, runtime, schema, accountId, inboxRevision, refreshAccounts]);

  return {
    accounts,
    accountsLoading: loading,
    accountsReady: Boolean(connected && status && schema >= 4 && !loading && settledRuntime === runtime),
    refreshAccounts,
    setAccounts,
  };
}

export type SwitchOutcome = "switched" | "blocked_by_draft" | "superseded" | "failed";

export interface WorkbenchAccountSwitchOptions {
  stayOnPage?: boolean;
  silent?: boolean;
  onResult?: (outcome: SwitchOutcome) => void;
}

export interface UseWorkbenchAccountSwitcherParams {
  hasUnsavedDraftRef: MutableRefObject<boolean>;
  closeActiveDialog: () => Promise<void>;
  onResetForAccountSwitch: () => void;
  onOpenInbox: () => void;
  setStatus: Dispatch<SetStateAction<Status | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setNotice: (next: string) => void;
}

/** Manages active workbench account selection, concurrency cancellation, and UI reset. */
export function useWorkbenchAccountSwitcher({
  hasUnsavedDraftRef,
  closeActiveDialog,
  onResetForAccountSwitch,
  onOpenInbox,
  setStatus,
  setError,
  setNotice,
}: UseWorkbenchAccountSwitcherParams) {
  const [activeAccount, setActiveAccount] = useState<ActiveWorkbenchAccount | null>(null);
  const activeAccountRef = useRef<ActiveWorkbenchAccount | null>(null);
  activeAccountRef.current = activeAccount;
  const accountSwitchSeq = useRef(0);
  const pendingSwitchRef = useRef<string | null | undefined>(undefined);
  const pendingSwitchPromiseRef = useRef<{
    key: string | null;
    promise: Promise<SwitchOutcome>;
  } | null>(null);

  const resetActiveAccount = useCallback(() => {
    accountSwitchSeq.current += 1;
    pendingSwitchRef.current = undefined;
    pendingSwitchPromiseRef.current = null;
    activeAccountRef.current = null;
    setActiveAccount(null);
  }, []);

  const runSwitch = useCallback(
    async (
      account: AccountSummary | null,
      options?: WorkbenchAccountSwitchOptions,
    ): Promise<SwitchOutcome> => {
      const next = normalizeWorkbenchAccount(account);
      const nextKey = next?.accountRef ?? null;
      const prevKey = activeAccountRef.current?.accountRef ?? null;
      if (nextKey === prevKey && pendingSwitchRef.current === undefined) {
        if (next && !options?.stayOnPage) onOpenInbox();
        options?.onResult?.("switched");
        return "switched";
      }
      if (pendingSwitchRef.current === nextKey) {
        if (options?.silent || !pendingSwitchPromiseRef.current) {
          options?.onResult?.("superseded");
          return "superseded";
        }
        const outcome = await pendingSwitchPromiseRef.current.promise;
        if (outcome === "switched" && next && !options?.stayOnPage) onOpenInbox();
        options?.onResult?.(outcome);
        return outcome;
      }
      if (hasUnsavedDraftRef.current) {
        if (!options?.silent) setError(UNSAVED_DRAFT_SWITCH_ERROR);
        options?.onResult?.("blocked_by_draft");
        return "blocked_by_draft";
      }
      const seq = ++accountSwitchSeq.current;
      pendingSwitchRef.current = nextKey;
      const task = (async (): Promise<SwitchOutcome> => {
        try {
          const nextStatus = await requestForAccount<Status>(nextKey ?? DEFAULT_ACCOUNT_ID, {
            command: "getStatus",
          });
          if (accountSwitchSeq.current !== seq) {
            options?.onResult?.("superseded");
            return "superseded";
          }
          if (hasUnsavedDraftRef.current) {
            if (!options?.silent) setError(UNSAVED_DRAFT_SWITCH_ERROR);
            options?.onResult?.("blocked_by_draft");
            return "blocked_by_draft";
          }
          await closeActiveDialog();
          if (accountSwitchSeq.current !== seq) {
            options?.onResult?.("superseded");
            return "superseded";
          }
          if (hasUnsavedDraftRef.current) {
            if (!options?.silent) setError(UNSAVED_DRAFT_SWITCH_ERROR);
            options?.onResult?.("blocked_by_draft");
            return "blocked_by_draft";
          }
          setActiveWorkbenchAccount(next);
          setActiveAccount(next);
          activeAccountRef.current = next;
          setStatus(nextStatus);
          onResetForAccountSwitch();
          if (next) {
            if (!options?.stayOnPage) onOpenInbox();
            if (!options?.silent) setNotice(`已切换工作台至「${next.displayLabel}」。`);
          } else if (!options?.stayOnPage && !options?.silent) {
            setNotice("已返回主账号工作台。");
          }
          options?.onResult?.("switched");
          return "switched";
        } catch (cause) {
          if (accountSwitchSeq.current !== seq) {
            options?.onResult?.("superseded");
            return "superseded";
          }
          options?.onResult?.("failed");
          if (!options?.silent) setError(explain(cause));
          return "failed";
        } finally {
          if (accountSwitchSeq.current === seq && pendingSwitchRef.current === nextKey) {
            pendingSwitchRef.current = undefined;
            pendingSwitchPromiseRef.current = null;
          }
        }
      })();
      pendingSwitchPromiseRef.current = { key: nextKey, promise: task };
      return task;
    },
    [
      closeActiveDialog,
      hasUnsavedDraftRef,
      onOpenInbox,
      onResetForAccountSwitch,
      setError,
      setNotice,
      setStatus,
    ],
  );

  const selectWorkbenchAccount = useCallback(
    async (
      account: AccountSummary | null,
      options?: WorkbenchAccountSwitchOptions,
    ): Promise<boolean> => (await runSwitch(account, options)) === "switched",
    [runSwitch],
  );

  return {
    activeAccount,
    activeAccountRef,
    pendingSwitchRef,
    resetActiveAccount,
    runSwitch,
    selectWorkbenchAccount,
  };
}

export interface UseAccountAutoFocusParams {
  connected: boolean;
  status: Status | null;
  accounts: readonly AccountSummary[];
  accountsLoading: boolean;
  accountsReady?: boolean;
  activeAccount: ActiveWorkbenchAccount | null;
  hasUnsavedDraft: boolean;
  hasUnsavedDraftRef: MutableRefObject<boolean>;
  pendingSwitchRef: MutableRefObject<string | null | undefined>;
  runSwitch: (
    account: AccountSummary | null,
    options?: WorkbenchAccountSwitchOptions,
  ) => Promise<SwitchOutcome>;
}

const AUTO_FOCUS_RETRY_DELAYS_MS = [1500, 3000] as const;

/** Silently moves workbench focus away from deleted or inactive accounts when safe. */
export function useAccountAutoFocus({
  connected,
  status,
  accounts,
  accountsLoading,
  accountsReady = true,
  activeAccount,
  hasUnsavedDraft,
  hasUnsavedDraftRef,
  pendingSwitchRef,
  runSwitch,
}: UseAccountAutoFocusParams): void {
  const [attemptTick, setAttemptTick] = useState(0);
  const retryStateRef = useRef<{
    scopeKey: string;
    failedTargets: Set<string>;
    retryCount: number;
  }>({
    scopeKey: "",
    failedTargets: new Set(),
    retryCount: 0,
  });
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const schema = status?.schema ?? 0;
  const runtime = status?.runtime ?? "";
  const accountsSignature = accounts.map((item) => `${item.accountRef}:${item.status}`).join("|");
  const scopeKey = `${runtime}::${accountsSignature}`;
  const activeRef = activeAccount?.accountRef ?? null;

  useEffect(() => {
    const clearPendingTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    clearPendingTimer();

    if (retryStateRef.current.scopeKey !== scopeKey) {
      retryStateRef.current = {
        scopeKey,
        failedTargets: new Set(),
        retryCount: 0,
      };
    }

    if (!connected || schema < 4 || accounts.length === 0) {
      retryStateRef.current.failedTargets.clear();
      retryStateRef.current.retryCount = 0;
      return clearPendingTimer;
    }

    if (accountsLoading || !accountsReady) {
      return clearPendingTimer;
    }

    if (hasUnsavedDraft || hasUnsavedDraftRef.current) {
      return clearPendingTimer;
    }

    const unexcludedResolution = resolveFallbackWorkbenchAccount(accounts, activeRef);
    if (!unexcludedResolution.shouldSwitch) {
      retryStateRef.current.failedTargets.clear();
      retryStateRef.current.retryCount = 0;
      return clearPendingTimer;
    }

    const resolution = resolveFallbackWorkbenchAccount(
      accounts,
      activeRef,
      retryStateRef.current.failedTargets,
    );

    if (!resolution.shouldSwitch) {
      const retryIndex = retryStateRef.current.retryCount;
      if (retryIndex < AUTO_FOCUS_RETRY_DELAYS_MS.length) {
        const delayMs = AUTO_FOCUS_RETRY_DELAYS_MS[retryIndex]!;
        const scheduledScopeKey = scopeKey;
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          if (!mountedRef.current || retryStateRef.current.scopeKey !== scheduledScopeKey) {
            return;
          }
          retryStateRef.current.retryCount += 1;
          retryStateRef.current.failedTargets.clear();
          setAttemptTick((tick) => tick + 1);
        }, delayMs);
      }
      return clearPendingTimer;
    }

    if (pendingSwitchRef.current !== undefined) {
      return clearPendingTimer;
    }

    const targetRef = resolution.account?.accountRef ?? DEFAULT_ACCOUNT_ID;
    const attemptScopeKey = scopeKey;
    void Promise.resolve(
      runSwitch(resolution.account, {
        stayOnPage: true,
        silent: true,
      }),
    ).then((outcome) => {
      if (!mountedRef.current) return;
      if (outcome === "failed") {
        if (retryStateRef.current.scopeKey === attemptScopeKey) {
          retryStateRef.current.failedTargets.add(targetRef);
        }
        setAttemptTick((tick) => tick + 1);
      }
    });

    return clearPendingTimer;
  }, [
    accounts,
    accountsLoading,
    accountsReady,
    activeRef,
    attemptTick,
    connected,
    hasUnsavedDraft,
    hasUnsavedDraftRef,
    pendingSwitchRef,
    runSwitch,
    schema,
    scopeKey,
  ]);
}
