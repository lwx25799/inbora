import { useEffect, useState } from 'react';
import type * as React from 'react';
import {
  BotIcon,
  FolderOpenIcon,
  KeyRoundIcon,
  LockIcon,
  LogOutIcon,
  MoonIcon,
  OctagonAlertIcon,
  PaletteIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  SunIcon,
} from 'lucide-react';
import { BrowserDraftRecovery } from '@/BrowserDraftRecovery';
import { LocalAssistantSettings } from '@/LocalAssistantSettings';
import type { AuthSessionState } from '@/auth-client';
import { AccountSecurityCard } from '@/components/AccountSecurityCard';
import { PageHeader } from '@/components/PageHeader';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardFrame,
  CardFrameAction,
  CardFrameDescription,
  CardFrameHeader,
  CardFrameTitle,
} from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { closeDesktop, request, type Status } from '@/api';
import { cn } from '@/lib/utils';

type SettingsSectionId = 'account' | 'runtime' | 'mcp' | 'privacy' | 'appearance' | 'fault';

const MCP_TOOL_CATALOG: { group: string; tools: string; scope: string }[] = [
  {
    group: '只读查询与预览检视（5）',
    tools: 'inbora_get_status, inbora_list_inbox, inbora_get_thread, inbora_get_diagnostics, inbora_inspect_preview',
    scope: '仅读脱敏状态、会话与预览元数据，不返回原图或密钥',
  },
  {
    group: '人工编辑会话与 AI 建议（4）',
    tools: 'inbora_open_reply, inbora_save_draft, inbora_generate_suggestion, inbora_close_reply',
    scope: '需编辑权限与有效租约，仅写待审草稿',
  },
  {
    group: '受控同步、已读与异步查询（4）',
    tools: 'inbora_sync_inbox, inbora_mark_all_read, inbora_refresh_preview, inbora_get_operation',
    scope: '刷新收取、本地已读或只读查询任务状态（超时不重放）',
  },
  {
    group: '自动开关、受控外发与急停（3）',
    tools: 'inbora_set_automatic_reply, inbora_send_reply, inbora_emergency_stop',
    scope: '外发严格受授权范围、收取范围与全局预算约束，急停即时生效',
  },
];

export interface SystemSettingsViewProps {
  status: Status;
  runtime: string;
  busy: string;
  hasUnsavedDraft?: boolean;
  initialSection?: SettingsSectionId;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  act: (label: string, fn: () => Promise<void>) => Promise<void>;
  update: (status: Status) => void;
  stop: () => void;
  reconnect: () => Promise<void>;
  authState?: AuthSessionState | null | undefined;
  onLogout?: (() => Promise<void>) | undefined;
  onChangePassword?: ((currentPassword: string, newPassword: string) => Promise<void>) | undefined;
  onBindWorkspace?: ((runtime: string | null) => Promise<void>) | undefined;
}

