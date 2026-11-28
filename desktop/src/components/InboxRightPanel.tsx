import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpenIcon,
  CheckIcon,
  ExternalLinkIcon,
  FileCheck2Icon,
  PanelRightCloseIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldAlertIcon,
  SparklesIcon,
  TagIcon,
  UserIcon,
  XIcon,
} from "lucide-react";
import type { KnowledgeOverview } from "../../../src/contracts/knowledge";
import { DEFAULT_ACCOUNT_ID } from "../../../src/contracts/account.js";
import { knowledgeRequest } from "../knowledge-client";
import { compactTime, replyStatusLabel, time } from "../presentation";
import { replyResultPresentation } from "../reply-result-presentation";
import { resolveCustomerAvatarKey } from "./CachedAvatar";
import { ContactAvatar, PlatformMedallion } from "./PlatformBadge";
import { reasons, type Status, type Thread } from "../api";
import { canContinueReply } from "../reply-editor-draft";
import { cn } from "../lib/utils";

export type InboxInspectorTab = "customer" | "knowledge" | "delivery";

interface InboxRightPanelProps {
  open: boolean;
  activeTab: InboxInspectorTab;
  onTabChange: (tab: InboxInspectorTab) => void;
  onClose: () => void;
  thread: Thread | null;
  status: Status;
  activeAccountRef?: string;
  busy?: boolean;
  accountLabel?: string;
  accountPlatform?: string;
  readOnly: boolean;
  block: string;
  send: { commandId: string; status: string; reason: string | null } | null;
  onInsertKnowledge?: (snippet: string) => void;
}

const INTENT_STATUS_LABELS: Record<string, string> = {
  INTENT_RECORDED: "已记录发送意图",
  PENDING: "等待提交",
  SUBMITTING: "提交中",
  SENDING: "发送中",
  RUNNING: "执行中",
  ACCEPTED: "已受理待发",
  CONFIRMED: "已确认送达",
  UNCERTAIN: "需只读核对",
  UNKNOWN: "需只读核对",
  FAILED: "未送达",
  CANCELLED: "已取消",
  BLOCKED: "已受限拦截",
  SUPPRESSED: "已按规则抑制",
};

const VERIFICATION_STATE_LABELS: Record<string, string> = {
  CONFIRMED: "已核实送达",
  VERIFIED: "已核实送达",
  PENDING: "后台核对中",
  WAITING: "等待核对",
  RUNNING: "后台核对中",
  UNCERTAIN: "需只读核对",
  UNKNOWN: "需只读核对",
  REVIEW: "需人工复核",
  EXHAUSTED: "核验次数已用尽",
  FAILED: "未通过核验",
  MANUAL_FOLLOWUP: "需人工跟进",
  INTENT_RECORDED: "已记录发送意图",
  SENDING: "发送中",
  ACCEPTED: "已受理待确认",
};

const RECEIPT_RESULT_LABELS: Record<string, string> = {
  DELIVERED: "已确认送达",
  CONFIRMED: "已确认送达",
  FAILED: "未送达",
  UNCERTAIN: "需只读核对",
  UNKNOWN: "需只读核对",
};

function translatePanelStatus(
  map: Record<string, string>,
  value: string,
  fallback = "待确认",
): string {
  return map[value] ?? fallback;
}

const TAB_ITEMS: { id: InboxInspectorTab; label: string; icon: typeof UserIcon }[] = [
  { id: "customer", label: "客户与订单", icon: UserIcon },
  { id: "knowledge", label: "知识检索", icon: BookOpenIcon },
  { id: "delivery", label: "发送记录", icon: FileCheck2Icon },
];

