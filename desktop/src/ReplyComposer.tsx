import { useEffect, useRef, useState } from 'react';
import { BookOpenIcon, EraserIcon, PlusIcon, RefreshCwIcon, RotateCcwIcon, SearchIcon, SparklesIcon } from 'lucide-react';
import { desktopInfo, request, reasons, type Thread } from './api';
import { time } from './presentation';
import {
  completedReply,
  submittedReplyText,
  hasReplyHistory,
  canContinueReply,
} from './reply-editor-draft';
import { replyResultPresentation } from './reply-result-presentation';
import type { ReplyViewProps } from './reply-view-types';
import { cn } from './lib/utils';

const draftOrigins = new Map([
  ['HUMAN_TYPED', '人工输入'],
  ['AI_ASSISTED_APPROVED', '已引用 AI 建议'],
  ['MCP_ASSISTED', '本机助手编辑'],
  ['AUTO_POLICY', '自动策略草稿'],
]);

const suggestionMessages: Record<string, string> = {
  DM_CONTENT_UNVERIFIED: '此消息包含尚未核验的媒体或分享内容，暂不能生成 AI 建议',
  SUGGESTION_ALREADY_SUBMITTED: '此条已提交，可对新的文字留言生成建议',
  MODEL_OUTSIDE_GRANT: '当前回复策略未覆盖这条消息，暂不能生成 AI 建议',
  MODEL_GRANT_EXHAUSTED: '模型额度已用尽，暂不能生成 AI 建议',
  MODEL_KEY_REQUIRED: '模型 Key 尚未就绪，暂不能生成 AI 建议',
  SUGGESTION_BUSY: '正在处理当前操作，请稍候生成 AI 建议',
  REAL_MODEL_AUTHORIZATION_REQUIRED: '尚无覆盖此消息的模型许可，暂不能生成 AI 建议',
  MODEL_ALREADY_PENDING: '正在生成 AI 建议，请稍候',
  LOGIN_RECOVERY_IN_PROGRESS: '专属浏览器正由本人操作，AI 建议暂不可用',
};

const QUICK_PHRASES = ['您好，马上帮您核实一下', '感谢支持，已帮您备注优先处理'];

interface ModalKnowledgeEntry {
  id: string;
  title: string;
  topic: string;
  text: string;
  state: string;
  aliases?: string[];
}

