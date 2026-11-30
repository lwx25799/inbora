import { useEffect, useRef, useState } from 'react';
import { ArrowUpDownIcon, SearchIcon, XIcon } from 'lucide-react';
import type { Inbox } from './api';
import { compactTime, time, replyStatusLabel } from './presentation';
import { MessageAttachments, isMediaPlaceholder } from './MessageAttachments';
import { validShare, sharedWorkLabel } from './ShareLink';
import { MessageText } from './MessageText';
import {
  CachedAvatar,
  avatarInitial,
  avatarTone,
  resolveCustomerAvatarKey,
} from './components/CachedAvatar';
import { cn } from './lib/utils';

type InboxFilter = 'ALL' | 'UNREAD' | 'PENDING' | 'MANUAL_ONLY' | 'CONFIRMED';

const STATUS_PILLS: { value: InboxFilter; label: string }[] = [
  { value: 'PENDING', label: '待处理' },
  { value: 'UNREAD', label: '未读' },
  { value: 'MANUAL_ONLY', label: '需人工' },
  { value: 'CONFIRMED', label: '已回复' },
  { value: 'ALL', label: '全部' },
];

const PRIORITY_RANK: Record<string, number> = {
  MANUAL_ONLY: 0,
  WAITING: 1,
  NOT_REQUIRED: 2,
  REPLIED: 3,
};

function statusBadgeClass(
  replyStatus: Inbox['items'][number]['replyStatus'],
  status: string,
): string {
  const isWarn =
    replyStatus === 'WAITING' && ['UNCERTAIN', 'MANUAL_REVIEW'].includes(status);
  if (isWarn) {
    return 'badge warn inline-flex h-5 shrink-0 items-center rounded-md bg-warning/14 px-1.5 text-[10.5px] font-medium whitespace-nowrap text-warning-foreground dark:bg-warning/20';
  }
  switch (replyStatus) {
    case 'REPLIED':
      return 'badge inline-flex h-5 shrink-0 items-center rounded-md bg-success/12 px-1.5 text-[10.5px] font-medium whitespace-nowrap text-success-foreground dark:bg-success/20';
    case 'MANUAL_ONLY':
      return 'badge inline-flex h-5 shrink-0 items-center rounded-md bg-warning/14 px-1.5 text-[10.5px] font-medium whitespace-nowrap text-warning-foreground dark:bg-warning/20';
    case 'WAITING':
      return 'badge inline-flex h-5 shrink-0 items-center rounded-md bg-info/12 px-1.5 text-[10.5px] font-medium whitespace-nowrap text-info-foreground dark:bg-info/20';
    default:
      return 'badge inline-flex h-5 shrink-0 items-center rounded-md bg-secondary px-1.5 text-[10.5px] font-medium whitespace-nowrap text-secondary-foreground';
  }
}