export function SystemSettingsView({
  status,
  runtime,
  busy,
  hasUnsavedDraft = false,
  initialSection,
  theme,
  onToggleTheme,
  act,
  update,
  stop,
  reconnect,
  authState,
  onLogout,
  onChangePassword,
  onBindWorkspace,
}: SystemSettingsViewProps): React.ReactElement {
  const emergencyStopped = Boolean(status.automation?.emergencyStopped);
  const hasAccountSection = Boolean(
    authState?.authenticated && onLogout && onChangePassword && onBindWorkspace,
  );
  const [activeTab, setActiveTab] = useState<SettingsSectionId>(
    emergencyStopped ? 'fault' : (initialSection ?? (hasAccountSection ? 'account' : 'appearance')),
  );
  const [confirmExit, setConfirmExit] = useState(false);
  const reconnecting = busy === '重新连接内核';

  useEffect(() => {
    if (emergencyStopped) setActiveTab('fault');
  }, [emergencyStopped]);

  useEffect(() => {
    if (busy) setConfirmExit(false);
  }, [busy]);

  const sections: {
    id: SettingsSectionId;
    label: string;
    icon: typeof PaletteIcon;
    badge?: string;
    danger?: boolean;
  }[] = [
    ...(hasAccountSection ? [{ id: 'account' as const, label: '账号与安全', icon: KeyRoundIcon }] : []),
    { id: 'appearance', label: '外观与快捷键', icon: PaletteIcon },
    { id: 'runtime', label: '工作区与内核', icon: FolderOpenIcon },
    { id: 'mcp', label: '本机助手（16 工具）', icon: BotIcon },
    { id: 'privacy', label: '隐私与本地缓存', icon: LockIcon },
    {
      id: 'fault',
      label: '急停与故障恢复',
      icon: OctagonAlertIcon,
      badge: emergencyStopped ? '急停中' : undefined,
      danger: emergencyStopped,
    },
  ];

  const effectiveTab = sections.some(s => s.id === activeTab) ? activeTab : sections[0]!.id;
  const mcpEnabled = status.localAssistant?.connectionEnabled !== false;

  return (
    <div className="settings mx-auto max-w-[1160px] space-y-5 px-6 py-5">
      <PageHeader
        title="系统设置"
        description="按分区管理登录安全、外观主题、运行目录内核、本机助手（MCP 16 工具）、隐私隔离与独立的故障急停处理"
      />

      <div className="grid grid-cols-1 items-start gap-5 md:grid-cols-[204px_minmax(0,1fr)]">
        <nav
          aria-label="系统设置分组"
          className="flex flex-wrap gap-1 rounded-2xl border border-border/80 bg-card p-2 md:sticky md:top-4 md:flex-col"
        >
          {sections.map(sec => {
            const Icon = sec.icon;
            const selected = effectiveTab === sec.id;
            return (
              <button
                key={sec.id}
                type="button"
                onClick={() => setActiveTab(sec.id)}
                className={cn(
                  'flex cursor-pointer items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs font-medium transition-colors',
                  selected
                    ? 'bg-primary text-primary-foreground shadow-xs'
                    : sec.danger
                      ? 'text-destructive-foreground hover:bg-destructive/10'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                )}
              >
                <span className="inline-flex items-center gap-2 truncate">
                  <Icon className="size-3.5 shrink-0" />
                  <span className="truncate">{sec.label}</span>
                </span>
                {sec.badge && (
                  <Badge variant={selected ? 'secondary' : 'error'} size="sm">
                    {sec.badge}
                  </Badge>
                )}
              </button>
            );
          })}
        </nav>

        <div className="min-w-0 space-y-4">
          {effectiveTab === 'account' &&
            hasAccountSection &&
            authState &&
            onLogout &&
            onChangePassword &&
            onBindWorkspace && (
              <AccountSecurityCard
                authState={authState}
                busy={busy}
                hasUnsavedDraft={hasUnsavedDraft}
                act={act}
                onLogout={onLogout}
                onChangePassword={onChangePassword}
                onBindWorkspace={onBindWorkspace}
              />
            )}

          {effectiveTab === 'appearance' && (
            <CardFrame>
              <CardFrameHeader>
                <CardFrameTitle>外观主题与快捷键</CardFrameTitle>
                <CardFrameDescription>
                  暖白纸感浅色与深松夜览双主题，采用全离线可变字体渲染
                </CardFrameDescription>
                <CardFrameAction>
                  <Badge variant="outline" size="sm">
                    {theme === 'light' ? '暖白浅色' : '深松夜览'}
                  </Badge>
                </CardFrameAction>
              </CardFrameHeader>
              <Card className="space-y-4 p-5">
                <div className="flex flex-wrap items-center gap-2.5">
                  <Button
                    size="sm"
                    variant={theme === 'light' ? 'default' : 'outline'}
                    onClick={() => {
                      if (theme !== 'light') onToggleTheme();
                    }}
                  >
                    <SunIcon />
                    暖白纸感
                  </Button>
                  <Button
                    size="sm"
                    variant={theme === 'dark' ? 'default' : 'outline'}
                    onClick={() => {
                      if (theme !== 'dark') onToggleTheme();
                    }}
                  >
                    <MoonIcon />
                    深松夜览
                  </Button>
                </div>
                <Separator />
                <div className="grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-3">
                  <div className="rounded-lg border border-border/75 bg-background px-3 py-2">
                    <div className="font-mono font-semibold text-foreground">Ctrl + K</div>
                    <div className="mt-0.5 text-muted-foreground">全局搜索与快捷切换</div>
                  </div>
                  <div className="rounded-lg border border-border/75 bg-background px-3 py-2">
                    <div className="font-mono font-semibold text-foreground">Ctrl + Enter</div>
                    <div className="mt-0.5 text-muted-foreground">提交审核后人工回复</div>
                  </div>
                  <div className="rounded-lg border border-border/75 bg-background px-3 py-2">
                    <div className="font-mono font-semibold text-foreground">Esc</div>
                    <div className="mt-0.5 text-muted-foreground">关闭弹窗或返回列表</div>
                  </div>
                </div>
              </Card>
            </CardFrame>
          )}

          {effectiveTab === 'runtime' && (
            <CardFrame>
              <CardFrameHeader>
                <CardFrameTitle>私有运行目录与本地内核</CardFrameTitle>
                <CardFrameDescription>
                  账号资料、草稿与审计记录仅存于本机运行目录，重启前优先保留草稿与在途意图
                </CardFrameDescription>
                <CardFrameAction>
                  <Badge variant="success" size="sm">
                    本机直连
                  </Badge>
                </CardFrameAction>
              </CardFrameHeader>
              <Card className="space-y-4 p-5">
                <div className="rounded-lg border border-border/75 bg-background px-3.5 py-2.5 text-xs">
                  <div className="text-muted-foreground">当前工作区数据目录</div>
                  <div className="mt-1 font-mono text-[12px] text-foreground [overflow-wrap:anywhere]">
                    {runtime || '默认工作目录'}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!!busy}
                    onClick={() => void act('重新连接内核', reconnect)}
                  >
                    <RefreshCwIcon className={reconnecting ? 'animate-spin' : ''} />
                    {reconnecting ? '正在重连…' : '重新连接内核'}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!!busy}
                    onClick={() => setConfirmExit(open => !open)}
                  >
                    <LogOutIcon />
                    退出工作台并保留数据
                  </Button>
                </div>
                {confirmExit && (
                  <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/8 p-3 text-xs">
                    <p className="text-foreground">
                      {hasUnsavedDraft
                        ? '检测到当前或后台会话仍有未保存的人工回复草稿，关闭工作台可能丢失尚未保存的内容，确认退出？'
                        : '确认安全退出工作台？草稿与发送账本会保留在运行目录中。'}
                    </p>
                    <div className="flex items-center gap-2">
                      <Button
                        size="xs"
                        variant="destructive"
                        disabled={!!busy}
                        onClick={() => void closeDesktop().catch(() => {})}
                      >
                        确认退出
                      </Button>
                      <Button variant="outline" size="xs" onClick={() => setConfirmExit(false)}>
                        取消
                      </Button>
                    </div>
                  </div>
                )}
              </Card>
            </CardFrame>
          )}

          {effectiveTab === 'mcp' && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <Card className="p-3.5">
                  <div className="text-xs text-muted-foreground">助手通道状态</div>
                  <div className="mt-1.5 flex items-center gap-2">
                    <Badge variant={mcpEnabled ? 'success' : 'secondary'}>
                      {mcpEnabled ? '已启用' : '已暂停'}
                    </Badge>
                  </div>
                </Card>
                <Card className="p-3.5">
                  <div className="text-xs text-muted-foreground">开放工具权限</div>
                  <div className="mt-1.5 font-heading text-lg font-bold text-foreground tabular-nums">
                    16 项受控能力
                  </div>
                </Card>
                <Card className="p-3.5">
                  <div className="text-xs text-muted-foreground">安全边界</div>
                  <div className="mt-1.5 text-xs font-medium text-foreground">
                    禁止绕过发送协调引擎直接外发
                  </div>
                </Card>
              </div>

              <LocalAssistantSettings
                key={`${status.account?.identity ?? 'none'}:${status.localAssistant?.grant?.version ?? 'none'}`}
                status={status}
                busy={busy}
                act={act}
                update={update}
              />

              <Card className="p-4">
                <h4 className="mb-2.5 text-xs font-semibold text-foreground">
                  MCP 16 工具能力矩阵摘要
                </h4>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border/80 text-muted-foreground">
                      <tr>
                        <th className="py-2 pr-3 font-medium">能力分组</th>
                        <th className="py-2 pr-3 font-medium">工具集合</th>
                        <th className="py-2 font-medium">权限约束</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/60">
                      {MCP_TOOL_CATALOG.map(row => (
                        <tr key={row.group}>
                          <td className="py-2 pr-3 font-medium text-foreground">{row.group}</td>
                          <td className="py-2 pr-3 font-mono text-[11px] text-muted-foreground">
                            {row.tools}
                          </td>
                          <td className="py-2 text-muted-foreground">{row.scope}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
            </div>
          )}

          {effectiveTab === 'privacy' && (
            <CardFrame>
              <CardFrameHeader>
                <CardFrameTitle>隐私隔离与本地缓存边界</CardFrameTitle>
                <CardFrameDescription>
                  客户消息原文、账号资料、密钥与缓存头像均仅存储于受控私有目录，不进入云端日志
                </CardFrameDescription>
                <CardFrameAction>
                  <Badge variant="outline" size="sm">
                    部分操作待接入
                  </Badge>
                </CardFrameAction>
              </CardFrameHeader>
              <Card className="space-y-4 p-5 text-xs">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="rounded-xl border border-border/75 bg-background p-3 space-y-1">
                    <div className="font-semibold text-foreground">本地密钥保存边界</div>
                    <p className="leading-relaxed text-muted-foreground">
                      模型 API 与官方通道密钥仅由后端服务受保护存放，前端界面不落盘、不回显明文。
                    </p>
                  </div>
                  <div className="rounded-xl border border-border/75 bg-background p-3 space-y-1">
                    <div className="font-semibold text-foreground">头像与媒体预览隔离</div>
                    <p className="leading-relaxed text-muted-foreground">
                      头像缓存仅用于界面辨识，不作为身份放行依据；客户截图仅在显式开启识图开关后传往云端视觉模型。
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border bg-muted/25 px-3.5 py-3">
                  <div>
                    <div className="font-semibold text-foreground">隐私自检导出与缓存批量清理</div>
                    <div className="mt-0.5 text-muted-foreground">
                      独立界面批量清理与合规包导出待接入；脱敏审计记录可先前往「调度与审计」导出 CSV。
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" size="sm">
                      待接入
                    </Badge>
                    <Button size="sm" variant="outline" disabled>
                      清理预览缓存
                    </Button>
                  </div>
                </div>
              </Card>
            </CardFrame>
          )}

          {effectiveTab === 'fault' && (
            <div className="fault-controls space-y-4 rounded-2xl border border-destructive/25 bg-card p-5 shadow-xs/5">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <OctagonAlertIcon className="size-4 text-destructive" />
                  <div>
                    <div className="text-sm font-semibold text-foreground">
                      故障恢复与全局急停
                    </div>
                    <p className="text-xs text-muted-foreground">
                      网页未发送内容核对清理，以及独立的全局急停与显式恢复入口
                    </p>
                  </div>
                </div>
                <Badge variant={emergencyStopped ? 'error' : 'outline'} size="sm">
                  {emergencyStopped ? '急停生效中' : '待命'}
                </Badge>
              </div>

              <BrowserDraftRecovery busy={busy} act={act} />

              {emergencyStopped ? (
                <Alert variant="error">
                  <OctagonAlertIcon />
                  <AlertTitle>全局急停已持久生效</AlertTitle>
                  <AlertDescription>
                    所有后台收取、模型调用与自动外发均已停止；已提交消息继续只读核对，不会撤回或重发。重启或保存配置均不会自动解除急停。
                  </AlertDescription>
                </Alert>
              ) : (
                <Alert variant="success">
                  <ShieldCheckIcon />
                  <AlertTitle>当前运行正常，未触发全局急停</AlertTitle>
                  <AlertDescription>
                    仅在需要立刻停止全部后台操作时使用。急停会停止收取、模型和发送；已提交消息不会撤回或重复发送。
                  </AlertDescription>
                </Alert>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button variant="destructive" size="sm" onClick={stop}>
                  <OctagonAlertIcon />
                  全局急停
                </Button>
                {emergencyStopped && (
                  <Button
                    size="sm"
                    disabled={!!busy}
                    onClick={() =>
                      void act('检查并恢复运行', async () => {
                        if (status.browser.loginRecovery || status.browser.mode === 'headed') {
                          update(
                            await request<Status>({
                              command: 'browser',
                              open: true,
                              mode: 'headless',
                            }),
                          );
                        }
                        update(await request<Status>({ command: 'resume', eventId: null }));
                      })
                    }
                  >
                    恢复运行
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
