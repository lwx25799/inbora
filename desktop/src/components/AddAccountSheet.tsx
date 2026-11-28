import { useState } from "react";
import { GlobeIcon, LockKeyholeIcon, PlusCircleIcon } from "lucide-react";
import {
  DOUYIN_PLATFORM_ID,
  WECHAT_KF_PLATFORM_ID,
  WECOM_AIBOT_PLATFORM_ID,
  isOfficialApiPlatform,
  platformNames,
  type AccountSummary,
  type AddableWebPlatformId,
  type OfficialApiPlatformId,
} from "../api";
import { OfficialChannelCreator } from "../OfficialChannelCreator";
import { WebChannelCreator } from "../WebChannelCreator";
import { browserState as formatBrowserState } from "../presentation";
import { PLATFORM_META, PlatformMedallion, type PlatformId } from "./PlatformBadge";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "./ui/sheet";
import { cn } from "../lib/utils";

export interface AddAccountSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  runtime: string;
  disabled: boolean;
  emergencyStopped?: boolean;
  browserState?: string;
  accounts?: AccountSummary[] | undefined;
  onOpenDouyinLogin?: ((account: AccountSummary) => Promise<boolean | void>) | undefined;
  onAccountCreated?: ((notice: string, account?: AccountSummary) => Promise<void>) | undefined;
}

const SELECTABLE_PLATFORMS: PlatformId[] = [
  "douyin",
  "wecom-aibot",
  "wechat-kf",
  "xiaohongshu",
  "bilibili",
  "wechat-personal",
];

