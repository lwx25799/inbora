import type * as React from 'react';
import { CheckCircle2Icon, MonitorIcon, RadioIcon, ShieldCheckIcon } from 'lucide-react';
import { DEFAULT_ACCOUNT_ID } from '../../../src/contracts/account.js';
import type { OfficialChannelPublicConfig, Status } from '../api';
import type { WebChannelPresentation } from '../web-channel-status';
import { browserState, time } from '../presentation';
import { CachedAvatar, avatarInitial } from './CachedAvatar';
import type { DesktopPageId } from './AppSidebar';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardFrame, CardFrameDescription, CardFrameHeader, CardFrameTitle } from './ui/card';

export interface OfficialAccountStatusSnapshot {
  connected: boolean;
  connectorState?: string;
  transportStatus?: OfficialChannelPublicConfig['transportStatus'];
}

const officialStateLabels: Record<string, string> = {
  CONNECTED: '已连接',
  CONNECTING: '连接中',
  DEGRADED: '连接降级',
  ERROR: '连接异常',
  DISCONNECTED: '未连接',
};

export function resolveOfficialTransportPresentation(
  emergencyStopped: boolean,
  isWecomOfficial: boolean,
  officialStatus: OfficialAccountStatusSnapshot | null,
  statusReadError: boolean,
): { badgeVariant: 'success' | 'warning' | 'error' | 'secondary'; stateLabel: string; summaryText: string } {
  if (emergencyStopped) {
    return { badgeVariant: 'error', stateLabel: '已急停', summaryText: '全局急停生效中，官方通道已暂停' };
  }
  const transportState =
    officialStatus?.transportStatus?.state ??
    officialStatus?.connectorState ??
    (officialStatus ? (officialStatus.connected ? 'CONNECTED' : 'DISCONNECTED') : null);
  if (transportState === 'CONNECTED' && officialStatus?.connected !== false) {
    return {
      badgeVariant: 'success',
      stateLabel: officialStateLabels.CONNECTED!,
      summaryText: isWecomOfficial ? '官方长连接已连接，免浏览器运行中' : '官方 API 已连接，免浏览器运行中',
    };
  }
  if (transportState === 'CONNECTING') {
    return { badgeVariant: 'warning', stateLabel: officialStateLabels.CONNECTING!, summaryText: '正在建立官方通道连接…' };
  }
  if (transportState === 'DEGRADED') {
    return { badgeVariant: 'warning', stateLabel: officialStateLabels.DEGRADED!, summaryText: '官方通道连接降级，请检查网络或配置' };
  }
  if (transportState === 'ERROR') {
    return {
      badgeVariant: 'error',
      stateLabel: officialStateLabels.ERROR!,
      summaryText: '官方通道连接异常，请在左侧「管理接入」核对凭据或状态',
    };
  }
  if (transportState === 'DISCONNECTED' || transportState === 'UNAVAILABLE') {
    return {
      badgeVariant: 'secondary',
      stateLabel: officialStateLabels.DISCONNECTED!,
      summaryText:
        transportState === 'UNAVAILABLE'
          ? '官方通道尚未建立连接，请在左侧「管理接入」中连接通道'
          : '官方通道未连接，请在左侧「已接入账号」连接通道',
    };
  }
  if (officialStatus) {
    return {
      badgeVariant: 'warning',
      stateLabel: '未就绪',
      summaryText: '官方通道当前未处于已连接状态，请展开「管理接入」核对连接状态',
    };
  }
  if (statusReadError) {
    return { badgeVariant: 'warning', stateLabel: '状态待核验', summaryText: '暂未能读取官方通道实时连接状态，请稍后刷新' };
  }
  return { badgeVariant: 'secondary', stateLabel: '读取中', summaryText: '正在读取官方通道连接状态…' };
}

