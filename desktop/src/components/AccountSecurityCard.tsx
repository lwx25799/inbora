import { useState } from 'react';
import type * as React from 'react';
import { FolderCogIcon, KeyRoundIcon, LogOutIcon, UserCheckIcon } from 'lucide-react';
import type { AuthSessionState } from '@/auth-client';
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
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';

export interface AccountSecurityCardProps {
  authState: AuthSessionState;
  busy: string;
  hasUnsavedDraft: boolean;
  act: (label: string, fn: () => Promise<void>) => Promise<void>;
  onLogout: () => Promise<void>;
  onChangePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  onBindWorkspace: (runtime: string | null) => Promise<void>;
}

export function AccountSecurityCard({
  authState,
  busy,
  hasUnsavedDraft,
  act,
  onLogout,
  onChangePassword,
  onBindWorkspace,
}: AccountSecurityCardProps): React.ReactElement | null {
  const user = authState.user;
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [passwordHint, setPasswordHint] = useState('');
  const [customPath, setCustomPath] = useState(authState.workspaceDir ?? '');

  if (!authState.authenticated || !user) return null;

  async function handleSubmitPassword(event: React.FormEvent) {
    event.preventDefault();
    setPasswordHint('');
    if (!currentPassword || !newPassword) {
      setPasswordHint('请填写当前密码和新密码。');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setPasswordHint('两次输入的新密码不一致。');
      return;
    }
    await act('更新账号密码', async () => {
      await onChangePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      setPasswordOpen(false);
      setPasswordHint('密码已更新，其他设备会话已自动失效。');
    });
  }

  return (
    <CardFrame>
      <CardFrameHeader>
        <CardFrameTitle>当前登录账号与工作区绑定</CardFrameTitle>
        <CardFrameDescription>
          管理已登录的账号凭据、修改密码，或切换绑定已有本地运行目录
        </CardFrameDescription>
        <CardFrameAction>
          <UserCheckIcon className="size-4 text-primary" />
        </CardFrameAction>
      </CardFrameHeader>

      <Card className="space-y-4 p-5 text-xs">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <div className="text-muted-foreground">用户名</div>
            <div className="font-medium text-foreground">{user.username}</div>
          </div>
          <div className="space-y-1">
            <div className="text-muted-foreground">工作区模式</div>
            <div>
              <Badge variant={authState.customWorkspaceBound ? 'outline' : 'secondary'} size="sm">
                {authState.customWorkspaceBound ? '已绑定已有目录' : '自动生成独立目录'}
              </Badge>
            </div>
          </div>
          <div className="space-y-1">
            <div className="text-muted-foreground">绑定邮箱 / 手机号</div>
            <div className="text-foreground">
              {[user.email, user.phone].filter(Boolean).join(' · ') || '未设置'}
            </div>
          </div>
          <div className="space-y-1">
            <div className="text-muted-foreground">认证服务端</div>
            <code className="block truncate rounded bg-muted px-2 py-0.5 font-mono text-[11px] text-foreground">
              {authState.serverUrl}
            </code>
          </div>
        </div>

        <Separator />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={Boolean(busy)}
            onClick={() => {
              setPasswordOpen((open) => !open);
              setPasswordHint('');
            }}
          >
            <KeyRoundIcon />
            {passwordOpen ? '收起修改密码' : '修改密码'}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={Boolean(busy)}
            onClick={() => setConfirmLogout((open) => !open)}
          >
            <LogOutIcon />
            退出登录 / 切换账号
          </Button>
        </div>

        {passwordHint && (
          <p className="text-xs font-medium text-primary" role="status">
            {passwordHint}
          </p>
        )}

        {passwordOpen && (
          <form
            className="space-y-3 rounded-xl border border-border/75 bg-muted/30 p-3.5"
            onSubmit={(event) => void handleSubmitPassword(event)}
          >
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <Input
                type="password"
                aria-label="当前密码"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                placeholder="当前密码"
              />
              <Input
                type="password"
                aria-label="新密码"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                placeholder="新密码（至少 8 位）"
              />
              <Input
                type="password"
                aria-label="确认新密码"
                value={confirmNewPassword}
                onChange={(event) => setConfirmNewPassword(event.target.value)}
                placeholder="确认新密码"
              />
            </div>
            <div className="flex items-center gap-2">
              <Button type="submit" size="xs" disabled={Boolean(busy)}>
                保存新密码
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setPasswordOpen(false)}
              >
                取消
              </Button>
            </div>
          </form>
        )}

        {confirmLogout && !busy && (
          <div className="flex flex-col gap-2 rounded-xl border border-warning/35 bg-warning/8 p-3">
            <p className="text-xs leading-relaxed text-warning-foreground">
              {hasUnsavedDraft
                ? '当前会话中心仍有未保存到数据库的草稿，退出登录后将断开工作区并清除本机登录凭据，已保存记录会保留。确认退出？'
                : '退出登录将安全断开当前工作区并清除本机登录凭据，本机工作目录与业务数据会完整保留。确认退出？'}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="destructive"
                size="xs"
                onClick={() => void act('退出登录', onLogout)}
              >
                确认退出登录
              </Button>
              <Button type="button" variant="outline" size="xs" onClick={() => setConfirmLogout(false)}>
                取消
              </Button>
            </div>
          </div>
        )}

        <details className="rounded-xl border border-border/75 bg-muted/25 px-3 py-2.5">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-medium text-foreground select-none">
            <span className="inline-flex items-center gap-1.5">
              <FolderCogIcon aria-hidden="true" className="size-3.5 text-primary" />
              <span>高级：绑定已有运行目录（旧目录迁移）</span>
            </span>
            <span className="text-[11px] font-normal text-muted-foreground">按需展开</span>
          </summary>
          <div className="mt-3 space-y-2.5 border-t border-border/60 pt-2.5">
            <p className="leading-relaxed text-muted-foreground">
              如需让当前账号继续使用本机已有的历史运行目录（包含 runtime.json 与 poc.sqlite），可在此显式绑定；不会影响其他用户目录。
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                aria-label="已有运行目录路径"
                value={customPath}
                onChange={(event) => setCustomPath(event.target.value)}
                spellCheck={false}
                className="min-w-[220px] flex-1 font-mono text-xs"
                placeholder="输入已有运行目录绝对路径"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={Boolean(busy) || !customPath.trim()}
                onClick={() => void act('切换绑定工作目录', () => onBindWorkspace(customPath.trim()))}
              >
                绑定并切换
              </Button>
              {authState.customWorkspaceBound && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={Boolean(busy)}
                  onClick={() => void act('恢复默认工作目录', () => onBindWorkspace(null))}
                >
                  恢复自动生成目录
                </Button>
              )}
            </div>
          </div>
        </details>
      </Card>
    </CardFrame>
  );
}