export function InboxList({
  inbox,
  accountRef,
  accountUnreadTotal,
  selected,
  selectedGroup,
  channel,
  setChannel,
  filter,
  setFilter,
  pageNumber,
  setPageNumber,
  choose,
  markRead,
  markingRead,
}: {
  inbox: Inbox;
  accountRef?: string | null;
  accountUnreadTotal?: number;
  selected: string | null;
  selectedGroup?: string;
  channel: 'ALL' | 'COMMENT_NOTIFICATION' | 'DIRECT_MESSAGE';
  setChannel: (channel: 'ALL' | 'COMMENT_NOTIFICATION' | 'DIRECT_MESSAGE') => void;
  filter: InboxFilter;
  setFilter: (filter: InboxFilter) => void;
  pageNumber: number;
  setPageNumber: (page: number) => void;
  choose: (id: string) => void;
  markRead: () => void;
  markingRead: boolean;
}) {
  const [confirmMarkRead, setConfirmMarkRead] = useState(false);
  const [query, setQuery] = useState('');
  const [sortMode, setSortMode] = useState<'latest' | 'priority'>('latest');
  const filterSelectRef = useRef<HTMLSelectElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const noAccountUnread = accountUnreadTotal === 0;

  useEffect(() => {
    setConfirmMarkRead(false);
  }, [channel, filter, pageNumber, inbox.total, inbox.unreadTotal, accountUnreadTotal, markingRead]);

  const trimmedQuery = query.trim().toLowerCase();
  const filteredItems = !trimmedQuery
    ? inbox.items
    : inbox.items.filter(item => {
        const share = validShare(item.share);
        const haystack = [
          item.author ?? '',
          item.displayText ?? '',
          item.preview,
          share ? `分享${sharedWorkLabel(share)} ${share.url}` : '',
          item.channel === 'DIRECT_MESSAGE' ? '私信' : '评论',
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(trimmedQuery);
      });

  const visibleItems =
    sortMode === 'latest'
      ? filteredItems
      : filteredItems
          .map((item, idx) => ({ item, idx }))
          .sort((a, b) => {
            const rankA = PRIORITY_RANK[a.item.replyStatus] ?? 9;
            const rankB = PRIORITY_RANK[b.item.replyStatus] ?? 9;
            if (rankA !== rankB) return rankA - rankB;
            return a.idx - b.idx;
          })
          .map(pair => pair.item);

  const focusFilter = () => {
    window.requestAnimationFrame(() => filterSelectRef.current?.focus());
  };

  const clearQueryAndFocus = () => {
    setQuery('');
    window.requestAnimationFrame(() => searchInputRef.current?.focus());
  };

  const showPager = pageNumber > 0 || inbox.total > inbox.pageSize;

  return (
    <section className="inbox-list flex h-full min-h-0 w-[312px] max-w-full shrink-0 flex-col border-r border-border bg-muted/28 max-[1050px]:w-[264px]">
      <div className="filters space-y-2.5 border-b border-border/80 bg-card/75 px-3.5 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <h2 className="truncate font-heading text-[14px] font-semibold text-foreground">
              会话队列
            </h2>
            <small className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
              {inbox.total} 个会话与评论
            </small>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() =>
                setSortMode(prev => (prev === 'latest' ? 'priority' : 'latest'))
              }
              title={sortMode === 'priority' ? '按急办优先排序' : '按最新收到排序'}
              className={cn(
                'inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors',
                sortMode === 'priority'
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-input bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
            >
              <ArrowUpDownIcon className="size-3" />
              <span>{sortMode === 'priority' ? '急办优先' : '按最新'}</span>
            </button>
            <span className="inline-flex shrink-0 [&>button]:inline-flex [&>button]:h-7 [&>button]:cursor-pointer [&>button]:items-center [&>button]:justify-center [&>button]:rounded-md [&>button]:border [&>button]:border-input [&>button]:bg-card [&>button]:px-2 [&>button]:text-[11.5px] [&>button]:font-medium [&>button]:text-foreground [&>button]:shadow-xs/5 [&>button]:transition-colors [&>button]:hover:bg-accent [&>button]:focus-visible:outline-none [&>button]:focus-visible:ring-2 [&>button]:focus-visible:ring-ring [&>button]:disabled:pointer-events-none [&>button]:disabled:opacity-50 dark:[&>button]:bg-input/32 dark:[&>button]:hover:bg-input/55">
              <button
                disabled={markingRead || noAccountUnread}
                onClick={() => setConfirmMarkRead(open => !open)}
                title={
                  noAccountUnread
                    ? '当前账号已无未读消息'
                    : '将当前账号已收取的私信和评论全部标为已读'
                }
              >
                全部已读
              </button>
            </span>
          </div>
        </div>

        {confirmMarkRead && !noAccountUnread && (
          <div className="flex flex-col gap-2 rounded-lg border border-warning/35 bg-warning/8 px-2.5 py-2 text-[11.5px] text-foreground">
            <p className="leading-snug text-warning-foreground">
              将本账号全部私信与评论标为已读？消息和回复记录会保留。
            </p>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={markingRead}
                onClick={() => {
                  setConfirmMarkRead(false);
                  markRead();
                }}
                className="inline-flex h-6.5 cursor-pointer items-center justify-center rounded-md bg-primary px-2.5 text-[11px] font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                确认标为已读
              </button>
              <button
                type="button"
                onClick={() => setConfirmMarkRead(false)}
                className="inline-flex h-6.5 cursor-pointer items-center justify-center rounded-md border border-input bg-card px-2.5 text-[11px] font-medium text-foreground hover:bg-accent"
              >
                取消
              </button>
            </div>
          </div>
        )}

        <div className="relative">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            ref={searchInputRef}
            type="search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            aria-label="筛选本页消息"
            placeholder="搜索客户昵称、消息或评论…"
            className="h-8 w-full rounded-lg border border-input bg-background pl-8 pr-7 text-xs text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
          />
          {query && (
            <button
              type="button"
              onClick={clearQueryAndFocus}
              aria-label="清空搜索词"
              className="absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center justify-between gap-2">
          <div className="inline-flex rounded-lg bg-muted p-0.5">
            {(['ALL', 'DIRECT_MESSAGE', 'COMMENT_NOTIFICATION'] as const).map(value => {
              const active = channel === value;
              return (
                <button
                  key={value}
                  type="button"
                  onClick={() => {
                    setChannel(value);
                    setPageNumber(0);
                  }}
                  className={cn(
                    'inline-flex h-6.5 cursor-pointer items-center justify-center rounded-md px-2 text-[11px] font-medium transition-colors',
                    active
                      ? 'bg-card text-foreground shadow-xs/5'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {value === 'ALL' ? '全部' : value === 'DIRECT_MESSAGE' ? '私信' : '评论'}
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-5 gap-1 rounded-lg bg-muted/85 p-0.5">
          {STATUS_PILLS.map(pill => {
            const active = filter === pill.value;
            return (
              <button
                key={pill.value}
                type="button"
                onClick={() => {
                  setFilter(pill.value);
                  setPageNumber(0);
                }}
                className={cn(
                  'inline-flex h-6.5 cursor-pointer items-center justify-center rounded-md px-1 text-[11px] font-medium transition-colors',
                  active
                    ? 'bg-card text-foreground shadow-xs/5'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {pill.label}
              </button>
            );
          })}
        </div>

        <select
          ref={filterSelectRef}
          aria-label="任务状态"
          value={filter}
          onChange={event => {
            setFilter(event.target.value as InboxFilter);
            setPageNumber(0);
          }}
          className="sr-only"
        >
          <option value="UNREAD">未读</option>
          <option value="PENDING">等待回复</option>
          <option value="MANUAL_ONLY">需人工查看</option>
          <option value="CONFIRMED">已回复</option>
          <option value="ALL">全部消息</option>
        </select>
      </div>

      <div className="list min-h-0 flex-1 space-y-1.5 overflow-y-auto px-2.5 py-2.5">
        {visibleItems.map(item => {
          const isDm = item.channel === 'DIRECT_MESSAGE';
          const targetId = item.resumeEventId ?? item.id;
          const isSelected =
            selected === targetId ||
            selected === item.id ||
            (Boolean(selectedGroup) && item.groupKey === selectedGroup);
          const displayName = item.author || (isDm ? '私信客户' : '评论用户');
          const share = validShare(item.share);
          const attachmentPreview =
            Boolean(item.previewEventId && item.attachments?.length);
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => choose(targetId)}
              className={cn(
                'row task group relative flex w-full cursor-pointer items-start gap-2.5 rounded-xl border p-2.5 text-left transition-colors',
                isSelected
                  ? 'border-primary/45 bg-card shadow-xs ring-1 ring-primary/15'
                  : 'border-transparent bg-card/70 hover:border-border/80 hover:bg-card',
              )}
            >
              <div className="relative inline-flex shrink-0">
                <CachedAvatar
                  role="CUSTOMER"
                  avatarKey={resolveCustomerAvatarKey(item)}
                  accountRef={accountRef}
                  fallbackText={avatarInitial(displayName)}
                  alt={displayName}
                  className="size-9 rounded-xl text-[13px] font-semibold ring-1 ring-black/8 dark:ring-white/12"
                  fallbackClassName={avatarTone(displayName)}
                />
                {item.unread && (
                  <span
                    aria-label="未读"
                    className="unread-dot absolute -top-0.5 -left-0.5 size-2.5 rounded-full bg-primary ring-2 ring-card"
                  />
                )}
              </div>

              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center justify-between gap-1.5">
                  <strong className="flex min-w-0 items-center gap-1 text-[13px] font-semibold text-foreground">
                    <span className="truncate">{displayName}</span>
                  </strong>
                  <span className={statusBadgeClass(item.replyStatus, item.status)}>
                    {replyStatusLabel(item.replyStatus)}
                  </span>
                </div>

                {(!!item.displayText ||
                  !attachmentPreview ||
                  !isMediaPlaceholder(item.preview)) && (
                  <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                    <MessageText
                      text={
                        (item.previewDirection === 'OUTGOING' ? '我：' : '') +
                        (item.displayText ??
                          (share
                            ? `分享${sharedWorkLabel(share)} · ${share.url}`
                            : item.preview))
                      }
                    />
                  </p>
                )}

                {attachmentPreview && item.previewEventId && item.attachments ? (
                  <MessageAttachments
                    allowRefresh={false}
                    message={{
                      eventId: item.previewEventId,
                      attachments: item.attachments.slice(0, 1),
                    }}
                  />
                ) : null}

                <small
                  className="flex flex-wrap items-center gap-1 pt-0.5 text-[11px] text-muted-foreground tabular-nums"
                  title={item.time ? time(item.time) : undefined}
                >
                  <span
                    className={cn(
                      'channel-label inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-semibold',
                      isDm
                        ? 'bg-info/10 text-info-foreground dark:bg-info/18'
                        : 'bg-warning/12 text-warning-foreground dark:bg-warning/18',
                    )}
                  >
                    {isDm ? '私信' : '评论'}
                  </span>
                  <span>· {compactTime(item.time)}</span>
                  {isDm && item.messageCount ? (
                    <span>· {item.messageCount} 条消息</span>
                  ) : null}
                </small>
              </div>
            </button>
          );
        })}

        {!visibleItems.length && (
          <div className="empty rounded-xl border border-dashed border-border/80 bg-card/50 px-4 py-8 text-center">
            <strong className="block text-xs font-semibold text-foreground">
              {trimmedQuery
                ? '本页没有匹配的消息'
                : filter === 'UNREAD'
                  ? '当前没有未读消息'
                  : '当前没有这类待办'}
            </strong>
            <p className="mt-1.5 text-[11.5px] leading-relaxed text-muted-foreground">
              {trimmedQuery
                ? '可清空筛选词，或切换到其他页面继续查找。'
                : '后台按已启用范围自动收取，新消息会显示在对应会话。'}
            </p>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
              {trimmedQuery ? (
                <button
                  type="button"
                  onClick={clearQueryAndFocus}
                  className="inline-flex h-7 cursor-pointer items-center justify-center rounded-md border border-input bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                >
                  清除筛选
                </button>
              ) : (
                <>
                  {filter !== 'PENDING' && filter !== 'ALL' && (
                    <button
                      type="button"
                      onClick={() => {
                        setFilter('PENDING');
                        setPageNumber(0);
                        focusFilter();
                      }}
                      className="inline-flex h-7 cursor-pointer items-center justify-center rounded-md border border-input bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                    >
                      查看等待回复
                    </button>
                  )}
                  {filter !== 'ALL' && (
                    <button
                      type="button"
                      onClick={() => {
                        setFilter('ALL');
                        setPageNumber(0);
                        focusFilter();
                      }}
                      className="inline-flex h-7 cursor-pointer items-center justify-center rounded-md border border-input bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                    >
                      查看全部消息
                    </button>
                  )}
                  {channel !== 'ALL' && (
                    <button
                      type="button"
                      onClick={() => {
                        setChannel('ALL');
                        setPageNumber(0);
                        focusFilter();
                      }}
                      className="inline-flex h-7 cursor-pointer items-center justify-center rounded-md border border-input bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                    >
                      查看全部通道
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {showPager && (
        <div className="pager flex shrink-0 items-center justify-between gap-2 border-t border-border/80 bg-card/65 px-3 py-2">
          <button
            type="button"
            disabled={pageNumber === 0}
            onClick={() => setPageNumber(pageNumber - 1)}
            className="inline-flex h-7 cursor-pointer items-center justify-center rounded-md border border-input bg-card px-2.5 text-xs font-medium text-foreground shadow-xs/5 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 dark:bg-input/32"
          >
            上一页
          </button>
          <span className="text-xs font-medium text-muted-foreground tabular-nums">
            第 {pageNumber + 1} 页
          </span>
          <button
            type="button"
            disabled={(pageNumber + 1) * inbox.pageSize >= inbox.total}
            onClick={() => setPageNumber(pageNumber + 1)}
            className="inline-flex h-7 cursor-pointer items-center justify-center rounded-md border border-input bg-card px-2.5 text-xs font-medium text-foreground shadow-xs/5 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 dark:bg-input/32"
          >
            下一页
          </button>
        </div>
      )}
    </section>
  );
}