export interface AccountsSummaryCardsProps {
  status: Status;
  targetAccountRef: string;
  targetIdentityKey?: string | undefined;
  activeLabel?: string | undefined;
  platformName: string;
  isOfficialChannel: boolean;
  isWebChannel: boolean;
  isZeroAccounts: boolean;
  isWecomOfficial: boolean;
  isHeaded: boolean;
  browserConnected: boolean;
  officialPresentation: ReturnType<typeof resolveOfficialTransportPresentation>;
  webPresentation: WebChannelPresentation;
}

/** Top 3-column summary row for the Accounts & Channels view. */
export function renderAccountsSummaryCards({
  status,
  targetAccountRef,
  targetIdentityKey,
  activeLabel,
  platformName,
  isOfficialChannel,
  isWebChannel,
  isZeroAccounts,
  isWecomOfficial,
  isHeaded,
  browserConnected,
  officialPresentation,
  webPresentation,
}: AccountsSummaryCardsProps): React.ReactElement {
  return (
    <div className="grid grid-cols-1 gap-3.5 md:grid-cols-3">
      <Card className="p-4">
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <CheckCircle2Icon className="size-3.5 text-primary" />
            当前值守账号
          </span>
          <Badge variant={status.account ? 'success' : 'secondary'} size="sm">
            {isZeroAccounts ? '未添加账号' : status.account ? '已绑定' : '待核验'}
          </Badge>
        </div>
        <div className="mt-2 flex items-center gap-3">
          <CachedAvatar
            role="ACCOUNT"
            avatarKey={targetIdentityKey || targetAccountRef}
            accountRef={targetAccountRef || DEFAULT_ACCOUNT_ID}
            fallbackText={avatarInitial(
              isZeroAccounts ? null : (isOfficialChannel || isWebChannel) && activeLabel ? activeLabel : targetIdentityKey,
              isZeroAccounts ? '无' : status.account ? '本' : '待',
            )}
            alt={activeLabel || '值守账号头像'}
            className="size-10 rounded-xl text-sm font-semibold ring-1 ring-black/6 dark:ring-white/10"
            fallbackClassName="bg-primary/12 text-primary"
          />
          <div className="min-w-0 flex-1">
            <div className="truncate font-heading text-base font-semibold text-foreground">
              {isZeroAccounts
                ? '尚未接入任何账号'
                : (isOfficialChannel || isWebChannel) && activeLabel
                  ? activeLabel
                  : status.account
                    ? '已绑定本地账号'
                    : '尚未核验账号'}
            </div>
            <p className="mt-1 truncate text-xs text-muted-foreground">
              {isZeroAccounts ? (
                '请在下方「已接入账号」添加您的首个业务账号'
              ) : (isOfficialChannel || isWebChannel) && activeLabel ? (
                <>
                  <span>{platformName}</span>
                  {status.account?.identity && (
                    <>
                      {' · '}
                      <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                        {status.account.identity}
                      </code>
                    </>
                  )}
                </>
              ) : status.account?.identity ? (
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {status.account.identity}
                </code>
              ) : (
                '完成浏览器登录后将自动绑定本机账号标识'
              )}
            </p>
          </div>
        </div>
      </Card>

      {isOfficialChannel ? (
        <Card className="p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <RadioIcon className="size-3.5 text-primary" />
              官方通道状态
            </span>
            <Badge variant={officialPresentation.badgeVariant} size="sm">
              {isWecomOfficial ? '官方长连接' : '官方 API'} · {officialPresentation.stateLabel}
            </Badge>
          </div>
          <div className="mt-2 text-[13.5px] font-semibold text-foreground">免浏览器后台运行</div>
          <p className="mt-1 text-xs text-muted-foreground">{officialPresentation.summaryText}</p>
        </Card>
      ) : isWebChannel ? (
        <Card className="p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <MonitorIcon className="size-3.5 text-primary" />
              {platformName}通道状态
            </span>
            <Badge variant={webPresentation.badgeVariant} size="sm">{webPresentation.stateLabel}</Badge>
          </div>
          <div className="mt-2 text-[13.5px] font-semibold text-foreground">{webPresentation.headline}</div>
          <p className="mt-1 text-xs text-muted-foreground">{webPresentation.summaryText}</p>
        </Card>
      ) : isZeroAccounts ? (
        <Card className="p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <MonitorIcon className="size-3.5 text-primary" />
              通道运行状态
            </span>
            <Badge variant="secondary" size="sm">待添加</Badge>
          </div>
          <div className="mt-2 text-[13.5px] font-semibold text-foreground">等待添加账号</div>
          <p className="mt-1 text-xs text-muted-foreground">
            添加网页或官方渠道账号后将在此展示连接与安全校准状态
          </p>
        </Card>
      ) : (
        <Card className="p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <MonitorIcon className="size-3.5 text-primary" />
              浏览器运行状态
            </span>
            <Badge variant={isHeaded ? 'warning' : browserConnected ? 'success' : 'secondary'} size="sm">
              {status.browser.mode === 'headed' ? '登录窗口 Edge' : '后台静音 Edge'}
            </Badge>
          </div>
          <div className="mt-2 text-[13.5px] font-semibold text-foreground">
            {browserState(status.browser.state, status.automation?.emergencyStopped)}
          </div>
          <p className="mt-1 text-xs text-muted-foreground tabular-nums">
            {status.browser.version ? `版本 ${status.browser.version}` : '静音独占后台运行'}
          </p>
        </Card>
      )}

      <Card className="p-4">
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <ShieldCheckIcon className="size-3.5 text-primary" />
            最近同步状态
          </span>
          <Badge variant={status.lastSync.length > 0 ? 'success' : 'secondary'} size="sm">
            {status.lastSync.length > 0 ? '已同步' : '待同步'}
          </Badge>
        </div>
        <div className="mt-2 space-y-1 text-xs text-foreground tabular-nums">
          {status.lastSync.length === 0 ? (
            <p className="text-muted-foreground">尚无成功同步记录</p>
          ) : (
            status.lastSync.map(item => (
              <div key={item.channel} className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  {item.channel === 'DIRECT_MESSAGE' ? '私信' : '评论'}
                </span>
                <span>{time(item.at)}</span>
              </div>
            ))
          )}
        </div>
      </Card>
    </div>
  );
}

