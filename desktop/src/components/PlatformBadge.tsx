import type * as React from "react";
import {
  CachedAvatar,
  avatarInitial,
  avatarTone,
} from "@/components/CachedAvatar";
import type { AvatarRole } from "@/useAvatarPreview";
import { cn } from "@/lib/utils";

export type PlatformId =
  | "douyin"
  | "wecom_aibot"
  | "wechat_kf"
  | "xiaohongshu"
  | "bilibili"
  | "wechat_personal"
  | "mock";

export interface PlatformMeta {
  id: PlatformId;
  name: string;
  short: string;
  tileBg: string;
  tileFg: string;
  runtimeLabel: string;
  runtimeKind: "WEB_HEADLESS" | "OFFICIAL_API" | "FOREGROUND_UIA" | "MOCK";
}

export const PLATFORM_META: Record<PlatformId, PlatformMeta> = {
  douyin: {
    id: "douyin",
    name: "抖音",
    short: "抖",
    tileBg: "bg-[#1f2423] dark:bg-[#2b3331]",
    tileFg: "text-[#faf9f5]",
    runtimeLabel: "后台静音网页",
    runtimeKind: "WEB_HEADLESS",
  },
  wecom_aibot: {
    id: "wecom_aibot",
    name: "企业微信",
    short: "企",
    tileBg: "bg-[#2563a8]/16 dark:bg-[#4b8fd9]/24",
    tileFg: "text-[#1d4f8a] dark:text-[#8ec2f5]",
    runtimeLabel: "官方接口直连",
    runtimeKind: "OFFICIAL_API",
  },
  wechat_kf: {
    id: "wechat_kf",
    name: "微信客服",
    short: "客",
    tileBg: "bg-[#158059]/16 dark:bg-[#1ea674]/24",
    tileFg: "text-[#0e6043] dark:text-[#68dca9]",
    runtimeLabel: "官方接口直连",
    runtimeKind: "OFFICIAL_API",
  },
  xiaohongshu: {
    id: "xiaohongshu",
    name: "小红书",
    short: "红",
    tileBg: "bg-[#c83e36]/15 dark:bg-[#e0564e]/24",
    tileFg: "text-[#a82c25] dark:text-[#f29690]",
    runtimeLabel: "后台网页轮巡",
    runtimeKind: "WEB_HEADLESS",
  },
  bilibili: {
    id: "bilibili",
    name: "B 站",
    short: "B",
    tileBg: "bg-[#c2547d]/16 dark:bg-[#e0729b]/24",
    tileFg: "text-[#9a355b] dark:text-[#f39ebe]",
    runtimeLabel: "后台网页轮巡",
    runtimeKind: "WEB_HEADLESS",
  },
  wechat_personal: {
    id: "wechat_personal",
    name: "个人微信",
    short: "微",
    tileBg: "bg-[#4f7a56]/17 dark:bg-[#6ca175]/24",
    tileFg: "text-[#365a3c] dark:text-[#98cf9f]",
    runtimeLabel: "前台受限通道",
    runtimeKind: "FOREGROUND_UIA",
  },
  mock: {
    id: "mock",
    name: "合成验证",
    short: "测",
    tileBg: "bg-muted",
    tileFg: "text-muted-foreground",
    runtimeLabel: "合成验证通道",
    runtimeKind: "MOCK",
  },
};

const PLATFORM_ALIASES: Record<string, PlatformId> = {
  douyin: "douyin",
  wecom: "wecom_aibot",
  wecom_aibot: "wecom_aibot",
  wxkf: "wechat_kf",
  wechat_kf: "wechat_kf",
  xiaohongshu: "xiaohongshu",
  xhs: "xiaohongshu",
  bilibili: "bilibili",
  wechat_personal: "wechat_personal",
  mock: "mock",
};

export function normalizePlatformId(platform: string | null | undefined): PlatformId {
  const key = (platform ?? "").trim().toLowerCase();
  return PLATFORM_ALIASES[key] ?? "douyin";
}

function PlatformGlyph({ platform, size = 12 }: { platform: PlatformId; size?: number }) {
  switch (platform) {
    case "douyin":
      return (
        <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9.5 3v6.5a2.5 2.5 0 1 1-1.8-2.4" />
          <path d="M9.5 3.2c.8 1.5 2 2.3 3.5 2.4" />
        </svg>
      );
    case "wecom_aibot":
      return (
        <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.5" y="3" width="11" height="9" rx="2.5" />
          <path d="M5.5 7.5h5M8 5.5v4" />
        </svg>
      );
    case "wechat_kf":
      return (
        <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.5 9V7.8a4.5 4.5 0 0 1 9 0V9" />
          <rect x="2.2" y="8.5" width="2.4" height="3.8" rx="1" />
          <rect x="11.4" y="8.5" width="2.4" height="3.8" rx="1" />
          <path d="M12.5 12.2c0 1-.8 1.6-2 1.6H8.8" />
        </svg>
      );
    case "xiaohongshu":
      return (
        <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 2.8h8a1 1 0 0 1 1 1v9.4l-5-2.6-5 2.6V3.8a1 1 0 0 1 1-1Z" />
        </svg>
      );
    case "bilibili":
      return (
        <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m5.5 2.5 1.8 2M10.5 2.5l-1.8 2" />
          <rect x="2.3" y="4.8" width="11.4" height="8.2" rx="2.2" />
          <path d="M6 8.3v1.4M10 8.3v1.4" />
        </svg>
      );
    case "wechat_personal":
      return (
        <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M13 8.2c0 2.1-2.2 3.8-5 3.8-.7 0-1.4-.1-2-.3L3.2 13l.7-2.2A3.6 3.6 0 0 1 3 8.2c0-2.1 2.2-3.8 5-3.8s5 1.7 5 3.8Z" />
        </svg>
      );
    case "mock":
      return (
        <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5" />
          <path d="M6 8h4M8 6v4" />
        </svg>
      );
  }
}

