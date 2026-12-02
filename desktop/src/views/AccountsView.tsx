import { useEffect, useRef, useState } from 'react';
import type * as React from 'react';
import { BellIcon, EyeIcon, ShieldAlertIcon } from 'lucide-react';
import { AccountPlatformPanel } from '@/AccountPlatformPanel';
import { AccountAvatarSyncCard } from '@/components/AccountAvatarSyncCard';
import { AccountsOverviewHeader } from '@/views/AccountsOverviewHeader';
import {
  renderAccountsSummaryCards,
  renderAccountsZeroStateCard,
  resolveOfficialTransportPresentation,
  type OfficialAccountStatusSnapshot,
} from '@/components/AccountsSummaryCards';
import type { DesktopPageId } from '@/components/AppSidebar';
import { PageHeader } from '@/components/PageHeader';
import { renderWebAccountBrowserCard } from '@/components/WebAccountBrowserCard';
import { DEFAULT_ACCOUNT_ID } from '../../../src/contracts/account.js';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardFrame,
  CardFrameDescription,
  CardFrameHeader,
  CardFrameTitle,
} from '@/components/ui/card';
import {
  capabilityNames,
  DOUYIN_PLATFORM_ID,
  getActiveWorkbenchAccount,
  isOfficialApiPlatform,
  isSecondaryWebBrowserAccount,
  isWebBrowserPlatform,
  platformNames,
  reasons,
  request,
  requestForAccount,
  requestV2,
  setAccountResourceTier,
  WECOM_AIBOT_PLATFORM_ID,
  type AccountResourceTier,
  type AccountSummary,
  type ActiveWorkbenchAccount,
  type SchedulerRuntimeSnapshot,
  type Status,
} from '@/api';
import { cn } from '@/lib/utils';
import { resolveWebChannelPresentation, type WebAccountStatusSnapshot } from '@/web-channel-status';

export type { OfficialAccountStatusSnapshot, WebAccountStatusSnapshot };

export interface AccountsViewProps {
  status: Status;
  busy: string;
  act: (label: string, fn: () => Promise<void>) => Promise<void>;
  update: (status: Status) => void;
  activeAccount?: ActiveWorkbenchAccount | null | undefined;
  activeAccountRef?: string | undefined;
  onSelectWorkbenchAccount?: ((account: AccountSummary | null, options?: { stayOnPage?: boolean }) => void) | undefined;
  onNavigate?: ((page: DesktopPageId) => void) | undefined;
  accounts?: AccountSummary[] | undefined;
  scheduler?: SchedulerRuntimeSnapshot | null | undefined;
  onResourceTierChanged?: (() => void | Promise<void>) | undefined;
  onAccountsChanged?: ((accounts: AccountSummary[]) => void) | undefined;
  onOpenAddAccount?: (() => void) | undefined;
  onOpenAccountDetail?: ((account: AccountSummary) => void) | undefined;
  officialAccountStatus?: OfficialAccountStatusSnapshot | null | undefined;
  webAccountStatus?: WebAccountStatusSnapshot | null | undefined;
}

