import { useCallback, useEffect, useRef, useState } from "react";
import { listAccountsV2, type AccountSummary, type Inbox, type Status } from "@/api";
import type { TopBarNotice } from "@/components/TopBar";
import { compactTime } from "@/presentation";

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
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const schema = status?.schema ?? 0;
  const runtime = status?.runtime ?? "";
  const accountId = status?.account?.id ?? "";
  const inboxRevision = status?.automation?.inboxRevision ?? 0;

  const refreshAccounts = useCallback(async () => {
    if (!connected || !status || schema < 4) {
      setAccounts([]);
      return;
    }
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const list = await listAccountsV2(status);
      if (aliveRef.current && seqRef.current === seq) {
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
      setAccounts([]);
      return;
    }
    void refreshAccounts();
  }, [connected, runtime, schema, accountId, inboxRevision, refreshAccounts]);

  return { accounts, accountsLoading: loading, refreshAccounts };
}