export function AddAccountSheet({
  open,
  onOpenChange,
  runtime,
  disabled,
  emergencyStopped = false,
  browserState,
  accounts,
  onOpenDouyinLogin,
  onAccountCreated,
}: AddAccountSheetProps) {
  const [selectedPlatform, setSelectedPlatform] = useState<PlatformId>("douyin");
  const [douyinManualForm, setDouyinManualForm] = useState(false);

  const selectedMeta = PLATFORM_META[selectedPlatform];
  const isOfficial = isOfficialApiPlatform(selectedPlatform);
  const activeDouyinAccount = accounts?.find(
    account => account.platform === DOUYIN_PLATFORM_ID && account.status === "ACTIVE",
  );
  const needsNewDouyinAccount = Boolean(accounts && !activeDouyinAccount);
  const isWebExtra =
    selectedPlatform === "xiaohongshu" ||
    selectedPlatform === "bilibili" ||
    (selectedPlatform === "douyin" && (douyinManualForm || needsNewDouyinAccount));
  const creatorPlatform: AddableWebPlatformId | undefined =
    selectedPlatform === "xiaohongshu" ||
    selectedPlatform === "bilibili" ||
    selectedPlatform === "douyin"
      ? selectedPlatform
      : undefined;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPopup side="right" className="max-w-[540px]">
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2 font-heading">
            <PlusCircleIcon className="size-4.5 text-primary" />
            接入平台账号
          </SheetTitle>
          <SheetDescription>
            选择渠道接入方式；所有网页通道均在本地专属隔离工作区运行，凭据仅保存于本机。
          </SheetDescription>
        </SheetHeader>

        <SheetPanel className="space-y-4">
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
            {SELECTABLE_PLATFORMS.map(id => {
              const meta = PLATFORM_META[id];
              const active = selectedPlatform === id;
              const isWechatPersonal = id === "wechat-personal";
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setSelectedPlatform(id);
                    setDouyinManualForm(false);
                  }}
                  className={cn(
                    "flex cursor-pointer flex-col items-start gap-2 rounded-xl border p-3 text-left transition-colors",
                    active
                      ? "border-primary/60 bg-primary/6 ring-1 ring-primary/20"
                      : "border-border/80 bg-card hover:border-border hover:bg-muted/45",
                  )}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <PlatformMedallion platform={id} size="md" />
                    {isWechatPersonal ? (
                      <Badge variant="outline" size="sm">
                        待接入
                      </Badge>
                    ) : (
                      <span className="text-[10.5px] text-muted-foreground">
                        {meta.runtimeLabel}
                      </span>
                    )}
                  </div>
                  <div>
                    <div className="text-[13px] font-semibold text-foreground">
                      {meta.name}
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      {platformNames[id] ?? meta.name}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="rounded-xl border border-border/85 bg-card p-4 space-y-3">
            <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2.5">
              <div className="flex items-center gap-2">
                <PlatformMedallion platform={selectedPlatform} size="sm" />
                <span className="text-sm font-semibold text-foreground">
                  {selectedMeta.name}
                </span>
              </div>
              <Badge variant="secondary" size="sm">
                {selectedMeta.runtimeLabel}
              </Badge>
            </div>

            {selectedPlatform === DOUYIN_PLATFORM_ID && !douyinManualForm && activeDouyinAccount && (
              <div className="space-y-3 text-xs leading-relaxed text-muted-foreground">
                <p>
                  已接入抖音账号支持一键拉起本地隔离登录窗口完成扫码授权；如需补充多抖音号独立通道，也可展开账号登记表单。
                </p>
                <div className="rounded-lg border border-border/75 bg-muted/35 px-3 py-2 text-[11.5px] text-foreground/85">
                  当前可用抖音账号：{activeDouyinAccount.displayLabel} · 页面状态：
                  {browserState ? formatBrowserState(browserState, emergencyStopped) : "尚未开启"}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {onOpenDouyinLogin && (
                    <Button
                      size="sm"
                      disabled={disabled}
                      onClick={() =>
                        void onOpenDouyinLogin(activeDouyinAccount).then(ok => {
                          if (ok !== false) onOpenChange(false);
                        })
                      }
                    >
                      <GlobeIcon className="size-3.5" />
                      打开抖音扫码登录窗口
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => setDouyinManualForm(true)}
                  >
                    登记独立抖音账号
                  </Button>
                </div>
              </div>
            )}

            {isWebExtra && (
              <>
                {selectedPlatform === DOUYIN_PLATFORM_ID && needsNewDouyinAccount && (
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    当前工作区尚未接入个人抖音账号，请先登记独立抖音账号，完成后即可打开扫码登录窗口。
                  </p>
                )}
                <WebChannelCreator
                  key={selectedPlatform}
                  runtime={runtime}
                  disabled={disabled}
                  initialPlatform={creatorPlatform}
                  onRegistered={async (notice, account) => {
                    await onAccountCreated?.(notice, account);
                    onOpenChange(false);
                  }}
                  onClose={() => {
                    if (selectedPlatform === DOUYIN_PLATFORM_ID && !needsNewDouyinAccount) {
                      setDouyinManualForm(false);
                    } else {
                      onOpenChange(false);
                    }
                  }}
                />
              </>
            )}

            {isOfficial && (
              <div className="space-y-2.5">
                <p className="text-[11.5px] text-muted-foreground">
                  官方通道免浏览器稳定运行；已预选「
                  {selectedPlatform === WECOM_AIBOT_PLATFORM_ID ? "企业微信" : selectedPlatform === WECHAT_KF_PLATFORM_ID ? "微信客服" : selectedMeta.name}
                  」，请填写官方凭据并保存。
                </p>
                <OfficialChannelCreator
                  key={selectedPlatform}
                  disabled={disabled}
                  initialPlatform={selectedPlatform as OfficialApiPlatformId}
                  onRegistered={async (notice, _accountRef) => {
                    await onAccountCreated?.(notice);
                    onOpenChange(false);
                  }}
                  onClose={() => onOpenChange(false)}
                />
              </div>
            )}

            {selectedPlatform === "wechat-personal" && (
              <div className="space-y-2.5 rounded-lg border border-dashed border-border bg-muted/30 p-3.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                    <LockKeyholeIcon className="size-3.5 text-muted-foreground" />
                    个人微信前台受限通道
                  </span>
                  <Badge variant="outline" size="sm">
                    待接入
                  </Badge>
                </div>
                <p className="leading-relaxed text-muted-foreground">
                  个人微信 4.x 仅在后续阶段通过系统标准辅助接口进行受限协同，严禁进程读取与非官方注入；当前版本尚未启用该通道接入。
                </p>
              </div>
            )}
          </div>
        </SheetPanel>
      </SheetPopup>
    </Sheet>
  );
}
