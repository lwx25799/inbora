import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  BookmarkPlusIcon,
  CheckCheckIcon,
  ExternalLinkIcon,
  PanelRightIcon,
  QuoteIcon,
  SparklesIcon,
} from 'lucide-react';
import { request, reasons, type ReplyStatus, type Thread, type TimelineItem } from './api';
import { time, replyStatusLabel } from './presentation';
import { canContinueReply } from './reply-editor-draft';
import { ReplyComposer } from './ReplyComposer';
import { MessageAttachments, isMediaPlaceholder } from './MessageAttachments';
import { ShareLink, validShare } from './ShareLink';
import { MessageText } from './MessageText';
import {
  CachedAvatar,
  avatarInitial,
  avatarTone,
  resolveCustomerAvatarKey,
} from './components/CachedAvatar';
import { PlatformMedallion } from './components/PlatformBadge';
import type { ReplyViewProps } from './reply-view-types';
import { cn } from './lib/utils';

type Timeline = NonNullable<Thread['timeline']>;

function headerBadgeClass(replyStatus: ReplyStatus): string {
  if (replyStatus === 'REPLIED') {
    return 'badge inline-flex h-5.5 shrink-0 items-center rounded-md bg-success/10 px-2 text-xs font-medium whitespace-nowrap text-success-foreground dark:bg-success/16';
  }
  if (replyStatus === 'MANUAL_ONLY') {
    return 'badge inline-flex h-5.5 shrink-0 items-center rounded-md bg-warning/12 px-2 text-xs font-medium whitespace-nowrap text-warning-foreground dark:bg-warning/18';
  }
  if (replyStatus === 'NOT_REQUIRED') {
    return 'badge inline-flex h-5.5 shrink-0 items-center rounded-md bg-secondary px-2 text-xs font-medium whitespace-nowrap text-secondary-foreground';
  }
  return 'badge inline-flex h-5.5 shrink-0 items-center rounded-md bg-primary/10 px-2 text-xs font-medium whitespace-nowrap text-primary dark:bg-primary/18';
}

function itemTimestampMs(item: TimelineItem): number {
  if (!item.occurredAt) return Number.NaN;
  return Date.parse(item.occurredAt);
}

function matchesReplacedOutgoing(item: TimelineItem, live: TimelineItem[]): boolean {
  if (
    !item.id.startsWith('out:') &&
    !item.id.startsWith('retry:') &&
    !item.id.startsWith('followup:')
  ) {
    return false;
  }
  const ms = itemTimestampMs(item);
  return live.some(candidate => {
    if (candidate.direction !== 'OUTGOING' || candidate.text !== item.text) return false;
    const liveMs = itemTimestampMs(candidate);
    return Number.isFinite(ms) && Number.isFinite(liveMs) && Math.abs(ms - liveMs) < 5_000;
  });
}

export function mergeWithLiveProjection(prior: TimelineItem[], live: TimelineItem[]): TimelineItem[] {
  if (live.length === 0) return prior;
  const liveIds = new Set(live.map(item => item.id));
  const firstOverlap = prior.findIndex(item => liveIds.has(item.id));
  const liveTimes = live.map(itemTimestampMs).filter(t => Number.isFinite(t));
  const liveMinMs = liveTimes.length > 0 ? Math.min(...liveTimes) : Number.POSITIVE_INFINITY;
  const olderSlice = firstOverlap >= 0 ? prior.slice(0, firstOverlap) : prior;
  const retainedOlder = olderSlice.filter(item => {
    if (liveIds.has(item.id)) return false;
    if (matchesReplacedOutgoing(item, live)) return false;
    const ms = itemTimestampMs(item);
    if (Number.isFinite(liveMinMs) && Number.isFinite(ms) && ms >= liveMinMs) {
      return false;
    }
    return true;
  });
  return [...retainedOlder, ...live];
}

function merge(prior: TimelineItem[], next: TimelineItem[]) {
  const incoming = new Map(next.map(item => [item.id, item]));
  const retained = prior.map(item => incoming.get(item.id) ?? item);
  const seen = new Set(prior.map(item => item.id));
  return [...retained, ...next.filter(item => !seen.has(item.id))];
}

