import type * as React from 'react';
import { EyeIcon, PowerOffIcon, SettingsIcon } from 'lucide-react';
import type { DesktopPageId } from './AppSidebar';
import { Button } from './ui/button';
import {
  Card,
  CardFrame,
  CardFrameDescription,
  CardFrameHeader,
  CardFrameTitle,
} from './ui/card';

export interface WebAccountBrowserCardProps {
  platformName: string;
  busy: boolean;
  isHeaded: boolean;
  browserConnected: boolean;
  connectorState?: string | undefined;
  calibrated?: boolean | undefined;
  onOpenLoginWindow: () => void;
  onResumeBackground: () => void;
  onCloseBrowser: () => void;
  onNavigate?: ((page: DesktopPageId) => void) | undefined;
}

/** Pure builder + component for secondary web login-window controls and calibration guidance. */
export function renderWebAccountBrowserCard({
  platformName,
  busy,
  isHeaded,
  browserConnected,
  connectorState,
  calibrated,
  onOpenLoginWindow,
  onResumeBackground,
  onCloseBrowser,
  onNavigate,
}: WebAccountBrowserCardProps): React.ReactElement {
  const canClose =
    browserConnected ||
    isHeaded ||
    connectorState === 'OPEN_UNVERIFIED' ||
    connectorState === 'OPEN_IDENTITY_UNVERIFIED' ||
    connectorState === 'ACCOUNT_CHANGED' ||
    connectorState === 'ACCOUNT_IDENTITY_CONFLICT';

  return (
    <CardFrame>
      <CardFrameHeader>
        <CardFrameTitle>{platformName}登录与运行窗口</CardFrameTitle>
        <CardFrameDescription>
          日常默认后台静音运行；登录失效或需要扫码时可打开专属登录窗口，完成后切回后台
        </CardFrameDescription>
      </CardFrameHeader>
      <Card className="space-y-3.5 p-5">
        <p className="text-xs leading-relaxed text-muted-foreground">
          打开登录窗口后，可直接在专属浏览器中扫码或账号登录；完成登录后点击「返回后台静音运行」恢复静默同步与值守。
        </p>

        {calibrated === false && (
          <div className="space-y-2 rounded-xl border border-warning/35 bg-warning/8 p-3 text-xs text-warning-foreground">
            <p className="leading-relaxed">
              该账号尚未绑定真实页面校准配置，目前仅支持打开登录窗口及本地离线验证，已拦截真实外发。如需连接本地已校准目录，可前往「系统设置」切换或绑定工作目录。
            </p>
            {onNavigate && (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => onNavigate('settings')}>
                <SettingsIcon />
                前往系统设置
              </Button>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" disabled={busy || isHeaded} onClick={onOpenLoginWindow}>
            <EyeIcon />
            打开登录窗口
          </Button>
          {isHeaded && (
            <Button size="sm" disabled={busy} onClick={onResumeBackground}>
              返回后台静音运行
            </Button>
          )}
          {canClose && (
            <Button variant="outline" size="sm" disabled={busy} onClick={onCloseBrowser}>
              <PowerOffIcon />
              关闭浏览器
            </Button>
          )}
        </div>
      </Card>
    </CardFrame>
  );
}

export function WebAccountBrowserCard(props: WebAccountBrowserCardProps): React.ReactElement {
  return renderWebAccountBrowserCard(props);
}
