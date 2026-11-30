export type PlatformId =
  | "douyin"
  | "wecom-aibot"
  | "wechat-kf"
  | "xiaohongshu"
  | "bilibili"
  | "wechat-personal"
  | "mock-platform"
  | "unknown";

export interface PlatformMeta {
  id: PlatformId;
  name: string;
  short: string;
  tileBg: string;
  tileFg: string;
  runtimeLabel: string;
  runtimeKind: "WEB_HEADLESS" | "OFFICIAL_API" | "FOREGROUND_UIA" | "MOCK" | "UNKNOWN";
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
  "wecom-aibot": {
    id: "wecom-aibot",
    name: "企业微信",
    short: "企",
    tileBg: "bg-[#2563a8]/16 dark:bg-[#4b8fd9]/24",
    tileFg: "text-[#1d4f8a] dark:text-[#8ec2f5]",
    runtimeLabel: "官方接口直连",
    runtimeKind: "OFFICIAL_API",
  },
  "wechat-kf": {
    id: "wechat-kf",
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
  "wechat-personal": {
    id: "wechat-personal",
    name: "个人微信",
    short: "微",
    tileBg: "bg-[#4f7a56]/17 dark:bg-[#6ca175]/24",
    tileFg: "text-[#365a3c] dark:text-[#98cf9f]",
    runtimeLabel: "前台受限通道",
    runtimeKind: "FOREGROUND_UIA",
  },
  "mock-platform": {
    id: "mock-platform",
    name: "合成验证",
    short: "测",
    tileBg: "bg-muted",
    tileFg: "text-muted-foreground",
    runtimeLabel: "合成验证通道",
    runtimeKind: "MOCK",
  },
  unknown: {
    id: "unknown",
    name: "其他平台",
    short: "他",
    tileBg: "bg-muted",
    tileFg: "text-muted-foreground",
    runtimeLabel: "待识别通道",
    runtimeKind: "UNKNOWN",
  },
};

const PLATFORM_ALIASES: Record<string, PlatformId> = {
  douyin: "douyin",
  wecom: "wecom-aibot",
  wecom_aibot: "wecom-aibot",
  "wecom-aibot": "wecom-aibot",
  wxkf: "wechat-kf",
  wechat_kf: "wechat-kf",
  "wechat-kf": "wechat-kf",
  xiaohongshu: "xiaohongshu",
  xhs: "xiaohongshu",
  bilibili: "bilibili",
  wechat_personal: "wechat-personal",
  "wechat-personal": "wechat-personal",
  mock: "mock-platform",
  "mock-platform": "mock-platform",
};

export function normalizePlatformId(platform: string | null | undefined): PlatformId {
  const key = (platform ?? "").trim().toLowerCase();
  if (!key) return "unknown";
  return PLATFORM_ALIASES[key] ?? "unknown";
}