function MessageView({ eventId, outgoing }: { eventId: string; outgoing: boolean }) {
  const [opening, setOpening] = useState(false);
  const [feedback, setFeedback] = useState('');
  const pending = useRef(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function open() {
    if (pending.current) return;
    pending.current = true;
    setOpening(true);
    setFeedback('');
    try {
      const result = await request<{ opened: boolean; located: boolean }>({
        command: 'openTarget',
        eventId,
        visible: true,
      });
      if (result?.opened !== true || typeof result.located !== 'boolean') {
        throw Error('VISIBLE_MESSAGE_NOT_OPENED');
      }
      if (alive.current) {
        setFeedback(
          result.located
            ? '已在受控窗口定位该条消息'
            : '已在受控窗口打开会话，但未能自动定位到该条消息，请手动核对',
        );
      }
    } catch (error) {
      if (alive.current) setFeedback(reasons[String(error)] ?? '未能打开对应消息');
    } finally {
      pending.current = false;
      if (alive.current) setOpening(false);
    }
  }

  return (
    <div className="message-view flex flex-wrap items-center gap-2 pt-0.5">
      <button
        type="button"
        aria-label="查看这条消息"
        disabled={opening}
        onClick={event => {
          event.stopPropagation();
          void open();
        }}
        className={cn(
          'inline-flex h-6 shrink-0 cursor-pointer items-center justify-center rounded-md border px-2 text-[11px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-55',
          outgoing
            ? 'border-white/25 bg-white/12 text-primary-foreground hover:bg-white/20'
            : 'border-input bg-background/85 text-foreground hover:bg-accent dark:bg-input/32',
        )}
      >
        {opening ? '正在打开…' : '查看这条消息'}
      </button>
      {feedback && (
        <small
          role="status"
          className={cn('text-[11px]', outgoing ? 'text-primary-foreground/85' : 'text-muted-foreground')}
        >
          {feedback}
        </small>
      )}
    </div>
  );
}

export function DirectMessageChat(props: ReplyViewProps & { thread: Thread }) {
  const {
    thread,
    detailElement,
    busy,
    readOnly,
    text,
    setText,
    setNotice,
    accountLabel,
    accountPlatform,
    inspectorOpen,
    onToggleInspector,
  } = props;

  const group =
    thread.groupKey ??
    JSON.stringify([thread.event.payload.accountId, thread.event.payload.conversationId]);
  const revision = `${group}:${thread.timeline?.projectionRevision ?? ''}:${thread.frozen}:${thread.verification?.verified ?? ''}`;
  const seeded = useRef(revision);
  const prevGroupRef = useRef(group);
  const expandedOlderRef = useRef(false);
  const stickToBottomRef = useRef(true);
  const [timeline, setTimeline] = useState<Timeline | null>(thread.timeline ?? null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [headerFeedback, setHeaderFeedback] = useState('');
  const [openingTarget, setOpeningTarget] = useState(false);
  const [quoteUndo, setQuoteUndo] = useState<{
    roundKey: string;
    expectedText: string;
    previousText: string;
  } | null>(null);
  const stream = useRef<HTMLDivElement>(null);
  const current = useRef({ group, revision });
  current.current = { group, revision };
  const restoreScroll = useRef<{ anchorId: string | null; anchorTop: number; fallbackFromBottom: number | null } | null>(null);
  const loadedGroup = useRef(group);

  const liveTimeline = thread.timeline ?? null;
  const visible = prevGroupRef.current === group ? (timeline ?? liveTimeline) : liveTimeline;
  const visibleItems = visible?.items ?? [];

  useEffect(() => {
    const groupChanged = prevGroupRef.current !== group;
    prevGroupRef.current = group;
    seeded.current = revision;
    if (groupChanged) {
      expandedOlderRef.current = false;
      stickToBottomRef.current = true;
      setTimeline(liveTimeline);
      setLoadError('');
      setHeaderFeedback('');
      setQuoteUndo(null);
      return;
    }
    setTimeline(prev => {
      if (!liveTimeline) return expandedOlderRef.current ? prev : null;
      if (!expandedOlderRef.current || !prev) return liveTimeline;
      return {
        items: mergeWithLiveProjection(prev.items, liveTimeline.items),
        pageSize: liveTimeline.pageSize,
        hasMore: prev.hasMore,
        before: prev.before,
        projectionRevision: liveTimeline.projectionRevision,
      };
    });
  }, [group, revision, liveTimeline]);

  useLayoutEffect(() => {
    const element = stream.current;
    if (!element) return;
    if (restoreScroll.current !== null) {
      const pending = restoreScroll.current;
      restoreScroll.current = null;
      if (pending.anchorId) {
        const nodes = element.querySelectorAll<HTMLElement>('[data-msg-id]');
        let matched: HTMLElement | null = null;
        for (const node of nodes) {
          if (node.dataset.msgId === pending.anchorId) {
            matched = node;
            break;
          }
        }
        if (matched) {
          const delta =
            matched.getBoundingClientRect().top -
            element.getBoundingClientRect().top -
            pending.anchorTop;
          element.scrollTop = Math.max(0, element.scrollTop + delta);
          return;
        }
      }
      if (pending.fallbackFromBottom !== null) {
        element.scrollTop = Math.max(0, element.scrollHeight - pending.fallbackFromBottom);
      }
      return;
    }
    const groupChanged = loadedGroup.current !== group;
    if (groupChanged) {
      loadedGroup.current = group;
      stickToBottomRef.current = true;
    }
    if (groupChanged || stickToBottomRef.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [group, visibleItems.length]);

  async function loadOlder() {
    if (loading || !visible?.before) return;
    const expectedGroup = current.current.group;
    const before = visible.before;
    const element = stream.current;
    let anchorId: string | null = null;
    let anchorTop = 0;
    if (element) {
      const containerTop = element.getBoundingClientRect().top;
      const nodes = element.querySelectorAll<HTMLElement>('[data-msg-id]');
      for (const node of nodes) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom > containerTop) {
          anchorId = node.dataset.msgId ?? null;
          anchorTop = rect.top - containerTop;
          break;
        }
      }
    }
    const fallbackFromBottom = element ? element.scrollHeight - element.scrollTop : null;
    setLoading(true);
    setLoadError('');
    try {
      const next = await request<Thread>({
        command: 'getThread',
        eventId: thread.event.id,
        timelineBefore: before,
      });
      if (current.current.group !== expectedGroup) {
        return;
      }
      const nextTimeline = next.timeline;
      if (!nextTimeline) return;
      expandedOlderRef.current = true;
      restoreScroll.current = { anchorId, anchorTop, fallbackFromBottom };
      setTimeline(prev => ({
        items: merge(nextTimeline.items, prev?.items ?? []),
        pageSize: nextTimeline.pageSize,
        hasMore: nextTimeline.hasMore,
        before: nextTimeline.before,
        projectionRevision: nextTimeline.projectionRevision,
      }));
    } catch (error) {
      setLoadError(reasons[String(error)] ?? '未能加载更早消息');
    } finally {
      setLoading(false);
    }
  }

  async function openOriginalConversation() {
    if (openingTarget) return;
    setOpeningTarget(true);
    setHeaderFeedback('');
    try {
      const res = await request<{ opened: boolean; located: boolean }>({
        command: 'openTarget',
        eventId: thread.event.id,
        visible: true,
      });
      if (res?.opened !== true || typeof res.located !== 'boolean') {
        throw Error('VISIBLE_MESSAGE_NOT_OPENED');
      }
      setHeaderFeedback(
        res.located
          ? '已在受控窗口定位当前会话'
          : '已在受控窗口打开会话，但未能自动定位，请手动核对',
      );
    } catch (error) {
      setHeaderFeedback(reasons[String(error)] ?? '未能打开原会话页');
    } finally {
      setOpeningTarget(false);
    }
  }

  const title = thread.event.payload.actorName || thread.event.payload.conversationId || '私信客户';
  const effectiveStatus = thread.replyStatus ?? thread.conversationReplyStatus ?? 'WAITING';
  const avatarKey = resolveCustomerAvatarKey({
    avatarKey: thread.avatarKey,
    targetKey: thread.targetKey,
    payload: thread.event.payload,
  });
  const canQuoteToDraft = !readOnly && !busy && !(thread.intent && !canContinueReply(thread));
  const activeQuoteUndo =
    quoteUndo &&
    !readOnly &&
    !busy &&
    quoteUndo.roundKey === group &&
    quoteUndo.expectedText === text
      ? quoteUndo
      : null;
  const lastIsDifferentCurrent =
    visibleItems.length > 0 &&
    visibleItems[visibleItems.length - 1]?.eventId !== thread.event.id &&
    thread.replyStatus === 'MANUAL_ONLY';

  return (
    <section
      ref={detailElement}
      className="dm-chat flex min-h-0 flex-1 flex-col bg-background"
    >
      <header className="shrink-0 border-b border-border bg-card/85 px-5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="relative inline-flex shrink-0">
              <CachedAvatar
                role="CUSTOMER"
                avatarKey={avatarKey}
                accountRef={thread.event.payload.accountId}
                fallbackText={avatarInitial(title, '客')}
                alt={title}
                className="size-10 rounded-xl text-sm font-semibold ring-1 ring-black/8 dark:ring-white/12"
                fallbackClassName={avatarTone(title)}
              />
              {accountPlatform && (
                <span className="absolute -right-1 -bottom-1 rounded-[6px] bg-card p-[1.5px] shadow-xs ring-1 ring-black/5 dark:ring-white/10">
                  <PlatformMedallion platform={accountPlatform} size="xs" />
                </span>
              )}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate font-heading text-[15px] font-semibold text-foreground">
                  {title}
                </h2>
                <span className={headerBadgeClass(effectiveStatus)}>
                  {replyStatusLabel(effectiveStatus)}
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11.5px] text-muted-foreground">
                <span>私信会话</span>
                {accountLabel && <span>· 接待账号：{accountLabel}</span>}
                {thread.event.payload.occurredAt && (
                  <span className="tabular-nums">
                    · 最近来信 {time(thread.event.payload.occurredAt)}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() =>
                setHeaderFeedback('跟进提醒待接入，可在右侧「客户与订单」先打本地标签')
              }
              className="inline-flex h-7.5 cursor-pointer items-center gap-1 rounded-lg border border-input bg-card px-2.5 text-xs font-medium text-foreground shadow-xs/5 transition-colors hover:bg-accent"
            >
              <BookmarkPlusIcon className="size-3.5 text-muted-foreground" />
              <span>标记跟进</span>
            </button>
            <button
              type="button"
              disabled={openingTarget}
              onClick={() => void openOriginalConversation()}
              className="inline-flex h-7.5 cursor-pointer items-center gap-1 rounded-lg border border-input bg-card px-2.5 text-xs font-medium text-foreground shadow-xs/5 transition-colors hover:bg-accent disabled:opacity-55"
            >
              <ExternalLinkIcon className="size-3.5 text-muted-foreground" />
              <span>{openingTarget ? '打开中…' : '查看原页'}</span>
            </button>
            {onToggleInspector && (
              <button
                type="button"
                onClick={onToggleInspector}
                aria-label="切换右侧详情栏"
                title={inspectorOpen ? '收起会话上下文' : '展开会话上下文'}
                className={cn(
                  'inline-flex size-7.5 cursor-pointer items-center justify-center rounded-lg border transition-colors',
                  inspectorOpen
                    ? 'border-primary/40 bg-primary/10 text-primary'
                    : 'border-input bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                <PanelRightIcon className="size-4" />
              </button>
            )}
          </div>
        </div>
        {headerFeedback && (
          <p role="status" className="mt-2 text-[11.5px] text-muted-foreground">
            {headerFeedback}
          </p>
        )}
      </header>

      <div
        ref={stream}
        role="log"
        aria-label="私信消息流"
        onScroll={event => {
          const el = event.currentTarget;
          stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
        className="dm-history min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 py-4"
      >
        {visible?.hasMore && (
          <div className="flex justify-center pb-1">
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadOlder()}
              className="inline-flex h-7.5 cursor-pointer items-center justify-center rounded-lg border border-input bg-card px-3 text-xs font-medium text-foreground shadow-xs/5 transition-colors hover:bg-accent disabled:opacity-55"
            >
              {loading ? '正在读取更早消息' : '加载更早消息'}
            </button>
          </div>
        )}
        {loadError && (
          <p role="alert" className="text-center text-xs text-destructive-foreground">
            {loadError}
          </p>
        )}

        {!visible && (
          <div className="rounded-xl border border-dashed border-border/80 bg-card/60 px-4 py-8 text-center text-xs text-muted-foreground">
            正在读取会话消息…
          </div>
        )}

        {visible && visibleItems.length === 0 && (
          <div className="rounded-xl border border-dashed border-border/80 bg-card/60 px-4 py-8 text-center text-xs text-muted-foreground">
            当前会话暂无可显示的消息记录。
          </div>
        )}

        {visibleItems.map(message => {
          const outgoing = message.direction === 'OUTGOING';
          const share = validShare(message.share);
          const hasAttachment = Boolean(message.attachments?.length);
          const excerpt = (message.displayText ?? message.text).trim().slice(0, 32);

          return (
            <article
              key={message.id}
              data-msg-id={message.id}
              className={cn(
                'chat-message flex items-start gap-2.5',
                outgoing ? 'outgoing flex-row-reverse' : 'incoming flex-row',
              )}
            >
              {outgoing ? (
                <span
                  aria-hidden="true"
                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary text-[11px] font-semibold text-primary-foreground shadow-xs"
                >
                  我
                </span>
              ) : (
                <CachedAvatar
                  role="CUSTOMER"
                  avatarKey={avatarKey}
                  accountRef={thread.event.payload.accountId}
                  fallbackText={avatarInitial(title, '客')}
                  alt={title}
                  className="size-7 shrink-0 rounded-lg text-[11px] font-semibold ring-1 ring-black/8 dark:ring-white/12"
                  fallbackClassName={avatarTone(title)}
                />
              )}

              <div
                className={cn(
                  'max-w-[min(560px,82%)] space-y-1.5 rounded-2xl px-3.5 py-2.5 text-[13.5px] leading-relaxed shadow-xs/5',
                  outgoing
                    ? 'rounded-tr-sm bg-primary text-primary-foreground'
                    : 'rounded-tl-sm border border-border/85 bg-card text-foreground',
                )}
              >
                {(!!message.displayText || !hasAttachment || !isMediaPlaceholder(message.text)) && (
                  <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                    <MessageText text={message.displayText ?? message.text} />
                  </div>
                )}
                {share && <ShareLink share={share} />}
                {hasAttachment && (
                  <MessageAttachments
                    allowRefresh={true}
                    message={{ eventId: message.eventId, attachments: message.attachments }}
                  />
                )}
                <MessageView eventId={message.eventId} outgoing={outgoing} />

                <div
                  className={cn(
                    'flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[10.5px] tabular-nums',
                    outgoing ? 'text-primary-foreground/75' : 'text-muted-foreground',
                  )}
                >
                  <span className="inline-flex items-center gap-1">
                    {message.occurredAt ? time(message.occurredAt) : '刚刚'}
                    {outgoing && (
                      <>
                        <CheckCheckIcon className="size-3" />
                        <span>{message.origin === 'CONFIRMED' ? '已核实' : '已发送'}</span>
                      </>
                    )}
                  </span>

                  {!outgoing && excerpt && (
                    <span className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={!canQuoteToDraft}
                        onClick={() => {
                          if (!canQuoteToDraft) return;
                          const quoted = `回复「${excerpt}」：`;
                          const nextText = !text
                            ? quoted
                            : /[\r\n]$/u.test(text)
                              ? `${text}${quoted}`
                              : `${text}\n${quoted}`;
                          setQuoteUndo({
                            roundKey: group,
                            expectedText: nextText,
                            previousText: text,
                          });
                          setText(nextText);
                        }}
                        className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-[10.5px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
                      >
                        <QuoteIcon className="size-2.5" />
                        引用
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setNotice('请前往「知识与话术 → 风格样本」统一收录高赞回复样本')
                        }
                        className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-[10.5px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                      >
                        <SparklesIcon className="size-2.5" />
                        收入样本
                      </button>
                    </span>
                  )}
                </div>
              </div>
            </article>
          );
        })}
      </div>

      {(thread.replyStatus === 'MANUAL_ONLY' || lastIsDifferentCurrent) && (
        <div className="shrink-0 border-t border-warning/25 bg-warning/8 px-5 py-2 text-xs text-warning-foreground">
          <strong>当前查看消息：</strong>
          <span>{thread.event.payload.text}</span>
        </div>
      )}

      <div className="shrink-0 border-t border-border bg-card/80 px-5 py-3.5">
        {activeQuoteUndo && (
          <div
            role="status"
            className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/45 px-3 py-1.5 text-[11.5px] text-muted-foreground"
          >
            <span>已将对方消息引用追加至草稿末尾</span>
            <button
              type="button"
              onClick={() => {
                const saved = activeQuoteUndo;
                setQuoteUndo(null);
                setText(saved.previousText);
              }}
              className="cursor-pointer font-medium text-primary hover:underline"
            >
              撤销引用
            </button>
          </div>
        )}
        <ReplyComposer {...props} thread={thread} />
      </div>
    </section>
  );
}
