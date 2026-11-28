import { useState } from 'react';
import { ExternalLinkIcon, PanelRightIcon } from 'lucide-react';
import { request, reasons, sourceNames, type ReplyStatus } from './api';
import { time, replyStatusLabel } from './presentation';
import { ReplyComposer } from './ReplyComposer';
import { DirectMessageChat } from './DirectMessageChat';
import { CommentThreadContext } from './CommentThreadContext';
import { MessageText } from './MessageText';
import { BrandTile } from './components/BrandLogo';
import {
  CachedAvatar,
  avatarInitial,
  avatarTone,
  resolveCustomerAvatarKey,
} from './components/CachedAvatar';
import { completedReply, hasSubmittedReply, submittedReplyText } from './reply-editor-draft';
import { replyResultPresentation } from './reply-result-presentation';
import type { ReplyViewProps } from './reply-view-types';
import { cn } from './lib/utils';

function commentBadgeClass(replyStatus: ReplyStatus): string {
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

export function ReplyDetail(props: ReplyViewProps) {
  const {
    detailElement,
    dialogElement,
    thread,
    status,
    selected,
    act,
    openDialog,
    closeDialog,
    send,
    accountLabel,
    inspectorOpen,
    onToggleInspector,
  } = props;
  const [openingPage, setOpeningPage] = useState(false);
  const [pageFeedback, setPageFeedback] = useState('');

  if (thread?.event.payload.channel === 'DIRECT_MESSAGE') {
    return <DirectMessageChat {...props} thread={thread} />;
  }

  const hasAttempt = !!thread && hasSubmittedReply(thread);
  const unresolved = hasAttempt && !completedReply(thread);
  const replyAction = unresolved ? '查看回复详情' : '打开人工回复';
  const actorName = thread?.event.payload.actorName || '当前联系人';
  const submittedText = thread && hasAttempt ? submittedReplyText(thread) : null;
  const replyResult = thread ? replyResultPresentation(thread, send) : null;

  async function openCommentTarget() {
    if (!thread || openingPage) return;
    setOpeningPage(true);
    setPageFeedback('');
    try {
      const res = await request<{ opened: boolean; located: boolean }>({
        command: 'openTarget',
        eventId: thread.event.id,
        visible: true,
      });
      if (res?.opened !== true) throw Error('VISIBLE_MESSAGE_NOT_OPENED');
      setPageFeedback('已在受控窗口定位该条评论');
    } catch (error) {
      setPageFeedback(reasons[String(error)] ?? '未能定位原评论页');
    } finally {
      setOpeningPage(false);
    }
  }

  return (
    <section
      ref={detailElement}
      className="detail flex min-h-0 flex-1 flex-col overflow-y-auto bg-background p-6"
    >
      {!thread ? (
        <div className="empty-detail flex min-h-full flex-1 flex-col items-center justify-center rounded-2xl border border-dashed border-border/80 bg-card/55 px-6 py-14 text-center">
          <BrandTile size={48} className="mb-3 rounded-2xl shadow-sm" />
          <h2 className="font-heading text-base font-semibold text-foreground">
            {selected ? '正在读取会话详情' : '选择一条会话或评论'}
          </h2>
          <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-muted-foreground">
            {selected
              ? '请稍候，正在同步当前会话的历史消息与草稿状态。'
              : '点击左侧列表任意会话后，可在此查看完整上下文、调用知识检索与 AI 建议，并提交审核后的人工回复。'}
          </p>
        </div>
      ) : (
        <>
          <header className="detail-head mx-auto mb-5 w-full max-w-[780px] rounded-2xl border border-border/85 bg-card px-4 py-3.5 shadow-xs/5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <CachedAvatar
                  role="CUSTOMER"
                  avatarKey={resolveCustomerAvatarKey({
                    avatarKey: thread.avatarKey,
                    targetKey: thread.targetKey,
                    payload: thread.event.payload,
                  })}
                  accountRef={thread.event.payload.accountId}
                  fallbackText={avatarInitial(actorName)}
                  alt={actorName}
                  className="size-10 shrink-0 rounded-xl text-sm font-semibold ring-1 ring-black/8 dark:ring-white/12"
                  fallbackClassName={avatarTone(actorName)}
                />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="truncate font-heading text-[16px] font-semibold text-foreground">
                      {actorName}
                    </h2>
                    <span className={commentBadgeClass(thread.replyStatus)}>
                      {replyStatusLabel(thread.replyStatus)}
                    </span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>作品评论</span>
                    {accountLabel && <span>· 账号：{accountLabel}</span>}
                    <span className="tabular-nums">
                      · {time(thread.event.payload.occurredAt)}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={openingPage}
                  onClick={() => void openCommentTarget()}
                  className="inline-flex h-7.5 cursor-pointer items-center gap-1 rounded-lg border border-input bg-background px-2.5 text-xs font-medium text-foreground shadow-xs/5 transition-colors hover:bg-accent disabled:opacity-55"
                >
                  <ExternalLinkIcon className="size-3.5 text-muted-foreground" />
                  <span>{openingPage ? '定位中…' : '查看原页'}</span>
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
                        : 'border-input bg-background text-muted-foreground hover:bg-accent hover:text-foreground',
                    )}
                  >
                    <PanelRightIcon className="size-4" />
                  </button>
                )}
              </div>
            </div>
            {pageFeedback && (
              <p role="status" className="mt-2 text-xs text-muted-foreground">
                {pageFeedback}
              </p>
            )}
          </header>

          <details className="meta-details mx-auto mb-4 w-full max-w-[780px] rounded-xl border border-border/80 bg-card/70 px-4 py-2.5 text-xs">
            <summary className="cursor-pointer select-none font-medium text-muted-foreground hover:text-foreground">
              核对标识与来源信息
            </summary>
            <dl className="mt-2.5 grid grid-cols-[96px_1fr] gap-x-3 gap-y-1.5 border-t border-border/60 pt-2.5">
              <dt className="text-muted-foreground">本人账号</dt>
              <dd className="font-mono text-[11.5px] [overflow-wrap:anywhere]">
                {status.account?.identity ?? '未绑定'}
              </dd>
              <dt className="text-muted-foreground">对方账号</dt>
              <dd className="font-mono text-[11.5px] [overflow-wrap:anywhere]">
                {thread.event.payload.actorId ?? '未读取'}
              </dd>
              <dt className="text-muted-foreground">来源分类</dt>
              <dd>
                {sourceNames[thread.event.payload.discovery ?? ''] ?? '评论通知'}
                {thread.strong ? ' · 强上下文绑定' : ''}
              </dd>
              {thread.workUrl && (
                <>
                  <dt className="text-muted-foreground">作品链接</dt>
                  <dd className="font-mono text-[11.5px] [overflow-wrap:anywhere]">
                    {thread.workUrl}
                  </dd>
                </>
              )}
            </dl>
          </details>

          <article className="comment-card mx-auto mb-4 w-full max-w-[780px] rounded-2xl border border-border/85 bg-card px-5 py-4 shadow-xs/5">
            <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">
              当前评论内容
            </div>
            <div className="text-[14px] leading-relaxed text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">
              <MessageText text={thread.event.payload.text} />
            </div>
          </article>

          {thread.commentContext && (
            <div className="mx-auto mb-4 w-full max-w-[780px]">
              <CommentThreadContext thread={thread} choose={props.choose} />
            </div>
          )}

          {unresolved && (
            <div className="mx-auto mb-4 w-full max-w-[780px] rounded-xl border border-warning/35 bg-warning/8 px-4 py-3 text-xs text-foreground">
              <strong className="font-semibold text-warning-foreground">
                回复结果待确认
              </strong>
              {submittedText && (
                <div className="mt-1 font-semibold text-foreground">
                  {submittedText}
                </div>
              )}
              {replyResult?.detail && (
                <p className="mt-1 leading-relaxed text-muted-foreground">
                  {replyResult.detail}
                </p>
              )}
            </div>
          )}

          {!unresolved && hasAttempt && submittedText && (
            <div className="mx-auto mb-4 w-full max-w-[780px] rounded-xl border border-border/80 bg-card px-4 py-3 text-xs">
              <div className="font-semibold text-foreground">
                {submittedText}
              </div>
              {replyResult && replyResult.state !== 'NONE' && (
                <p className="mt-1 text-muted-foreground">
                  {replyResult.title}
                  {replyResult.detail ? ` · ${replyResult.detail}` : ''}
                </p>
              )}
            </div>
          )}

          {!thread.commentContext && thread.history.length > 0 && (
            <details className="history mx-auto mb-4 w-full max-w-[780px] rounded-xl border border-border/80 bg-card/70 px-4 py-3 text-xs">
              <summary className="cursor-pointer select-none font-medium text-muted-foreground transition-colors hover:text-foreground tabular-nums">
                历史对话记录 · {thread.history.length} 条
              </summary>
              <div className="mt-3 space-y-2">
                {thread.history.map((message, index) => (
                  <article
                    key={index}
                    className={cn(
                      'rounded-lg px-3 py-2 leading-relaxed',
                      message.direction === 'OUTGOING'
                        ? 'bg-primary/8 text-foreground'
                        : 'bg-muted/55 text-foreground',
                    )}
                  >
                    <span className="font-semibold">
                      {message.direction === 'OUTGOING' ? '我方：' : '对方：'}
                    </span>
                    <MessageText text={message.text} />
                  </article>
                ))}
              </div>
            </details>
          )}

          <div className="mx-auto flex w-full max-w-[780px] items-center justify-end gap-3 pt-1">
            <button
              type="button"
              className="primary inline-flex h-9 cursor-pointer items-center justify-center rounded-lg border border-primary bg-primary px-4 text-sm font-medium text-primary-foreground shadow-xs shadow-primary/20 transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
              onClick={() => void act(replyAction, openDialog)}
            >
              {replyAction}
            </button>
          </div>

          <dialog
            ref={dialogElement}
            className="human-dialog m-auto w-[min(760px,calc(100vw-48px))] max-h-[calc(100vh-48px)] overflow-y-auto rounded-2xl border border-border bg-card p-6 text-foreground shadow-2xl overscroll-contain backdrop:bg-black/55 backdrop:backdrop-blur-[2px] max-[1050px]:w-[calc(100vw-24px)] max-[1050px]:max-h-[calc(100vh-24px)] max-[1050px]:p-4"
            aria-label="人工回复对话框"
            onCancel={event => {
              event.preventDefault();
              void act('保存并关闭', closeDialog);
            }}
          >
            <div className="space-y-4">
              <div className="dialog-heading flex flex-wrap items-center justify-between gap-3 border-b border-border/80 pb-3">
                <h2 className="font-heading text-base font-semibold text-foreground">
                  回复 {thread.event.payload.actorName || '当前目标'}
                </h2>
                <button
                  type="button"
                  onClick={() => void act('保存并关闭', closeDialog)}
                  className="inline-flex h-7.5 cursor-pointer items-center justify-center rounded-lg border border-input bg-card px-3 text-xs font-medium text-foreground shadow-xs/5 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-input/32"
                >
                  关闭并保留草稿
                </button>
              </div>

              {submittedText && (
                <div className="rounded-xl border border-border/80 bg-muted/40 px-3.5 py-2.5 text-xs">
                  <strong>{submittedText}</strong>
                </div>
              )}

              <div className="rounded-xl border border-border/80 bg-muted/25 px-3.5 py-2.5 text-xs">
                <div className="font-medium text-foreground">
                  <MessageText text={thread.event.payload.text} />
                </div>
                <p className="mt-2 font-mono text-[11.5px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                  本人：{status.account?.identity} · 对方：{thread.event.payload.actorId}
                  <br />
                  作品：{thread.event.payload.videoId} · 当前评论：{thread.event.payload.commentId}
                  {thread.event.payload.rootCommentId && (
                    <> · 所属根评论：{thread.event.payload.rootCommentId}</>
                  )}
                </p>
              </div>

              {!thread.commentContext && thread.history.length > 0 && (
                <details className="rounded-xl border border-border/80 bg-muted/35 px-3.5 py-2.5 text-xs">
                  <summary className="cursor-pointer select-none font-medium text-muted-foreground transition-colors hover:text-foreground tabular-nums">
                    历史对话记录 · {thread.history.length} 条
                  </summary>
                  <div className="mt-2 space-y-1.5">
                    {thread.history.map((message, index) => (
                      <p key={index} className="leading-relaxed text-foreground">
                        {message.direction === 'OUTGOING' ? '我方：' : '对方：'}
                        <MessageText text={message.text} />
                      </p>
                    ))}
                  </div>
                </details>
              )}

              <ReplyComposer {...props} thread={thread} />
            </div>
          </dialog>
        </>
      )}
    </section>
  );
}