export function AccountsView({
  status,
  busy,
  act,
  update,
  activeAccount,
  activeAccountRef,
  onSelectWorkbenchAccount,
  onNavigate,
  accounts,
  scheduler,
  onResourceTierChanged,
  onAccountsChanged,
  onOpenAddAccount,
  onOpenAccountDetail,
  officialAccountStatus,
  webAccountStatus,
}: AccountsViewProps): React.ReactElement {
  const [accountCount, setAccountCount] = useState<number | null>(accounts ? accounts.length : null);
  const [directoryAccounts, setDirectoryAccounts] = useState<AccountSummary[]>(accounts ?? []);
  const [platformFilter, setPlatformFilter] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [tierOverrides, setTierOverrides] = useState<
    Record<string, { tier: AccountResourceTier; basedOnSampledAt: number | null }>
  >({});
  const [tierNotice, setTierNotice] = useState('');

  useEffect(() => {
    if (accounts) {
      setDirectoryAccounts(accounts);
      setAccountCount(accounts.length);
    }
  }, [accounts]);
  const resolvedActiveRef = activeAccount?.accountRef ?? activeAccountRef;
  const targetAccountRef = resolvedActiveRef ?? DEFAULT_ACCOUNT_ID;
  const targetIdentityKey =
    status.account?.id === targetAccountRef ? status.account?.identity : undefined;
  const isOfficialChannel = Boolean(activeAccount && isOfficialApiPlatform(activeAccount.platform));
  const isWebChannel = Boolean(
    activeAccount && isSecondaryWebBrowserAccount(activeAccount.accountRef, activeAccount.platform),
  );
  const isZeroAccounts = !isOfficialChannel && !isWebChannel && accountCount === 0;
  const officialPlatformName = activeAccount
    ? (platformNames[activeAccount.platform] ?? activeAccount.platform)
    : '';
  const isWecomOfficial = activeAccount?.platform === WECOM_AIBOT_PLATFORM_ID;
  const browserConnected = status.browser.state.startsWith('OPEN');
  const isHeaded = status.browser.loginRecovery || status.browser.mode === 'headed';
  const holds = status.securityHolds ?? [];
  const [fetchedOfficialStatus, setFetchedOfficialStatus] =
    useState<OfficialAccountStatusSnapshot | null>(null);
  const [officialStatusError, setOfficialStatusError] = useState(false);
  const [fetchedWebStatus, setFetchedWebStatus] =
    useState<WebAccountStatusSnapshot | null>(null);
  const [webStatusError, setWebStatusError] = useState(false);

  const officialAccountRef = isOfficialChannel ? activeAccount?.accountRef : undefined;
  const webAccountRef = isWebChannel ? activeAccount?.accountRef : undefined;
  const emergencyStopped = Boolean(status.automation?.emergencyStopped);
  const statusFetchSeq = useRef(0);
  const webStatusFetchSeq = useRef(0);
  const mountedRef = useRef(true);
  const latestTargetRef = useRef(targetAccountRef);
  latestTargetRef.current = targetAccountRef;
  const latestRuntimeRef = useRef(status.runtime);
  latestRuntimeRef.current = status.runtime;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function updateIfCurrentAccount(next: Status, expectedRef: string, expectedRuntime: string) {
    const active = getActiveWorkbenchAccount();
    if (
      mountedRef.current &&
      latestTargetRef.current === expectedRef &&
      latestRuntimeRef.current === expectedRuntime &&
      (!active || active.accountRef === expectedRef)
    ) {
      update(next);
    }
  }

  useEffect(() => {
    if (!officialAccountRef || officialAccountStatus !== undefined) {
      statusFetchSeq.current += 1;
      setFetchedOfficialStatus(null);
      setOfficialStatusError(false);
      return;
    }
    let active = true;
    const seq = ++statusFetchSeq.current;
    void requestV2<OfficialAccountStatusSnapshot>(
      { kind: 'ACCOUNT', accountRef: officialAccountRef },
      { command: 'accounts', action: 'getAccountStatus', accountRef: officialAccountRef },
    )
      .then(result => {
        if (!active || statusFetchSeq.current !== seq) return;
        setFetchedOfficialStatus(result);
        setOfficialStatusError(false);
      })
      .catch(() => {
        if (!active || statusFetchSeq.current !== seq) return;
        setFetchedOfficialStatus(null);
        setOfficialStatusError(true);
      });
    return () => {
      active = false;
    };
  }, [officialAccountRef, officialAccountStatus, status]);

  useEffect(() => {
    if (!webAccountRef || webAccountStatus !== undefined) {
      webStatusFetchSeq.current += 1;
      setFetchedWebStatus(null);
      setWebStatusError(false);
      return;
    }
    let active = true;
    const seq = ++webStatusFetchSeq.current;
    void requestV2<WebAccountStatusSnapshot>(
      { kind: 'ACCOUNT', accountRef: webAccountRef },
      { command: 'accounts', action: 'getAccountStatus', accountRef: webAccountRef },
    )
      .then(result => {
        if (!active || webStatusFetchSeq.current !== seq) return;
        setFetchedWebStatus(result);
        setWebStatusError(false);
      })
      .catch(() => {
        if (!active || webStatusFetchSeq.current !== seq) return;
        setFetchedWebStatus(null);
        setWebStatusError(true);
      });
    return () => {
      active = false;
    };
  }, [webAccountRef, webAccountStatus, status]);

  const effectiveOfficialStatus =
    officialAccountStatus !== undefined ? officialAccountStatus : fetchedOfficialStatus;
  const officialPresentation = resolveOfficialTransportPresentation(
    emergencyStopped,
    isWecomOfficial,
    effectiveOfficialStatus,
    officialStatusError,
  );
  const effectiveWebStatus =
    webAccountStatus !== undefined ? webAccountStatus : fetchedWebStatus;
  const webPresentation = resolveWebChannelPresentation({
    emergencyStopped,
    platformName: officialPlatformName,
    webStatus: effectiveWebStatus,
    statusReadError: webStatusError,
  });

  const activeAccountSummary = directoryAccounts.find(
    item => item.accountRef === targetAccountRef || item.id === targetAccountRef,
  );
  const resolvedPlatform = activeAccount?.platform ?? activeAccountSummary?.platform ?? DOUYIN_PLATFORM_ID;
  const isBrowserWebPlatform =
    resolvedPlatform === DOUYIN_PLATFORM_ID || isWebBrowserPlatform(resolvedPlatform);
  const showResourceTierCard = !isZeroAccounts && !isOfficialChannel && isBrowserWebPlatform;
  const targetPulse = (scheduler?.accounts ?? []).find(
    item => item.accountId === targetAccountRef || item.accountId === activeAccountSummary?.id,
  );
  const activeWebCount = directoryAccounts.filter(
    item =>
      item.status === 'ACTIVE' &&
      (item.platform === DOUYIN_PLATFORM_ID || isWebBrowserPlatform(item.platform)),
  ).length;
  const schedulerSampledAt = scheduler?.sampledAt ?? null;
  const pendingTierOverride = tierOverrides[targetAccountRef];
  const activeTierOverride =
    pendingTierOverride && pendingTierOverride.basedOnSampledAt === schedulerSampledAt
      ? pendingTierOverride.tier
      : undefined;
  const currentTier: AccountResourceTier =
    activeTierOverride ??
    targetPulse?.configuredTier ??
    targetPulse?.effectiveTier ??
    'RESIDENT';
  const tierDisabled = Boolean(busy) || activeAccountSummary?.status === 'DISCONNECTED';

  useEffect(() => {
    setTierNotice('');
  }, [targetAccountRef]);

  function handleTierSwitch(nextTier: AccountResourceTier) {
    if (tierDisabled || nextTier === currentTier) return;
    const expectedRef = targetAccountRef;
    const expectedRuntime = status.runtime;
    const baselineSampledAt = schedulerSampledAt;
    setTierNotice('');
    void act(nextTier === 'RESIDENT' ? '切换为常驻值守' : '切换为轮转节能', async () => {
      const result = (await setAccountResourceTier(expectedRef, nextTier)) as { effectiveTier?: AccountResourceTier } | null | undefined;
      if (!mountedRef.current || latestRuntimeRef.current !== expectedRuntime) return;
      setTierOverrides(prev => ({
        ...prev,
        [expectedRef]: { tier: nextTier, basedOnSampledAt: baselineSampledAt },
      }));
      setTierNotice(
        nextTier === 'RESIDENT'
          ? '已切换为「常驻值守」，该账号将保持在线随时响应。'
          : result?.effectiveTier === 'RESIDENT'
            ? '已保存「轮转节能」偏好；当前活跃网页号不超过 3 个，仍保持常驻值守。'
            : '已切换为「轮转节能」，闲时将自动休眠释放浏览器内存。',
      );
      const nextStatus = await requestForAccount<Status>(expectedRef, {
        command: 'getStatus',
      }).catch(() => null);
      if (
        nextStatus &&
        typeof nextStatus === 'object' &&
        'browser' in nextStatus &&
        'runtime' in nextStatus
      ) {
        updateIfCurrentAccount(nextStatus, expectedRef, expectedRuntime);
      }
      await onResourceTierChanged?.();
    });
  }

  function renderResourceTierCard() {
    if (!showResourceTierCard) return null;
    const effectiveTier = targetPulse?.effectiveTier ?? currentTier;
    return (
      <CardFrame>
        <CardFrameHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardFrameTitle>值守模式</CardFrameTitle>
            <Badge variant={currentTier === 'RESIDENT' ? 'success' : 'secondary'} size="sm">
              {currentTier === 'RESIDENT' ? '常驻值守' : '轮转节能'}
            </Badge>
          </div>
          <CardFrameDescription>
            3 个及以下网页号默认全常驻，超过 3 个时可按需切换节能轮转
          </CardFrameDescription>
        </CardFrameHeader>
        <Card className="space-y-3 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-muted-foreground">
              当前生效：
              <span className="font-medium text-foreground">
                {effectiveTier === 'ROTATING' ? '轮转节能' : '常驻值守'}
              </span>
              {activeWebCount > 3 && '（活跃网页号超过 3 个，可对低频号开启节能轮转）'}
            </div>
            <div
              role="group"
              aria-label="值守模式"
              className="inline-flex items-center gap-1 rounded-lg bg-muted p-0.5"
            >
              <button
                type="button"
                aria-pressed={currentTier === 'RESIDENT'}
                disabled={tierDisabled}
                onClick={() => handleTierSwitch('RESIDENT')}
                className={cn(
                  'inline-flex h-7 cursor-pointer items-center rounded-md px-3 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                  currentTier === 'RESIDENT'
                    ? 'bg-background text-foreground shadow-xs/5'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                常驻值守
              </button>
              <button
                type="button"
                aria-pressed={currentTier === 'ROTATING'}
                disabled={tierDisabled}
                onClick={() => handleTierSwitch('ROTATING')}
                className={cn(
                  'inline-flex h-7 cursor-pointer items-center rounded-md px-3 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                  currentTier === 'ROTATING'
                    ? 'bg-background text-foreground shadow-xs/5'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                轮转节能
              </button>
            </div>
          </div>
          {tierNotice && (
            <p
              className="rounded-lg border border-success/30 bg-success/8 px-3 py-1.5 text-xs font-medium text-success-foreground"
              role="status"
            >
              {tierNotice}
            </p>
          )}
        </Card>
      </CardFrame>
    );
  }

  return (
    <div className="mx-auto max-w-[1200px] space-y-5 px-6 py-5">
      <PageHeader
        title="账号与通道"
        description={
          isZeroAccounts
            ? '添加个人抖音、小红书、B 站或官方渠道账号，管理通道连接与本地运行环境'
            : isOfficialChannel
              ? '管理当前官方渠道账号、通道收发能力与多账号工作台切换'
              : isWebChannel
                ? `管理当前${officialPlatformName}账号、通道收发能力与页面安全校准状态`
                : '管理本地绑定账号、各通道收发能力、浏览器运行窗口以及顶部通知独立同步'
        }
      />

      {/* Row 0: Stage 5 Account Overview Header & Multi-Platform Filter */}
      <AccountsOverviewHeader
        accounts={directoryAccounts}
        activeAccountRef={resolvedActiveRef}
        emergencyStopped={emergencyStopped}
        platformFilter={platformFilter}
        onPlatformFilterChange={setPlatformFilter}
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
        onOpenAddAccount={onOpenAddAccount}
        onSelectAccount={account => onSelectWorkbenchAccount?.(account, { stayOnPage: true })}
        onOpenDetail={onOpenAccountDetail}
      />

      {/* Row 1: Real Account, Browser or Official Channel & Sync Summary */}
      {renderAccountsSummaryCards({
        status,
        targetAccountRef,
        targetIdentityKey,
        activeLabel: activeAccount?.displayLabel,
        platformName: officialPlatformName,
        isOfficialChannel,
        isWebChannel,
        isZeroAccounts,
        isWecomOfficial,
        isHeaded,
        browserConnected,
        officialPresentation,
        webPresentation,
      })}

      {isWebChannel && webPresentation.showStatusErrorAlert && (
        <Alert variant="warning">
          <ShieldAlertIcon />
          <AlertTitle>暂未能读取{officialPlatformName}通道状态，请刷新后重试</AlertTitle>
          <AlertDescription>
            无法确认当前运行与页面校准状态，已暂停外发操作；请刷新列表或稍后重试。
          </AlertDescription>
        </Alert>
      )}

      {isWebChannel && webPresentation.showUncalibratedAlert && (
        <Alert variant="warning">
          <ShieldAlertIcon />
          <AlertTitle>{officialPlatformName}真实页面尚未完成安全校准，当前禁止发送</AlertTitle>
          <AlertDescription>
            未校准真实页 · 仅离线验证禁发。真实页面完成安全校准前已阻止所有自动与人工发送。
          </AlertDescription>
        </Alert>
      )}

      {isWebChannel && webPresentation.showUnknownCalibration && (
        <Alert variant="warning">
          <ShieldAlertIcon />
          <AlertTitle>{officialPlatformName}真实页面校准状态未知，当前禁止发送</AlertTitle>
          <AlertDescription>
            未确认真实页面是否完成安全校准，暂仅支持本地离线验证；请刷新通道状态后再试。
          </AlertDescription>
        </Alert>
      )}

      {holds.length > 0 && (
        <Alert variant="warning">
          <ShieldAlertIcon />
          <AlertTitle>检测到 {holds.length} 个通道存在安全待核验</AlertTitle>
          <AlertDescription>
            {holds
              .map(
                hold =>
                  `${hold.channel === 'DIRECT_MESSAGE' ? '私信' : '评论'}：${reasons[hold.reason] ?? hold.reason}`,
              )
              .join('；')}
          </AlertDescription>
        </Alert>
      )}

      {/* Row 2: Multi-Account Registry + Channel & Browser Controls */}
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <div className="min-w-0">
          <AccountPlatformPanel
            status={status}
            busy={busy}
            activeAccountRef={resolvedActiveRef}
            onSelectWorkbenchAccount={onSelectWorkbenchAccount}
            onAccountsChanged={list => {
              setAccountCount(list.length);
              setDirectoryAccounts(list);
              onAccountsChanged?.(list);
            }}
          />
        </div>

        <div className="flex min-w-0 flex-col gap-5">
          {isOfficialChannel ? (
            <CardFrame>
              <CardFrameHeader>
                <CardFrameTitle>官方通道能力与连接摘要</CardFrameTitle>
                <CardFrameDescription>
                  当前账号通过官方接口后台直连运行，无需开启或切换浏览器窗口
                </CardFrameDescription>
              </CardFrameHeader>
              <Card className="space-y-4 p-5">
                <dl className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/80 bg-background text-xs">
                  {status.capabilities.length === 0 ? (
                    <div className="px-4 py-3 text-muted-foreground">尚无通道能力记录。</div>
                  ) : (
                    status.capabilities.map(c => (
                      <div
                        key={c.channel}
                        className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
                      >
                        <dt className="font-medium text-foreground">
                          {c.channel === 'DIRECT_MESSAGE' ? '私信能力' : '评论能力'}
                        </dt>
                        <dd className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                          <Badge
                            variant={
                              c.state === 'SEND_AVAILABLE'
                                ? 'success'
                                : c.state === 'BLOCKED'
                                  ? 'error'
                                  : 'secondary'
                            }
                            size="sm"
                          >
                            {capabilityNames[c.state] ?? c.state}
                          </Badge>
                          {c.reason && <span>{reasons[c.reason] ?? c.reason}</span>}
                        </dd>
                      </div>
                    ))
                  )}
                </dl>

                <div className="space-y-1.5 rounded-xl border border-border/75 bg-muted/35 px-4 py-3 text-xs text-muted-foreground">
                  <div className="flex items-center justify-between gap-2">
                    <span>所属平台</span>
                    <span className="font-medium text-foreground">{officialPlatformName}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span>接入模式</span>
                    <span className="font-medium text-foreground">
                      {isWecomOfficial ? '官方长连接（免浏览器）' : '官方 API（免浏览器）'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span>连接状态</span>
                    <span className="font-medium text-foreground">{officialPresentation.stateLabel}</span>
                  </div>
                  <p className="pt-1 leading-relaxed">
                    通道能力与模型密钥分别生效；如需调整凭据或连接状态，请在左侧「已接入账号」展开对应账号的「管理接入」。
                  </p>
                </div>
              </Card>
            </CardFrame>
          ) : isWebChannel ? (
            <>
              <CardFrame>
                <CardFrameHeader>
                  <CardFrameTitle>{officialPlatformName}通道能力与安全校准</CardFrameTitle>
                  <CardFrameDescription>
                    当前账号使用独立专属浏览器目录运行，各账号数据隔离
                  </CardFrameDescription>
                </CardFrameHeader>
                <Card className="space-y-4 p-5">
                  <dl className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/80 bg-background text-xs">
                    {status.capabilities.length === 0 ? (
                      <div className="px-4 py-3 text-muted-foreground">尚无通道能力记录。</div>
                    ) : (
                      status.capabilities.map(c => (
                        <div
                          key={c.channel}
                          className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
                        >
                          <dt className="font-medium text-foreground">
                            {c.channel === 'DIRECT_MESSAGE' ? '私信能力' : '评论能力'}
                          </dt>
                          <dd className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                            <Badge
                              variant={
                                c.state === 'SEND_AVAILABLE'
                                  ? 'success'
                                  : c.state === 'BLOCKED'
                                    ? 'error'
                                    : 'secondary'
                              }
                              size="sm"
                            >
                              {capabilityNames[c.state] ?? c.state}
                            </Badge>
                            {c.reason && <span>{reasons[c.reason] ?? c.reason}</span>}
                          </dd>
                        </div>
                      ))
                    )}
                  </dl>

                  <div className="space-y-1.5 rounded-xl border border-border/75 bg-muted/35 px-4 py-3 text-xs text-muted-foreground">
                    <div className="flex items-center justify-between gap-2">
                      <span>所属平台</span>
                      <span className="font-medium text-foreground">{officialPlatformName}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span>运行状态</span>
                      <span className="font-medium text-foreground">{webPresentation.stateLabel}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span>真实页校准</span>
                      <span className="font-medium text-foreground">{webPresentation.calibrationLabel}</span>
                    </div>
                    <p className="pt-1 leading-relaxed">
                      通道能力与模型密钥分别生效；未完成真实页面安全校准前仅支持本地离线验证，禁止任何对外发送。
                    </p>
                  </div>
                </Card>
              </CardFrame>
              {renderWebAccountBrowserCard({
                platformName: officialPlatformName,
                busy: !!busy,
                isHeaded:
                  effectiveWebStatus?.connectorState === 'LOGIN_RECOVERY'
                  || effectiveWebStatus?.connectorState === 'MANUAL_VISIBLE'
                  || isHeaded,
                browserConnected: Boolean(effectiveWebStatus?.connected) || browserConnected,
                connectorState: effectiveWebStatus?.connectorState,
                calibrated: effectiveWebStatus?.calibrated,
                onOpenLoginWindow: () => {
                  const expectedRef = targetAccountRef;
                  const expectedRuntime = status.runtime;
                  void act('打开登录窗口', async () => {
                    const next = await requestV2<Status>(
                      { kind: 'ACCOUNT', accountRef: expectedRef },
                      {
                        command: 'browser',
                        open: true,
                        mode: 'headed',
                        loginRecovery: true,
                        manualVisible: true,
                      },
                      crypto.randomUUID(),
                    );
                    updateIfCurrentAccount(next, expectedRef, expectedRuntime);
                  });
                },
                onResumeBackground: () => {
                  const expectedRef = targetAccountRef;
                  const expectedRuntime = status.runtime;
                  void act('返回后台静音运行', async () => {
                    const next = await requestV2<Status>(
                      { kind: 'ACCOUNT', accountRef: expectedRef },
                      { command: 'browser', open: true, mode: 'headless' },
                      crypto.randomUUID(),
                    );
                    updateIfCurrentAccount(next, expectedRef, expectedRuntime);
                  });
                },
                onCloseBrowser: () => {
                  const expectedRef = targetAccountRef;
                  const expectedRuntime = status.runtime;
                  void act('关闭浏览器', async () => {
                    const next = await requestV2<Status>(
                      { kind: 'ACCOUNT', accountRef: expectedRef },
                      { command: 'browser', open: false, mode: 'headless' },
                      crypto.randomUUID(),
                    );
                    updateIfCurrentAccount(next, expectedRef, expectedRuntime);
                  });
                },
                onNavigate,
              })}
              {renderResourceTierCard()}
            </>
          ) : isZeroAccounts ? (
            renderAccountsZeroStateCard({ busy: !!busy, onNavigate })
          ) : (
            <>
              <CardFrame>
                <CardFrameHeader>
                  <CardFrameTitle>通道能力与顶部通知同步</CardFrameTitle>
                  <CardFrameDescription>
                    通道能力与模型密钥分别生效；未配置模型密钥仍可人工回复
                  </CardFrameDescription>
                </CardFrameHeader>
                <Card className="space-y-4 p-5">
                  <dl className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/80 bg-background text-xs">
                    {status.capabilities.length === 0 ? (
                      <div className="px-4 py-3 text-muted-foreground">尚无通道能力记录。</div>
                    ) : (
                      status.capabilities.map(c => (
                        <div
                          key={c.channel}
                          className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
                        >
                          <dt className="font-medium text-foreground">
                            {c.channel === 'DIRECT_MESSAGE' ? '私信能力' : '评论能力'}
                          </dt>
                          <dd className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                            <Badge
                              variant={
                                c.state === 'SEND_AVAILABLE'
                                  ? 'success'
                                  : c.state === 'BLOCKED'
                                    ? 'error'
                                    : 'secondary'
                              }
                              size="sm"
                            >
                              {capabilityNames[c.state] ?? c.state}
                            </Badge>
                            {c.reason && <span>{reasons[c.reason] ?? c.reason}</span>}
                          </dd>
                        </div>
                      ))
                    )}
                  </dl>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <span className="text-xs text-muted-foreground">
                      仅触发一次独立顶部通知读取，不影响既有收取队列
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!!busy}
                      onClick={() => {
                        const expectedRef = targetAccountRef;
                        const expectedRuntime = status.runtime;
                        void act('同步通知', async () => {
                          const next = await request<Status>({
                            command: 'observe',
                            source: 'notifications',
                          });
                          updateIfCurrentAccount(next, expectedRef, expectedRuntime);
                        });
                      }}
                    >
                      <BellIcon />
                      同步顶部通知（独立来源）
                    </Button>
                  </div>
                </Card>
              </CardFrame>

              <CardFrame>
                <CardFrameHeader>
                  <CardFrameTitle>浏览器运行窗口切换</CardFrameTitle>
                  <CardFrameDescription>
                    日常默认后台静音运行；仅在需要重新登录或查看原页面时临时打开登录窗口
                  </CardFrameDescription>
                </CardFrameHeader>
                <Card className="space-y-3.5 p-5">
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    登录窗口打开期间，后台收取与自动回复会自动暂缓；操作完成后点击「返回后台静音运行」即可恢复值守。平台安全验证优先在客户端内直接操作原后台页面完成。
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!!busy || status.browser.state === 'MANUAL_VISIBLE'}
                      onClick={() => {
                        const expectedRef = targetAccountRef;
                        const expectedRuntime = status.runtime;
                        void act('打开登录窗口', async () => {
                          const next = await request<Status>({
                            command: 'browser',
                            open: true,
                            mode: 'headed',
                            loginRecovery: true,
                            manualVisible: true,
                          });
                          updateIfCurrentAccount(next, expectedRef, expectedRuntime);
                        });
                      }}
                    >
                      <EyeIcon />
                      打开登录窗口
                    </Button>
                    {isHeaded && (
                      <Button
                        size="sm"
                        disabled={!!busy}
                        onClick={() => {
                          const expectedRef = targetAccountRef;
                          const expectedRuntime = status.runtime;
                          void act('恢复后台静音运行', async () => {
                            const next = await request<Status>({
                              command: 'browser',
                              open: true,
                              mode: 'headless',
                            });
                            updateIfCurrentAccount(next, expectedRef, expectedRuntime);
                          });
                        }}
                      >
                        返回后台静音运行
                      </Button>
                    )}
                  </div>
                </Card>
              </CardFrame>
              {renderResourceTierCard()}
            </>
          )}

          {!isZeroAccounts && (
            <AccountAvatarSyncCard
              accountRef={targetAccountRef}
              accountLabel={activeAccount?.displayLabel ?? (status.account ? '本地主账号' : null)}
              disabled={!!busy}
              offline={isOfficialChannel && officialPresentation.stateLabel !== '已连接'}
            />
          )}
        </div>
      </div>
    </div>
  );
}
