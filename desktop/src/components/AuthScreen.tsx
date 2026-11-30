import * as React from 'react';
import {
  AlertCircleIcon,
  EyeIcon,
  EyeOffIcon,
  MoonIcon,
  RefreshCwIcon,
  ServerIcon,
  ShieldCheckIcon,
  SunIcon,
} from 'lucide-react';
import { BrandTile, BrandWordmark } from '@/components/BrandLogo';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardFrame,
  CardFrameDescription,
  CardFrameHeader,
  CardFrameTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import type { AuthHealthState } from '@/useAuthSession';
import { DEFAULT_AUTH_SERVER_URL } from '../../../src/contracts/auth.js';

export interface AuthScreenProps {
  serverUrl: string;
  health: AuthHealthState;
  busy: string;
  error: string;
  version: string;
  theme?: 'light' | 'dark';
  onToggleTheme?: () => void;
  onLogin: (input: { identifier: string; password: string; remember: boolean; serverUrl?: string }) => void;
  onRegister: (input: {
    username: string;
    email?: string;
    phone?: string;
    password: string;
    remember: boolean;
    serverUrl?: string;
  }) => void;
  onSaveServerUrl: (serverUrl: string) => void;
  onCheckHealth: (serverUrl?: string) => void;
}

export function AuthScreen({
  serverUrl,
  health,
  busy,
  error,
  version,
  theme = 'light',
  onToggleTheme,
  onLogin,
  onRegister,
  onSaveServerUrl,
  onCheckHealth,
}: AuthScreenProps): React.ReactElement {
  const [mode, setMode] = React.useState<'login' | 'register'>('login');
  const [identifier, setIdentifier] = React.useState('');
  const [username, setUsername] = React.useState('');
  const [email, setEmail] = React.useState('');
  const [phone, setPhone] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [remember, setRemember] = React.useState(true);
  const [showPassword, setShowPassword] = React.useState(false);
  const [localError, setLocalError] = React.useState('');
  const [serverDraft, setServerDraft] = React.useState(serverUrl || DEFAULT_AUTH_SERVER_URL);
  const [serverPanelOpen, setServerPanelOpen] = React.useState(health === 'offline');

  React.useEffect(() => {
    if (serverUrl) setServerDraft(serverUrl);
  }, [serverUrl]);

  React.useEffect(() => {
    if (health === 'offline') setServerPanelOpen(true);
  }, [health]);

  const effectiveError = localError || error;
  const trimmedServer = serverDraft.trim();
  const canSubmitLogin = Boolean(identifier.trim()) && Boolean(password) && !busy;
  const canSubmitRegister =
    Boolean(username.trim()) &&
    (Boolean(email.trim()) || Boolean(phone.trim())) &&
    Boolean(password) &&
    Boolean(confirmPassword) &&
    !busy;

  function switchMode(next: 'login' | 'register') {
    setMode(next);
    setLocalError('');
    setPassword('');
    setConfirmPassword('');
  }

  function handleLoginSubmit(event: React.FormEvent) {
    event.preventDefault();
    setLocalError('');
    if (!identifier.trim()) {
      setLocalError('请输入用户名、邮箱或手机号。');
      return;
    }
    if (!password) {
      setLocalError('请输入登录密码。');
      return;
    }
    onLogin({
      identifier: identifier.trim(),
      password,
      remember,
      ...(trimmedServer && trimmedServer !== serverUrl ? { serverUrl: trimmedServer } : {}),
    });
  }

  function handleRegisterSubmit(event: React.FormEvent) {
    event.preventDefault();
    setLocalError('');
    if (!username.trim()) {
      setLocalError('请输入用户名。');
      return;
    }
    if (!email.trim() && !phone.trim()) {
      setLocalError('请至少填写邮箱或手机号中的一项。');
      return;
    }
    if (password !== confirmPassword) {
      setLocalError('两次输入的密码不一致，请重新核对。');
      return;
    }
    onRegister({
      username: username.trim(),
      ...(email.trim() ? { email: email.trim() } : {}),
      ...(phone.trim() ? { phone: phone.trim() } : {}),
      password,
      remember,
      ...(trimmedServer && trimmedServer !== serverUrl ? { serverUrl: trimmedServer } : {}),
    });
  }

  const healthDot =
    health === 'online'
      ? 'bg-success'
      : health === 'offline'
        ? 'bg-destructive'
        : 'bg-muted-foreground/60';
  const healthText =
    health === 'online' ? '认证服务在线' : health === 'offline' ? '认证服务未连接' : '正在检测服务';
  const effectiveServerUrl = trimmedServer || serverUrl || DEFAULT_AUTH_SERVER_URL;
  const isLanPlainHttp = /^http:\/\/(?!(?:127\.0\.0\.1|localhost|\[::1\])(?:[:/]|$))/iu.test(effectiveServerUrl);

  return (
    <main className="relative flex min-h-screen w-full flex-col items-center justify-center overflow-y-auto bg-sidebar px-6 py-10 text-foreground">
      {onToggleTheme && (
        <div className="fixed top-4 right-5">
          <Button
            variant="outline"
            size="icon-xs"
            aria-label="切换浅色/深色主题"
            title={theme === 'dark' ? '切换浅色模式' : '切换深色模式'}
            onClick={onToggleTheme}
          >
            {theme === 'dark' ? <SunIcon aria-hidden="true" /> : <MoonIcon aria-hidden="true" />}
          </Button>
        </div>
      )}

      <div className="w-full max-w-[464px] space-y-5">
        <div className="flex flex-col items-center gap-2.5 text-center">
          <BrandTile size={44} />
          <BrandWordmark height={18} className="text-foreground" />
          <p className="text-xs text-muted-foreground">
            多平台智能客服工作台 · 登录即自动挂载专属工作区
          </p>
        </div>

        <CardFrame>
          <CardFrameHeader className="gap-y-2">
            <div className="flex w-full items-center justify-between gap-2">
              <Badge variant="secondary" size="sm">
                账号登录 · 自动工作区
              </Badge>
              <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <span className={cn('size-1.5 rounded-full', healthDot)} />
                <span>{healthText}</span>
              </span>
            </div>
            <CardFrameTitle render={<h1 />} className="font-heading text-base text-foreground">
              {mode === 'login' ? '登录你的 inbora 账号' : '注册新的 inbora 账号'}
            </CardFrameTitle>
            <CardFrameDescription className="text-xs leading-relaxed">
              {mode === 'login'
                ? '支持使用用户名、邮箱或手机号登录，登录后自动进入个人工作区。'
                : '支持绑定邮箱或手机号，系统会为你自动创建本机独立数据目录。'}
            </CardFrameDescription>
          </CardFrameHeader>

          <Card className="space-y-4 p-5">
            <div
              role="tablist"
              aria-label="登录或注册模式切换"
              className="grid grid-cols-2 gap-1 rounded-xl border border-border/75 bg-muted/45 p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'login'}
                onClick={() => switchMode('login')}
                className={cn(
                  'h-8 cursor-pointer rounded-lg text-xs font-medium transition-colors',
                  mode === 'login'
                    ? 'bg-card text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                登录
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'register'}
                onClick={() => switchMode('register')}
                className={cn(
                  'h-8 cursor-pointer rounded-lg text-xs font-medium transition-colors',
                  mode === 'register'
                    ? 'bg-card text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                注册新账号
              </button>
            </div>

            {mode === 'login' ? (
              <form className="space-y-3.5" onSubmit={handleLoginSubmit}>
                <div className="space-y-1.5">
                  <label htmlFor="auth-identifier" className="block text-xs font-medium text-foreground">
                    账号（用户名 / 邮箱 / 手机号）
                  </label>
                  <Input
                    id="auth-identifier"
                    value={identifier}
                    onChange={(event) => setIdentifier(event.target.value)}
                    autoComplete="username"
                    spellCheck={false}
                    placeholder="输入用户名、邮箱或手机号"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="auth-login-password" className="block text-xs font-medium text-foreground">
                    密码
                  </label>
                  <div className="relative">
                    <Input
                      id="auth-login-password"
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      autoComplete="current-password"
                      className="pr-9"
                      placeholder="输入登录密码"
                    />
                    <button
                      type="button"
                      aria-label={showPassword ? '隐藏密码' : '显示密码'}
                      onClick={() => setShowPassword((prev) => !prev)}
                      className="absolute inset-y-0 right-0 inline-flex w-9 cursor-pointer items-center justify-center text-muted-foreground hover:text-foreground"
                    >
                      {showPassword ? <EyeOffIcon className="size-4" /> : <EyeIcon className="size-4" />}
                    </button>
                  </div>
                </div>

                <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={remember}
                    onChange={(event) => setRemember(event.target.checked)}
                    className="size-4 cursor-pointer rounded accent-primary"
                  />
                  <span>记住登录状态（本机加密保存会话）</span>
                </label>

                {isLanPlainHttp && (
                  <p className="rounded-lg border border-warning/35 bg-warning/8 px-2.5 py-1.5 text-[11px] leading-relaxed text-warning-foreground">
                    提示：当前认证服务使用局域网 HTTP 明文传输，仅建议在可信内网使用；外网或云端请使用 HTTPS。
                  </p>
                )}

                {effectiveError && (
                  <Alert variant="error">
                    <AlertCircleIcon aria-hidden="true" />
                    <AlertDescription className="text-xs text-destructive-foreground">
                      {effectiveError}
                    </AlertDescription>
                  </Alert>
                )}

                <Button type="submit" size="default" className="w-full" disabled={!canSubmitLogin}>
                  {busy || '登录并进入工作台'}
                </Button>
              </form>
            ) : (
              <form className="space-y-3.5" onSubmit={handleRegisterSubmit}>
                <div className="space-y-1.5">
                  <label htmlFor="auth-register-username" className="block text-xs font-medium text-foreground">
                    用户名
                  </label>
                  <Input
                    id="auth-register-username"
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    autoComplete="username"
                    spellCheck={false}
                    placeholder="3 至 32 位字母、数字、点或下划线"
                  />
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label htmlFor="auth-register-email" className="block text-xs font-medium text-foreground">
                      邮箱（与手机至少填一项）
                    </label>
                    <Input
                      id="auth-register-email"
                      type="email"
                      value={email}
                      onChange={(event) => setEmail(event.target.value)}
                      autoComplete="email"
                      spellCheck={false}
                      placeholder="name@example.com"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="auth-register-phone" className="block text-xs font-medium text-foreground">
                      手机号（与邮箱至少填一项）
                    </label>
                    <Input
                      id="auth-register-phone"
                      type="tel"
                      value={phone}
                      onChange={(event) => setPhone(event.target.value)}
                      autoComplete="tel"
                      spellCheck={false}
                      placeholder="13800138000"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="auth-register-password" className="block text-xs font-medium text-foreground">
                    设置密码
                  </label>
                  <div className="relative">
                    <Input
                      id="auth-register-password"
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      autoComplete="new-password"
                      className="pr-9"
                      placeholder="至少 8 位，需含字母与数字或符号"
                    />
                    <button
                      type="button"
                      aria-label={showPassword ? '隐藏密码' : '显示密码'}
                      onClick={() => setShowPassword((prev) => !prev)}
                      className="absolute inset-y-0 right-0 inline-flex w-9 cursor-pointer items-center justify-center text-muted-foreground hover:text-foreground"
                    >
                      {showPassword ? <EyeOffIcon className="size-4" /> : <EyeIcon className="size-4" />}
                    </button>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="auth-register-confirm" className="block text-xs font-medium text-foreground">
                    确认密码
                  </label>
                  <Input
                    id="auth-register-confirm"
                    type={showPassword ? 'text' : 'password'}
                    value={confirmPassword}
                    onChange={(event) => setConfirmPassword(event.target.value)}
                    autoComplete="new-password"
                    placeholder="再次输入密码"
                  />
                </div>

                <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={remember}
                    onChange={(event) => setRemember(event.target.checked)}
                    className="size-4 cursor-pointer rounded accent-primary"
                  />
                  <span>注册后记住登录状态</span>
                </label>

                <div className="flex items-start gap-2 rounded-xl border border-border/70 bg-background/75 px-3 py-2 text-[11.5px] leading-relaxed text-muted-foreground">
                  <ShieldCheckIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-primary" />
                  <span>
                    登录时无需选择路径，系统将自动为当前账号创建并隔离本机工作目录。
                  </span>
                </div>

                {isLanPlainHttp && (
                  <p className="rounded-lg border border-warning/35 bg-warning/8 px-2.5 py-1.5 text-[11px] leading-relaxed text-warning-foreground">
                    提示：当前认证服务使用局域网 HTTP 明文传输，仅建议在可信内网使用；外网或云端请使用 HTTPS。
                  </p>
                )}

                {isLanPlainHttp && (
                  <p className="rounded-lg border border-warning/35 bg-warning/8 px-2.5 py-1.5 text-[11px] leading-relaxed text-warning-foreground">
                    提示：当前认证服务使用局域网 HTTP 明文传输，仅建议在可信内网使用；外网或云端请使用 HTTPS。
                  </p>
                )}

                {effectiveError && (
                  <Alert variant="error">
                    <AlertCircleIcon aria-hidden="true" />
                    <AlertDescription className="text-xs text-destructive-foreground">
                      {effectiveError}
                    </AlertDescription>
                  </Alert>
                )}

                <Button type="submit" size="default" className="w-full" disabled={!canSubmitRegister}>
                  {busy || '注册并创建工作区'}
                </Button>
              </form>
            )}

            <details
              open={serverPanelOpen}
              onToggle={(event) => setServerPanelOpen(event.currentTarget.open)}
              className="rounded-xl border border-border/75 bg-muted/30 px-3 py-2.5 text-xs"
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-medium text-foreground select-none">
                <span className="inline-flex items-center gap-1.5">
                  <ServerIcon aria-hidden="true" className="size-3.5 text-primary" />
                  <span>认证服务端连接</span>
                </span>
                <span className="font-mono text-[11px] font-normal text-muted-foreground">
                  {serverUrl || DEFAULT_AUTH_SERVER_URL}
                </span>
              </summary>
              <div className="mt-3 space-y-2.5 border-t border-border/60 pt-2.5">
                {health === 'offline' && (
                  <p className="text-[11.5px] leading-relaxed text-destructive-foreground">
                    当前无法连接认证服务端。本地部署请先运行 <code className="font-mono">pnpm auth:server</code>，或填写局域网 / 云端地址。
                  </p>
                )}
                <div className="flex items-center gap-2">
                  <Input
                    aria-label="认证服务端地址"
                    value={serverDraft}
                    onChange={(event) => setServerDraft(event.target.value)}
                    spellCheck={false}
                    className="font-mono text-xs"
                    placeholder={DEFAULT_AUTH_SERVER_URL}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={Boolean(busy) || !trimmedServer}
                    onClick={() => onSaveServerUrl(trimmedServer)}
                  >
                    保存
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    aria-label="检测认证服务连通性"
                    title="检测连通性"
                    disabled={Boolean(busy)}
                    onClick={() => onCheckHealth(trimmedServer || undefined)}
                  >
                    <RefreshCwIcon className={health === 'checking' ? 'animate-spin' : ''} />
                  </Button>
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  支持本机或局域网 HTTP 地址；迁移云端后可切换为公网 HTTPS 地址。
                </p>
                {isLanPlainHttp && (
                  <p className="text-[11px] leading-relaxed text-warning-foreground">
                    提示：当前使用局域网 HTTP 明文传输，仅建议在可信内网使用；外网或云端部署请使用 HTTPS。
                  </p>
                )}
              </div>
            </details>
          </Card>
        </CardFrame>

        <p className="text-center text-[11px] text-muted-foreground tabular-nums">
          版本 {version || '读取中'} · 业务数据与浏览器会话按用户自动隔离保存在本机
        </p>
      </div>
    </main>
  );
}