export function PlatformMedallion({
  platform,
  size = "sm",
}: {
  platform: string;
  size?: "xs" | "sm" | "md";
}): React.ReactElement {
  const id = normalizePlatformId(platform);
  const meta = PLATFORM_META[id];
  const dims =
    size === "xs"
      ? "size-4 rounded-[5px]"
      : size === "md"
        ? "size-7 rounded-lg"
        : "size-5.5 rounded-md";
  const gSize = size === "xs" ? 9 : size === "md" ? 15 : 12;
  return (
    <span
      title={meta.name}
      className={cn(
        "inline-flex shrink-0 items-center justify-center ring-1 ring-black/6 dark:ring-white/10",
        dims,
        meta.tileBg,
        meta.tileFg,
      )}
    >
      <PlatformGlyph platform={id} size={gSize} />
    </span>
  );
}

interface AvatarFrameProps {
  role: AvatarRole;
  name: string;
  platform: string;
  avatarKey?: string | null | undefined;
  accountRef?: string | null | undefined;
  size?: "xs" | "sm" | "md" | "lg";
  showPlatform?: boolean;
  unreadCount?: number;
  unreadDot?: boolean;
  statusDot?: "online" | "warn" | "idle" | "error";
  fallbackText?: string;
}

function AvatarFrame({
  role,
  name,
  platform,
  avatarKey,
  accountRef,
  size = "md",
  showPlatform = true,
  unreadCount,
  unreadDot,
  statusDot,
  fallbackText,
}: AvatarFrameProps): React.ReactElement {
  const id = normalizePlatformId(platform);
  const box =
    size === "xs"
      ? "size-7 rounded-lg text-[11px]"
      : size === "sm"
        ? role === "ACCOUNT"
          ? "size-7 rounded-lg text-xs"
          : "size-9 rounded-xl text-[13px]"
        : size === "lg"
          ? "size-12 rounded-2xl text-base"
          : role === "ACCOUNT"
            ? "size-9 rounded-xl text-[13px]"
            : "size-10 rounded-xl text-sm";

  return (
    <div className="relative inline-flex shrink-0">
      <CachedAvatar
        role={role}
        avatarKey={avatarKey}
        accountRef={accountRef}
        fallbackText={fallbackText ?? avatarInitial(name, role === "ACCOUNT" ? PLATFORM_META[id].short : "客")}
        alt={name}
        className={cn("font-semibold ring-1 ring-black/8 dark:ring-white/12", box)}
        fallbackClassName={role === "ACCOUNT" ? "bg-primary/12 text-primary" : avatarTone(name)}
      />
      {showPlatform && size !== "xs" && (
        <span className="absolute -right-1 -bottom-1 rounded-[6px] bg-card p-[1.5px] shadow-xs ring-1 ring-black/5 dark:ring-white/10">
          <PlatformMedallion platform={id} size="xs" />
        </span>
      )}
      {Boolean(unreadCount && unreadCount > 0) ? (
        <span className="absolute -top-1 -left-1 inline-flex min-w-[16px] items-center justify-center rounded-full bg-primary px-1 text-[9.5px] font-semibold leading-[15px] text-primary-foreground shadow-xs ring-2 ring-card tabular-nums">
          {unreadCount! > 99 ? "99+" : unreadCount}
        </span>
      ) : unreadDot ? (
        <span
          aria-label="未读"
          className="unread-dot absolute -top-0.5 -left-0.5 size-2.5 rounded-full bg-primary ring-2 ring-card"
        />
      ) : null}
      {statusDot && (
        <span
          className={cn(
            "absolute -top-0.5 -left-0.5 size-2 rounded-full ring-2 ring-sidebar",
            statusDot === "online"
              ? "bg-success"
              : statusDot === "warn"
                ? "bg-warning"
                : statusDot === "error"
                  ? "bg-destructive"
                  : "bg-muted-foreground/60",
          )}
        />
      )}
    </div>
  );
}

export function ContactAvatar(props: Omit<AvatarFrameProps, "role">): React.ReactElement {
  return <AvatarFrame role="CUSTOMER" {...props} />;
}

export function AccountAvatar(
  props: Omit<AvatarFrameProps, "role" | "name"> & { label: string },
): React.ReactElement {
  return <AvatarFrame role="ACCOUNT" name={props.label} {...props} />;
}