export function renderAccountsZeroStateCard({
  busy,
  onNavigate,
}: {
  busy: boolean;
  onNavigate?: ((page: DesktopPageId) => void) | undefined;
}): React.ReactElement {
  return (
    <CardFrame>
      <CardFrameHeader>
        <CardFrameTitle>开始添加您的首个账号</CardFrameTitle>
        <CardFrameDescription>
          新工作区默认未绑定任何账号，请先在左侧接入业务渠道
        </CardFrameDescription>
      </CardFrameHeader>
      <Card className="space-y-3 p-5 text-xs text-muted-foreground">
        <p className="leading-relaxed">
          支持添加「个人抖音」「小红书」「B 站」网页账号（独立专属浏览器目录运行，未校准前支持打开登录窗口及本地离线验证），以及「企业微信 / 微信客服」官方渠道。
        </p>
        <p className="leading-relaxed">
          请点击左侧「已接入账号」中的「添加网页账号」或「接入官方渠道」创建账号；若已有完成校准的工作目录，也可前往系统设置切换绑定。
        </p>
        {onNavigate && (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onNavigate('settings')}>
            前往系统设置
          </Button>
        )}
      </Card>
    </CardFrame>
  );
}

export function AccountsSummaryCards(props: AccountsSummaryCardsProps): React.ReactElement {
  return renderAccountsSummaryCards(props);
}

export function AccountsZeroStateCard(props: {
  busy: boolean;
  onNavigate?: ((page: DesktopPageId) => void) | undefined;
}): React.ReactElement {
  return renderAccountsZeroStateCard(props);
}