export function ReplyComposer(props: ReplyViewProps & { thread: Thread }) {
  const {
    thread,
    status,
    busy,
    act,
    openDialog,
    setNotice,
    readOnly,
    localDraft,
    saving,
    dirty,
    error,
    notice,
    text,
    suggestionId,
    setText,
    setSuggestionId,
    refreshThread,
    block,
    send,
    sendCurrentText,
    onToggleInspector,
    onOpenKnowledgeTab,
    inModalDialog = false,
  } = props;

  const [modalKbOpen, setModalKbOpen] = useState(false);
  const [modalKbQuery, setModalKbQuery] = useState('');
  const [modalKbItems, setModalKbItems] = useState<ModalKnowledgeEntry[]>([]);
  const [modalKbLoading, setModalKbLoading] = useState(false);
  const [modalKbError, setModalKbError] = useState('');
  const [modalKbAttempted, setModalKbAttempted] = useState(false);
  const modalKbSeq = useRef(0);
  const kbAccountKey = thread.event.payload.accountId ?? status.account?.id ?? '';

  useEffect(() => {
    modalKbSeq.current += 1;
    setModalKbLoading(false);
    setModalKbItems([]);
    setModalKbError('');
    setModalKbAttempted(false);
  }, [kbAccountKey]);

  async function loadModalKnowledge() {
    const seq = ++modalKbSeq.current;
    setModalKbLoading(true);
    setModalKbError('');
    setModalKbAttempted(true);
    try {
      const info = await desktopInfo();
      if (modalKbSeq.current !== seq) return;
      if (info.features?.replyKnowledge !== true) {
        setModalKbError('当前本地内核暂未开启知识库检索能力，请先更新后重试');
        return;
      }
      const data = await request<{ knowledge?: ModalKnowledgeEntry[] }>({
        command: 'replyKnowledge',
        action: 'overview',
      });
      if (modalKbSeq.current !== seq) return;
      setModalKbItems(Array.isArray(data?.knowledge) ? data.knowledge : []);
    } catch {
      if (modalKbSeq.current === seq) {
        setModalKbError('知识库暂未就绪，可点右侧刷新按钮重试');
      }
    } finally {
      if (modalKbSeq.current === seq) setModalKbLoading(false);
    }
  }

  const completed = completedReply(thread);
  const submitted = hasReplyHistory(thread);
  const canFollowup = canContinueReply(thread);
  const hasHumanOwnership =
    thread.ownership.isMine && thread.ownership.lease_expires_at > Date.now();
  const quoteDisabled = readOnly || !!busy || !!thread.intent || !hasHumanOwnership;
  const quoteReason = busy
    ? '正在处理当前操作，请稍候引用'
    : readOnly
      ? '当前账号或视图只读，暂不能引用到编辑器'
      : thread.intent
        ? '当前回复已进入发送流程，不能覆写草稿'
        : !hasHumanOwnership
          ? '当前尚未获取本条会话的编辑权，请稍候重试'
          : '';

  const suggestionReason = busy
    ? 'SUGGESTION_BUSY'
    : readOnly || status.mode === 'OBSERVE'
      ? 'READ_ONLY'
      : thread.suggestionEligibility
        ? thread.suggestionEligibility.eligible
          ? null
          : thread.suggestionEligibility.reason ?? 'SUGGESTION_DISABLED'
        : submitted && !canFollowup
          ? 'SUGGESTION_ALREADY_SUBMITTED'
          : !status.keyPresent
            ? 'MODEL_KEY_REQUIRED'
            : !status.modelAuthorized
              ? 'REAL_MODEL_AUTHORIZATION_REQUIRED'
              : null;

  const turn = thread.followup?.latestTurn;
  const result = replyResultPresentation(thread, send);
  const replied = result.state === 'CONFIRMED';
  const confirmedAt = replied
    ? turn
      ? turn.verifiedAt
      : thread.verification?.checked_at ?? thread.receipt?.verified_at ?? null
    : null;

  const charCount = [...text].length;
  const sendingNow = busy === '发送中';
  const generatingNow = busy === '生成 AI 建议';
  const undoRoundKey = [
    thread.event.id,
    Number(submitted),
    turn?.commandId ?? '',
    thread.intent?.id ?? '',
  ].join(':');

  const [undoState, setUndoState] = useState<{
    kind: 'clear' | 'quote';
    roundKey: string;
    expectedText: string;
    previousText: string;
    previousSuggestionId: string | null;
  } | null>(null);

  useEffect(() => {
    setUndoState(current => {
      if (!current) return null;
      if (
        readOnly ||
        !!busy ||
        current.roundKey !== undoRoundKey ||
        current.expectedText !== text
      ) {
        return null;
      }
      return current;
    });
  }, [undoRoundKey, text, readOnly, busy]);

  const activeUndo =
    undoState &&
    !readOnly &&
    !busy &&
    undoState.roundKey === undoRoundKey &&
    undoState.expectedText === text
      ? undoState
      : null;

  const keyAlreadyExplained =
    suggestionReason === 'MODEL_KEY_REQUIRED' ||
    suggestionReason === 'REAL_MODEL_AUTHORIZATION_REQUIRED';

  const sendBlocked =
    readOnly ||
    Boolean(block) ||
    Boolean(busy) ||
    !text.trim() ||
    charCount > 500 ||
    (Boolean(thread.intent) && !canFollowup);

  const submittedText = submittedReplyText(thread);
  const editorActionsDisabled = readOnly || !!busy || (!!thread.intent && !canFollowup);
  const needsDmTakeover =
    thread.event.payload.channel === 'DIRECT_MESSAGE' &&
    !hasHumanOwnership &&
    !readOnly &&
    canFollowup &&
    !completed &&
    status.configuredMode === 'LIMITED_AUTO';
  const originLabel = thread.draft ? draftOrigins.get(thread.draft.origin) : null;
  const activeModalKb = modalKbItems.filter(item => item.state === 'ACTIVE');
  const modalKbPool = activeModalKb.length > 0 ? activeModalKb : modalKbItems;
  const modalKbNeedle = modalKbQuery.trim().toLowerCase();
  const visibleModalKb = modalKbNeedle
    ? modalKbPool
        .filter(item =>
          [item.title, item.topic, item.text, ...(item.aliases ?? [])]
            .join(' ')
            .toLowerCase()
            .includes(modalKbNeedle),
        )
        .slice(0, 8)
    : modalKbPool.slice(0, 8);

  function insertPhrase(phrase: string) {
    if (editorActionsDisabled) return;
    setUndoState(null);
    const trimmed = text.trimEnd();
    setText(trimmed ? `${trimmed} ${phrase}` : phrase);
  }

  return (
    <div className="reply-composer space-y-3">
      {!submitted && thread.suggestions.length > 0 && (
        <section className="ai-suggestions space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
              <SparklesIcon className="size-3.5 text-primary" />
              AI 回复建议（{thread.suggestions.length}）
            </span>
            <span className="text-[11px] text-muted-foreground">
              需人工确认引用并审核后才会发送
            </span>
          </div>
          <div className="space-y-2">
            {thread.suggestions.map(s => (
              <div
                key={s.id}
                className="rounded-xl border border-border/85 border-l-2 border-l-primary bg-card px-3.5 py-2.5 shadow-xs/5"
              >
                <p className="text-[13px] leading-relaxed text-foreground whitespace-pre-wrap">
                  {s.text}
                </p>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span className="font-mono">模型：{s.model}</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={quoteDisabled}
                      title={quoteReason || undefined}
                      onClick={() => {
                        if (text !== s.text) {
                          setUndoState({
                            kind: 'quote',
                            roundKey: undoRoundKey,
                            expectedText: s.text,
                            previousText: text,
                            previousSuggestionId: suggestionId ?? null,
                          });
                        } else {
                          setUndoState(null);
                        }
                        setText(s.text);
                        setSuggestionId(s.id);
                      }}
                      className={cn(
                        'inline-flex h-6.5 cursor-pointer items-center justify-center rounded-md border border-input bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors',
                        quoteDisabled ? 'pointer-events-none opacity-50' : 'hover:bg-accent',
                      )}
                    >
                      引用到编辑器
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="editor-card rounded-xl border border-border/85 bg-card p-3 shadow-xs/5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <strong className="font-semibold text-foreground">人工回复草稿</strong>
            {thread.draft && thread.draft.version > 0 && (
              <span className="text-[11px] text-muted-foreground">
                版本 {thread.draft.version}
                {originLabel ? ` · ${originLabel}` : ''}
              </span>
            )}
            {(!thread.draft || thread.draft.version === 0) && originLabel && (
              <span className="text-[11px] text-muted-foreground">· {originLabel}</span>
            )}
            {saving && (
              <span role="status" className="text-[11px] font-medium text-primary">
                正在保存…
              </span>
            )}
            {!saving && dirty && (
              <span className="text-[11px] text-muted-foreground">草稿待同步</span>
            )}
            {!saving && !dirty && localDraft && text.trim() && (
              <span className="text-[11px] text-muted-foreground">已保留本地草稿</span>
            )}
          </div>

          <small className="text-[11px] tabular-nums text-muted-foreground">
            <span
              className={
                charCount > 500
                  ? 'font-semibold text-destructive-foreground'
                  : charCount > 450
                    ? 'font-medium text-warning-foreground'
                    : undefined
              }
            >
              {charCount}/500 字
            </span>
          </small>
        </div>

        {needsDmTakeover && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/35 bg-warning/8 px-2.5 py-2 text-[11.5px]">
            <span className="text-foreground">
              当前处于规则自动回复模式，需先接管本条私信才能编辑并发送人工回复
            </span>
            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={() => void act('接管回复', openDialog)}
              className="inline-flex h-6.5 shrink-0 cursor-pointer items-center rounded-md border border-primary/40 bg-primary px-2.5 text-[11px] font-medium text-primary-foreground shadow-xs transition-colors hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
            >
              {busy === '接管回复' ? '正在接管…' : '接管回复'}
            </button>
          </div>
        )}

        <div className="mb-2 flex flex-wrap items-center gap-1.5 border-b border-border/60 pb-2">
          {(inModalDialog || onOpenKnowledgeTab || onToggleInspector) && (
            <button
              type="button"
              onClick={() => {
                if (inModalDialog) {
                  setModalKbOpen(prev => {
                    const next = !prev;
                    if (next && !modalKbAttempted && !modalKbLoading) {
                      void loadModalKnowledge();
                    }
                    return next;
                  });
                  return;
                }
                if (onOpenKnowledgeTab) onOpenKnowledgeTab();
                else onToggleInspector?.();
              }}
              className={cn(
                'inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors',
                inModalDialog && modalKbOpen
                  ? 'border-primary/45 bg-primary/10 text-primary'
                  : 'border-input bg-background text-foreground hover:bg-accent',
              )}
            >
              <BookOpenIcon className="size-3 text-primary" />
              <span>引知识</span>
            </button>
          )}
          {QUICK_PHRASES.map(phrase => (
            <button
              key={phrase}
              type="button"
              disabled={editorActionsDisabled}
              onClick={() => insertPhrase(phrase)}
              className="inline-flex h-6.5 cursor-pointer items-center rounded-md border border-border/80 bg-muted/45 px-2 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
            >
              {phrase}
            </button>
          ))}
          <button
            type="button"
            disabled={generatingNow || Boolean(suggestionReason)}
            title={
              suggestionReason
                ? suggestionMessages[suggestionReason] ?? '当前暂不可生成 AI 建议'
                : '根据当前上下文生成 AI 建议'
            }
            onClick={() =>
              void act('生成 AI 建议', async () => {
                await request({
                  command: 'generateSuggestion',
                  eventId: thread.event.id,
                  draftVersion: thread.draft?.version ?? 0,
                });
                await refreshThread();
                setNotice('已生成新的 AI 建议，可审阅后引用。');
              })
            }
            className={cn(
              'inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-md border border-primary/35 bg-primary/8 px-2.5 text-[11px] font-medium text-primary transition-colors',
              generatingNow || Boolean(suggestionReason)
                ? 'pointer-events-none opacity-50'
                : 'hover:bg-primary/14',
            )}
          >{generatingNow ? '正在生成…' : '生成 AI 建议'}</button>

          {text.length > 0 && (
            <button
              type="button"
              disabled={editorActionsDisabled}
              onClick={() => {
                setUndoState({
                  kind: 'clear',
                  roundKey: undoRoundKey,
                  expectedText: '',
                  previousText: text,
                  previousSuggestionId: suggestionId ?? null,
                });
                setText('');
                setSuggestionId(null);
              }}
              className="ml-auto inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-md border border-input bg-background px-2 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
            >
              <EraserIcon className="size-3" />
              <span>清空</span>
            </button>
          )}
          {activeUndo && (
            <span
              role="status"
              className="inline-flex items-center gap-1.5 rounded-md bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
            >
              <span>{activeUndo.kind === 'clear' ? '已清空草稿' : '已替换为 AI 建议'}</span>
              <button
                type="button"
                onClick={() => {
                  const saved = activeUndo;
                  setUndoState(null);
                  setText(saved.previousText);
                  setSuggestionId(saved.previousSuggestionId);
                }}
                className="inline-flex cursor-pointer items-center gap-0.5 font-medium text-primary hover:underline"
              >
                <RotateCcwIcon className="size-3" />
                撤销
              </button>
            </span>
          )}
        </div>

        {inModalDialog && modalKbOpen && (
          <div className="mb-2 rounded-lg border border-border/80 bg-muted/25 p-2.5 space-y-2">
            <div className="flex items-center gap-1.5">
              <div className="relative flex-1">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="search"
                  value={modalKbQuery}
                  onChange={e => setModalKbQuery(e.target.value)}
                  placeholder="在弹框内检索知识库并插入…"
                  aria-label="弹框内检索知识库"
                  className="h-7 w-full rounded-md border border-input bg-background pl-7 pr-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
                />
              </div>
              <button
                type="button"
                disabled={modalKbLoading}
                aria-label="刷新知识库"
                onClick={() => void loadModalKnowledge()}
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-input bg-card text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                <RefreshCwIcon className={cn('size-3', modalKbLoading && 'animate-spin')} />
              </button>
            </div>
            {modalKbError && (
              <p role="status" className="text-[11px] text-warning-foreground">
                {modalKbError}
              </p>
            )}
            {!modalKbLoading && !modalKbError && visibleModalKb.length === 0 && (
              <p className="text-[11px] text-muted-foreground">
                {modalKbNeedle ? '没有匹配的知识条目。' : '当前知识库为空。'}
              </p>
            )}
            {visibleModalKb.length > 0 && (
              <div className="max-h-40 space-y-1.5 overflow-y-auto pr-0.5">
                {visibleModalKb.map(entry => (
                  <div
                    key={entry.id}
                    className="flex items-start justify-between gap-2 rounded-md border border-border/75 bg-card px-2.5 py-1.5 text-[11px]"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-semibold text-foreground">{entry.title}</div>
                      <p className="line-clamp-2 text-muted-foreground">{entry.text}</p>
                    </div>
                    <button
                      type="button"
                      disabled={editorActionsDisabled}
                      onClick={() => {
                        insertPhrase(entry.text);
                        setNotice(`已插入知识「${entry.title}」。`);
                      }}
                      className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-0.5 rounded border border-input bg-background px-1.5 font-medium text-foreground hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
                    >
                      <PlusIcon className="size-3" />
                      插入
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <textarea
          rows={3}
          value={text}
          readOnly={readOnly}
          placeholder="输入人工审核后的完整回复…"
          aria-label="人工回复编辑框"
          onChange={e => {
            setUndoState(null);
            setText(e.target.value);
          }}
          onKeyDown={e => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !sendBlocked) {
              e.preventDefault();
              void act('发送中', sendCurrentText);
            }
          }}
          className="w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-[13.5px] leading-relaxed text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
        />

        {suggestionReason && (
          <p className="mt-1.5 text-[11.5px] text-muted-foreground">
            {suggestionMessages[suggestionReason] ??
              '此消息暂不能生成 AI 建议，请保留人稿稍后查看'}
          </p>
        )}

        {!submitted && !status.keyPresent && !keyAlreadyExplained && (
          <p className="hint mt-1.5 text-[11.5px] text-muted-foreground">
            未配置 Key，人工回复仍可直接发送。
          </p>
        )}
      </section>

      {result.state !== 'NONE' && (
        <div
          role="status"
          aria-label="发送结果"
          data-testid="reply-send-result"
          className={cn(
            'rounded-xl border px-3.5 py-2.5 text-xs',
            replied
              ? 'border-success/35 bg-success/8 text-success-foreground'
              : result.state === 'FAILED'
                ? 'border-destructive/35 bg-destructive/8 text-destructive-foreground'
                : 'border-warning/35 bg-warning/8 text-warning-foreground',
          )}
        >
          <strong>{result.title}</strong>
          {confirmedAt && (
            <span className="ml-2 text-[11px] opacity-85 tabular-nums">
              {`确认于 ${time(confirmedAt)}`}
            </span>
          )}
          {result.detail && (
            <p className="mt-1 leading-relaxed text-muted-foreground">{result.detail}</p>
          )}
          {submittedText && !turn && (
            <p className="mt-1 text-[11.5px] text-foreground/85">
              已提交全文：{submittedText}
            </p>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs font-medium text-destructive-foreground">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <p className="text-[11.5px] text-muted-foreground">
          {completed
            ? '本条已有确认送达记录'
            : block
              ? reasons[block] ?? block
              : '提交后由唯一发送引擎落盘并核对回执'}
        </p>
        <div className="flex shrink-0 items-center gap-2.5">
          <small className="text-[11px] text-muted-foreground">
            Ctrl+Enter 也可发送当前全文
          </small>
          <button
            type="button"
            className={cn(
              'inline-flex h-8.5 cursor-pointer items-center justify-center rounded-lg border px-4 text-xs font-semibold transition-colors border-primary bg-primary text-primary-foreground shadow-xs',
              sendBlocked ? 'pointer-events-none opacity-50' : 'hover:bg-primary/90',
            )}
            disabled={sendBlocked}
            onClick={() => void act('发送中', sendCurrentText)}
          >
            {sendingNow ? '正在发送…' : '发送'}
          </button>
        </div>
      </div>
    </div>
  );
}