export function InboxRightPanel({
  open,
  activeTab,
  onTabChange,
  onClose,
  thread,
  status,
  activeAccountRef,
  busy = false,
  accountLabel,
  accountPlatform,
  readOnly,
  send,
  onInsertKnowledge,
}: InboxRightPanelProps) {
  const effectiveAccountRef =
    activeAccountRef?.trim() ||
    thread?.event.payload.accountId ||
    status.account?.id ||
    DEFAULT_ACCOUNT_ID;
  const [tagsByContact, setTagsByContact] = useState<Record<string, string[]>>({});
  const [tagInput, setTagInput] = useState("");
  const [knowledgeQuery, setKnowledgeQuery] = useState("");
  const [kbState, setKbState] = useState<{
    accountRef: string | null;
    overview: KnowledgeOverview | null;
    error: string;
    attempted: boolean;
  }>({ accountRef: null, overview: null, error: "", attempted: false });
  const [kbLoading, setKbLoading] = useState(false);
  const kbSeqRef = useRef(0);
  const [insertedId, setInsertedId] = useState<string | null>(null);

  useEffect(() => {
    kbSeqRef.current += 1;
    setKbLoading(false);
    setKbState({ accountRef: null, overview: null, error: "", attempted: false });
    setInsertedId(null);
    setTagInput("");
  }, [effectiveAccountRef]);

  const loadKnowledge = useCallback(async (targetAccountRef: string) => {
    const seq = ++kbSeqRef.current;
    setKbLoading(true);
    setKbState(prev => ({
      accountRef: prev.accountRef === targetAccountRef ? prev.accountRef : null,
      overview: prev.accountRef === targetAccountRef ? prev.overview : null,
      error: "",
      attempted: true,
    }));
    try {
      const data = await knowledgeRequest<KnowledgeOverview>({ action: "overview" });
      if (kbSeqRef.current !== seq) return;
      setKbState({
        accountRef: targetAccountRef,
        overview: data,
        error: "",
        attempted: true,
      });
    } catch (err) {
      if (kbSeqRef.current !== seq) return;
      const msg = err instanceof Error ? err.message : String(err);
      setKbState({
        accountRef: null,
        overview: null,
        error: msg.includes("KNOWLEDGE_NATIVE_UPDATE_REQUIRED")
          ? "当前本地内核暂未开启知识库检索能力，请先更新后重试"
          : "知识库暂未就绪，稍后可点右上角刷新重试",
        attempted: true,
      });
    } finally {
      if (kbSeqRef.current === seq) setKbLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open || activeTab !== "knowledge") return;
    if (kbLoading || kbState.attempted) return;
    void loadKnowledge(effectiveAccountRef);
  }, [open, activeTab, kbLoading, kbState.attempted, effectiveAccountRef, loadKnowledge]);

  useEffect(() => {
    if (!insertedId) return;
    const timer = window.setTimeout(() => setInsertedId(null), 1600);
    return () => window.clearTimeout(timer);
  }, [insertedId]);

  const rawContactKey = thread
    ? thread.event.payload.actorId ||
      thread.event.payload.conversationId ||
      thread.event.id
    : "";
  const contactKey = rawContactKey ? `${effectiveAccountRef}:${rawContactKey}` : "";
  const contactTags = contactKey ? tagsByContact[contactKey] ?? [] : [];

  const filteredKnowledge = useMemo(() => {
    const entries = kbState.accountRef === effectiveAccountRef ? kbState.overview?.knowledge ?? [] : [];
    const active = entries.filter(item => item.state === "ACTIVE");
    const pool = active.length > 0 ? active : entries;
    const q = knowledgeQuery.trim().toLowerCase();
    if (!q) return pool.slice(0, 15);
    return pool
      .filter(item => {
        const hay = [item.title, item.topic, item.text, ...(item.aliases ?? [])]
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      })
      .slice(0, 15);
  }, [kbState, effectiveAccountRef, knowledgeQuery]);

  if (!open) return null;

  const actorName = thread
    ? thread.event.payload.actorName ||
      thread.event.payload.conversationId ||
      thread.event.payload.commentId ||
      "客户会话"
    : "";
  const accountRef = effectiveAccountRef;
  const isDm = thread?.event.payload.channel === "DIRECT_MESSAGE";
  const canInsert = Boolean(
    thread &&
      !readOnly &&
      !busy &&
      !(thread.intent && !canContinueReply(thread)) &&
      onInsertKnowledge &&
      kbState.accountRef === effectiveAccountRef,
  );
  const insertDisabledReason = !thread
    ? "请先选择一条会话"
    : readOnly
      ? "只读状态下不可插入回复草稿"
      : busy
        ? "正在处理当前操作，请稍候插入"
        : thread.intent && !canContinueReply(thread)
          ? "当前回复已进入发送流程，不能写入草稿"
          : kbState.accountRef !== effectiveAccountRef
            ? "当前账号知识库尚未就绪"
            : "当前视图未接入编辑器回调";

  const presentation = thread ? replyResultPresentation(thread, send) : null;

  function addTag() {
    const next = tagInput.trim();
    if (!next || !contactKey) return;
    setTagsByContact(prev => {
      const current = prev[contactKey] ?? [];
      if (current.includes(next) || current.length >= 8) return prev;
      return { ...prev, [contactKey]: [...current, next] };
    });
    setTagInput("");
  }

  function removeTag(tag: string) {
    if (!contactKey) return;
    setTagsByContact(prev => ({
      ...prev,
      [contactKey]: (prev[contactKey] ?? []).filter(t => t !== tag),
    }));
  }

  return (
    <>
      <button
        type="button"
        aria-label="关闭会话详情栏"
        onClick={onClose}
        className="hidden max-[1119px]:fixed max-[1119px]:inset-0 max-[1119px]:z-30 max-[1119px]:block max-[1119px]:bg-black/25"
      />
      <aside
        aria-label="会话右栏检视"
        className="flex h-full min-h-0 w-[328px] shrink-0 flex-col border-l border-border bg-card max-[1119px]:fixed max-[1119px]:inset-y-0 max-[1119px]:right-0 max-[1119px]:z-40 max-[1119px]:shadow-2xl"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border/80 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="font-heading text-[13px] font-semibold text-foreground">
              会话上下文
            </span>
            {accountLabel && (
              <span className="inline-flex min-w-0 items-center gap-1 rounded-md border border-border/80 bg-muted/45 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                {accountPlatform && (
                  <PlatformMedallion platform={accountPlatform} size="xs" />
                )}
                <span className="truncate max-w-[96px]">{accountLabel}</span>
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="收起详情栏"
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <PanelRightCloseIcon className="size-4" />
          </button>
        </div>

        <div className="border-b border-border/80 px-2.5 py-2">
          <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted/80 p-0.5">
            {TAB_ITEMS.map(tab => {
              const Icon = tab.icon;
              const selected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => onTabChange(tab.id)}
                  className={cn(
                    "inline-flex h-7 cursor-pointer items-center justify-center gap-1 rounded-md px-2 text-[11.5px] font-medium transition-colors",
                    selected
                      ? "bg-card text-foreground shadow-xs/5"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5 shrink-0" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3 space-y-3">
          {activeTab === "customer" && (
            <>
              {!thread ? (
                <div className="rounded-xl border border-dashed border-border/80 bg-muted/25 px-3.5 py-6 text-center text-xs text-muted-foreground">
                  选择左侧会话或评论后，此处展示客户信息、关联作品与本地分组标签。
                </div>
              ) : (
                <>
                  <div className="rounded-xl border border-border/80 bg-muted/25 p-3">
                    <div className="flex items-start gap-2.5">
                      <ContactAvatar
                        name={actorName}
                        platform={accountPlatform ?? "douyin"}
                        avatarKey={resolveCustomerAvatarKey({
                          avatarKey: thread.avatarKey,
                          targetKey: thread.targetKey,
                          payload: thread.event.payload,
                        })}
                        accountRef={accountRef}
                        size="sm"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <strong className="truncate text-[13px] font-semibold text-foreground">
                            {actorName}
                          </strong>
                          <span className="rounded bg-secondary px-1.5 py-0.5 text-[10.5px] font-medium text-secondary-foreground">
                            {replyStatusLabel(thread.replyStatus)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                          <span
                            className={cn(
                              "rounded px-1.5 py-0.5 font-medium",
                              isDm
                                ? "bg-info/10 text-info-foreground"
                                : "bg-warning/12 text-warning-foreground",
                            )}
                          >
                            {isDm ? "私信会话" : "作品评论"}
                          </span>
                          <span className="tabular-nums">
                            {compactTime(thread.event.payload.occurredAt)}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="mt-2.5 grid grid-cols-2 gap-1.5 border-t border-border/60 pt-2.5 text-[11px]">
                      <div>
                        <span className="text-muted-foreground">绑定强度：</span>
                        <span className="font-medium text-foreground">
                          {thread.strong ? "强绑定" : "弱上下文"}
                        </span>
                      </div>
                      <div>
                        <span className="text-muted-foreground">可自动回复：</span>
                        <span className="font-medium text-foreground">
                          {thread.capability.state === "READY" ? "具备" : "受限"}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="rounded-xl border border-border/80 bg-card p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                        <TagIcon className="size-3.5 text-muted-foreground" />
                        客户标签
                      </span>
                      <span className="text-[10.5px] text-muted-foreground">
                        本地临时标记
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {contactTags.length === 0 ? (
                        <span className="text-[11.5px] text-muted-foreground">
                          暂无标签，可添加临时分类备注
                        </span>
                      ) : (
                        contactTags.map(tag => (
                          <span
                            key={tag}
                            className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/55 px-2 py-0.5 text-[11px] font-medium text-foreground"
                          >
                            {tag}
                            <button
                              type="button"
                              aria-label={`移除标签 ${tag}`}
                              onClick={() => removeTag(tag)}
                              className="cursor-pointer text-muted-foreground hover:text-foreground"
                            >
                              <XIcon className="size-3" />
                            </button>
                          </span>
                        ))
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 pt-0.5">
                      <input
                        type="text"
                        maxLength={16}
                        value={tagInput}
                        onChange={e => setTagInput(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            addTag();
                          }
                        }}
                        placeholder="新增本地标签…"
                        aria-label="新增客户标签"
                        className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      />
                      <button
                        type="button"
                        onClick={addTag}
                        disabled={!tagInput.trim()}
                        className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-input bg-card px-2 text-xs font-medium text-foreground hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
                      >
                        <PlusIcon className="size-3" />
                        添加
                      </button>
                    </div>
                  </div>

                  {(thread.workUrl || thread.event.payload.videoId) && (
                    <div className="rounded-xl border border-border/80 bg-card p-3 space-y-1.5">
                      <div className="flex items-center justify-between text-xs font-semibold text-foreground">
                        <span>关联作品上下文</span>
                        <ExternalLinkIcon className="size-3.5 text-muted-foreground" />
                      </div>
                      {thread.event.payload.videoId && (
                        <p className="text-[11px] font-mono text-muted-foreground">
                          作品编号：{thread.event.payload.videoId}
                        </p>
                      )}
                      {thread.workUrl && (
                        <p className="break-all rounded-md bg-muted/45 px-2 py-1 text-[11px] font-mono text-foreground/85">
                          {thread.workUrl}
                        </p>
                      )}
                    </div>
                  )}

                  <div className="rounded-xl border border-border/80 bg-muted/20 p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                        <SparklesIcon className="size-3.5 text-primary" />
                        AI 意向与情绪画像
                      </span>
                      <span className="rounded-md border border-border bg-card px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        待接入
                      </span>
                    </div>
                    <div className="space-y-1.5 text-[11.5px] text-muted-foreground">
                      <div className="flex items-center justify-between">
                        <span>核心诉求识别</span>
                        <span className="font-medium text-foreground/70">待接入</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span>紧急度评估</span>
                        <span className="font-medium text-foreground/70">待接入</span>
                      </div>
                    </div>
                  </div>

                  <div className="rounded-xl border border-border/80 bg-muted/20 p-3 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-foreground">
                        关联商品与订单
                      </span>
                      <span className="rounded-md border border-border bg-card px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        待接入
                      </span>
                    </div>
                    <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                      业务只读工具尚未接入订单与库存数据源，暂不展示商品卡片。
                    </p>
                  </div>
                </>
              )}
            </>
          )}

          {activeTab === "knowledge" && (
            <>
              <div className="flex items-center gap-1.5">
                <div className="relative flex-1">
                  <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="search"
                    value={knowledgeQuery}
                    onChange={e => setKnowledgeQuery(e.target.value)}
                    placeholder="检索知识库标题、别名或正文…"
                    aria-label="检索知识库"
                    className="h-8 w-full rounded-lg border border-input bg-background pl-8 pr-2.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => void loadKnowledge(effectiveAccountRef)}
                  disabled={kbLoading}
                  title="刷新知识库"
                  aria-label="刷新知识库"
                  className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-input bg-card text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
                >
                  <RefreshCwIcon className={cn("size-3.5", kbLoading && "animate-spin")} />
                </button>
              </div>

              {kbState.error && (
                <div className="rounded-lg border border-warning/35 bg-warning/8 px-3 py-2 text-[11.5px] text-warning-foreground">
                  {kbState.error}
                </div>
              )}

              {!kbLoading && filteredKnowledge.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border/80 bg-muted/20 px-3.5 py-6 text-center text-xs text-muted-foreground">
                  {knowledgeQuery.trim()
                    ? "没有匹配的本地知识条目。"
                    : "当前知识库为空，可在「知识与话术」导入资料或常见问答。"}
                </div>
              ) : (
                <div className="space-y-2">
                  {filteredKnowledge.map(entry => {
                    const isInserted = insertedId === entry.id;
                    return (
                      <div
                        key={entry.id}
                        className="rounded-xl border border-border/80 bg-card p-2.5 space-y-1.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-foreground">
                              {entry.title}
                            </div>
                            <span className="mt-0.5 inline-block rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                              {entry.topic}
                            </span>
                          </div>
                          <button
                            type="button"
                            disabled={!canInsert}
                            title={canInsert ? "插入到回复编辑框" : insertDisabledReason}
                            onClick={() => {
                              if (!canInsert || !onInsertKnowledge) return;
                              onInsertKnowledge(entry.text);
                              setInsertedId(entry.id);
                            }}
                            className="inline-flex h-6.5 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-input bg-background px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
                          >
                            {isInserted ? (
                              <>
                                <CheckIcon className="size-3 text-success" />
                                已插入
                              </>
                            ) : (
                              <>
                                <PlusIcon className="size-3" />
                                插入
                              </>
                            )}
                          </button>
                        </div>
                        <p className="line-clamp-3 text-[11.5px] leading-relaxed text-muted-foreground">
                          {entry.text}
                        </p>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {activeTab === "delivery" && (
            <>
              {!thread ? (
                <div className="rounded-xl border border-dashed border-border/80 bg-muted/25 px-3.5 py-6 text-center text-xs text-muted-foreground">
                  选择左侧会话后，此处展示外发意图、平台回执与后台核对进度。
                </div>
              ) : (
                <div className="space-y-2.5">
                  <div className="rounded-xl border border-border/80 bg-muted/25 p-3 space-y-1.5">
                    <div className="flex items-center justify-between text-xs font-semibold text-foreground">
                      <span>发送结果与意图</span>
                      <span className="rounded bg-secondary px-1.5 py-0.5 text-[10.5px] font-medium text-secondary-foreground">
                        {presentation?.title || "暂无提交"}
                      </span>
                    </div>
                    {presentation?.detail && (
                      <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                        {presentation.detail}
                      </p>
                    )}
                    {thread.intent && (
                      <div className="border-t border-border/60 pt-2 text-[11px] font-mono text-muted-foreground space-y-0.5">
                        <div>意图编号：{thread.intent.id}</div>
                        <div>当前状态：{translatePanelStatus(INTENT_STATUS_LABELS, thread.intent.status)}</div>
                      </div>
                    )}
                    {send && (
                      <div className="border-t border-border/60 pt-2 text-[11px] font-mono text-muted-foreground space-y-0.5">
                        <div>提交指令：{send.commandId}</div>
                        <div>执行状态：{translatePanelStatus(INTENT_STATUS_LABELS, send.status)}</div>
                        {send.reason && <div>说明：{reasons[send.reason] ?? "未通过前置条件"}</div>}
                      </div>
                    )}
                  </div>

                  <div className="rounded-xl border border-border/80 bg-card p-3 space-y-1.5">
                    <div className="flex items-center justify-between text-xs font-semibold text-foreground">
                      <span>平台送达回执</span>
                      {thread.receipt && (
                        <CheckIcon className="size-3.5 text-success" />
                      )}
                    </div>
                    {thread.receipt ? (
                      <dl className="space-y-1 text-[11.5px]">
                        <div className="flex justify-between gap-2">
                          <dt className="text-muted-foreground">核验结果</dt>
                          <dd className="font-medium text-foreground">
                            {translatePanelStatus(RECEIPT_RESULT_LABELS, thread.receipt.result)}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-muted-foreground">确认时间</dt>
                          <dd className="tabular-nums text-foreground">
                            {time(thread.receipt.verified_at)}
                          </dd>
                        </div>
                        <div className="pt-0.5">
                          <dt className="text-muted-foreground">凭据引用</dt>
                          <dd className="mt-0.5 break-all rounded bg-muted/45 px-2 py-1 font-mono text-[10.5px] text-foreground/85">
                            {thread.receipt.proof_ref}
                          </dd>
                        </div>
                      </dl>
                    ) : (
                      <p className="text-[11.5px] text-muted-foreground">
                        暂无已落盘的送达回执。
                      </p>
                    )}
                  </div>

                  <div className="rounded-xl border border-border/80 bg-card p-3 space-y-1.5">
                    <div className="flex items-center justify-between text-xs font-semibold text-foreground">
                      <span>后台核对与续发记录</span>
                      {thread.verification?.last_error && (
                        <ShieldAlertIcon className="size-3.5 text-warning" />
                      )}
                    </div>
                    {thread.verification ? (
                      <dl className="space-y-1 text-[11.5px]">
                        <div className="flex justify-between gap-2">
                          <dt className="text-muted-foreground">核对状态</dt>
                          <dd className="font-medium text-foreground">
                            {translatePanelStatus(VERIFICATION_STATE_LABELS, thread.verification.state)}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-muted-foreground">已核对次数</dt>
                          <dd className="tabular-nums text-foreground">
                            {thread.verification.attempts} 次
                          </dd>
                        </div>
                        {thread.verification.checked_at && (
                          <div className="flex justify-between gap-2">
                            <dt className="text-muted-foreground">最近核对</dt>
                            <dd className="tabular-nums text-foreground">
                              {time(thread.verification.checked_at)}
                            </dd>
                          </div>
                        )}
                        {thread.verification.last_error && (
                          <div className="rounded bg-warning/10 px-2 py-1 text-[11px] text-warning-foreground">
                            {reasons[thread.verification.last_error] ?? "未能完成自动核对"}
                          </div>
                        )}
                      </dl>
                    ) : (
                      <p className="text-[11.5px] text-muted-foreground">
                        当前无进行中或待确认的后台核对任务。
                      </p>
                    )}

                    {thread.followup?.latestTurn && (
                      <div className="mt-2 border-t border-border/60 pt-2 text-[11.5px] space-y-1">
                        <div className="font-medium text-foreground">最近一次人工续发</div>
                        <p className="rounded bg-muted/45 px-2 py-1 text-foreground/90">
                          {thread.followup.latestTurn.text}
                        </p>
                        <div className="flex justify-between text-[11px] text-muted-foreground">
                          <span>状态：{translatePanelStatus(VERIFICATION_STATE_LABELS, thread.followup.latestTurn.status)}</span>
                          {thread.followup.latestTurn.verifiedAt && (
                            <span>{compactTime(thread.followup.latestTurn.verifiedAt)}</span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </aside>
    </>
  );
}
