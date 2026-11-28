import { CheckCircle2Icon, FocusIcon, ShieldAlertIcon } from "lucide-react";
import {
  isOfficialApiPlatform,
  platformNames,
  type AccountSummary,
  type Status,
} from "../api";
import { OfficialChannelManagerPanel } from "../OfficialChannelEditor";
import { AccountAvatarSyncCard } from "./AccountAvatarSyncCard";
import { AccountAvatar, PLATFORM_META, PlatformMedallion, normalizePlatformId } from "./PlatformBadge";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Sheet,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "./ui/sheet";

export interface AccountDetailSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  account: AccountSummary | null;
  status: Status;
  busy: string;
  onUpdated: () => Promise<void>;
  onFocusAccount?: ((account: AccountSummary) => void) | undefined;
}

export function AccountDetailSheet({
  open,
  onOpenChange,
  account,
  status,
  busy,
  onUpdated,
  onFocusAccount,
}: AccountDetailSheetProps) {
  const emergencyStopped = Boolean(status.automation?.emergencyStopped);

  if (!account) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetPopup side="right">
          <SheetHeader>
            <SheetTitle>账号详情</SheetTitle>
            <SheetDescription>请先在账号列表中选择一个接入账号。</SheetDescription>
          </SheetHeader>
        </SheetPopup>
      </Sheet>
    );
  }

  const normalized = normalizePlatformId(account.platform);
  const meta = PLATFORM_META[normalized];
  const isOfficial = isOfficialApiPlatform(account.platform);
  const statusBadgeVariant =
    account.status === "ACTIVE"
      ? "success"
      : account.status === "DISCONNECTED"
        ? "secondary"
        : "warning";

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPopup side="right" className="max-w-[520px]">
        <SheetHeader>
          <div className="flex items-center gap-3">
            <AccountAvatar
              label={account.displayLabel}
              platform={account.platform}
              accountRef={account.accountRef}
              size="lg"
              statusDot={account.status === "ACTIVE" ? "online" : "idle"}
            />
            <div className="min-w-0 flex-1">
              <SheetTitle className="flex flex-wrap items-center gap-2 font-heading">
                <span className="truncate">{account.displayLabel}</span>
                <Badge variant={statusBadgeVariant} size="sm">
                  {account.status === "ACTIVE" ? "运行中" : account.status}
                </Badge>
              </SheetTitle>
              <SheetDescription className="mt-1 flex flex-wrap items-center gap-1.5">
                <PlatformMedallion platform={account.platform} size="xs" />
                <span>{platformNames[account.platform] ?? meta.name}</span>
                <span>· {meta.runtimeLabel}</span>
              </SheetDescription>
            </div>
          </div>
        </SheetHeader>

        <SheetPanel className="space-y-4">
          {emergencyStopped && (
            <div className="flex items-center gap-2 rounded-xl border border-destructive/35 bg-destructive/8 px-3.5 py-2.5 text-xs text-destructive-foreground">
              <ShieldAlertIcon className="size-4 shrink-0" />
              <span>全局急停生效中，当前账号自动外发与策略执行已锁定暂停。</span>
            </div>
          )}

          <div className="rounded-xl border border-border/80 bg-card p-3.5">
            <h4 className="mb-2.5 text-xs font-semibold text-foreground">
              账号标识与隔离边界
            </h4>
            <dl className="grid grid-cols-[100px_1fr] gap-x-3 gap-y-2 text-xs">
              <dt className="text-muted-foreground">账号引用 ID</dt>
              <dd className="font-mono text-[11.5px] [overflow-wrap:anywhere]">
                {account.accountRef}
              </dd>
              <dt className="text-muted-foreground">绑定身份 ID</dt>
              <dd className="font-mono text-[11.5px] [overflow-wrap:anywhere]">
                {account.ownId ?? "未绑定（待登录同步）"}
              </dd>
              <dt className="text-muted-foreground">隔离档案目录</dt>
              <dd className="font-mono text-[11.5px] [overflow-wrap:anywhere]">
                {account.profileRef}
              </dd>
              <dt className="text-muted-foreground">自动回复策略</dt>
              <dd className="inline-flex items-center gap-1.5 font-medium text-foreground">
                <CheckCircle2Icon className="size-3.5 text-primary" />
                {account.autoReplyEnabled ? "已在规则内授权" : "仅人工值守 / 收取"}
              </dd>
              <dt className="text-muted-foreground">覆盖消息渠道</dt>
              <dd className="flex flex-wrap gap-1.5">
                {account.capabilities.channels.map(ch => (
                  <Badge key={ch} variant="outline" size="sm">
                    {ch === "DIRECT_MESSAGE" ? "私信会话" : "评论通知"}
                  </Badge>
                ))}
              </dd>
            </dl>
          </div>

          {isOfficial && (
            <OfficialChannelManagerPanel
              account={account}
              disabled={Boolean(busy)}
              emergencyStopped={emergencyStopped}
              onUpdated={onUpdated}
              onOpenWorkbench={() => {
                onFocusAccount?.(account);
                onOpenChange(false);
              }}
            />
          )}

          <AccountAvatarSyncCard
            accountRef={account.accountRef}
            accountLabel={account.displayLabel}
            disabled={Boolean(busy)}
            offline={account.status !== "ACTIVE"}
          />
        </SheetPanel>

        <SheetFooter>
          {onFocusAccount && (
            <Button
              size="sm"
              onClick={() => {
                onFocusAccount(account);
                onOpenChange(false);
              }}
            >
              <FocusIcon className="size-3.5" />
              切换到此账号工作台
            </Button>
          )}
        </SheetFooter>
      </SheetPopup>
    </Sheet>
  );
}
