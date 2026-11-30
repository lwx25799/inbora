import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { DEFAULT_ACCOUNT_ID } from "../../src/contracts/account.js";
import {
  listAccountsV2,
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

export function useAccountsDirectory(connected: boolean, status: Status | null) {
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const seqRef = useRef(0);
  const runtimeRef = useRef(status?.runtime ?? "");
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
      setAccounts([]);
      setLoading(false);
      return;
    }
    const seq = ++seqRef.current;
    const expectedRuntime = status.runtime;
    setLoading(true);
    try {
      const list = await listAccountsV2(status);
      if (aliveRef.current && seqRef.current === seq && runtimeRef.current === expectedRuntime) {
        setAccounts(list);
      }
    } catch {
      // Directory reads in shell stay silent; AccountsView exposes explicit error feedback.
    } finally {
      if (aliveRef.current && seqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [connected, schema, status]);

  useEffect(() => {
    if (!connected || !status || schema < 4) {
      seqRef.current += 1;
      setAccounts([]);
      setLoading(false);
      return;
    }
    void refreshAccounts();
  }, [connected, runtime, schema, accountId, inboxRevision, refreshAccounts]);

  return { accounts, accountsLoading: loading, refreshAccounts, setAccounts };
}
