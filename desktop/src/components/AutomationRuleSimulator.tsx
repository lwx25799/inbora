import { useState } from "react";
import { FlaskConicalIcon, ShieldAlertIcon, ShieldCheckIcon, SparklesIcon } from "lucide-react";
import { Badge } from "./ui/badge";
import { Card } from "./ui/card";

export interface AutomationRuleSimulatorProps {
  enabled: boolean;
  mode: string;
  paused?: boolean;
  emergencyStopped: boolean;
  excludeWords?: string[];
  rulesText?: string;
}

const REDLINE_KEYWORDS = ["微信", "v信", "加微", "wx", "转账", "线下", "返现", "手机号", "投诉", "退款", "差评"];
const PRESET_INPUTS = [
  { label: "常规售后", text: "你好，拍下大概几天发货？" },
  { label: "敏感引流", text: "方便加个微信发我报价单吗" },
  { label: "负向投诉", text: "这批质量不行我要申请退款和差评" },
  { label: "普通互动", text: "视频拍得很有质感，已关注支持！" },
];

export function AutomationRuleSimulator({
  enabled,
  mode,
  paused = false,
  emergencyStopped,
  excludeWords = [],
  rulesText = "",
}: AutomationRuleSimulatorProps) {
  const [sampleInput, setSampleInput] = useState("你好，拍下大概几天发货？");
  const normalized = sampleInput.trim().toLowerCase();

  const hitCustomWord = excludeWords.find(
    w => w.trim() && normalized.includes(w.trim().toLowerCase()),
  );
  const hitRedline = REDLINE_KEYWORDS.find(k => normalized.includes(k.toLowerCase()));
  const hitRuleText =
    rulesText.trim() &&
    rulesText
      .split(/[\n,，;；]/u)
      .map(s => s.trim())
      .filter(s => s.length >= 2 && s.length <= 12)
      .find(token => normalized.includes(token.toLowerCase()));

  let outcomeVariant: "error" | "warning" | "success" | "secondary" = "success";
  let outcomeTitle = "可进入检索与拟稿流水线";
  let outcomeDetail =
    "消息未命中敏感红线与排除词，将按「知识检索 → 风格拟稿 → 节流阀审核」流转。";

  if (emergencyStopped) {
    outcomeVariant = "error";
    outcomeTitle = "拦截：全局急停已冻结";
    outcomeDetail = "全局急停状态下所有自动拟稿与外发链路强制停机，仅保留人工核对。";
  } else if (!normalized) {
    outcomeVariant = "secondary";
    outcomeTitle = "请输入测试消息";
    outcomeDetail = "输入任意客户来信内容，即可离线预判 8 阶段前置拦截与分流去向。";
  } else if (hitCustomWord) {
    outcomeVariant = "warning";
    outcomeTitle = `前置拦截：命中排除词「${hitCustomWord}」`;
    outcomeDetail = "触发阶段 2 前置过滤，免调模型零扣费并直接转交人工队列处理。";
  } else if (hitRedline) {
    outcomeVariant = "warning";
    outcomeTitle = `敏感保护：触发平台红线「${hitRedline}」`;
    outcomeDetail = "涉及私下交易或负向投诉风险词，已按红线规则强制分流转人工。";
  } else if (hitRuleText) {
    outcomeVariant = "warning";
    outcomeTitle = `规则提醒：关联业务约束「${hitRuleText}」`;
    outcomeDetail = "已标记对应业务约束，进入模型提示词强约束审校后才会生成建议。";
  } else if (paused) {
    outcomeVariant = "secondary";
    outcomeTitle = "已暂停：自动回复与发送暂缓执行";
    outcomeDetail = "工作台当前处于暂停保护状态，已暂停自动与人工外发，恢复运行后再继续处理。";
  } else if (!enabled || mode !== "LIMITED_AUTO") {
    outcomeVariant = "secondary";
    outcomeTitle = "未开启规则自动回复：仅生成人工待办";
    outcomeDetail = "通过前置关键词检查，因当前未处于已授权规则自动回复状态，只入库等待人工处理。";
  }

  return (
    <Card className="space-y-3.5 p-4 lg:sticky lg:top-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <FlaskConicalIcon className="size-4 text-primary" />
          <h3 className="font-heading text-sm font-semibold text-foreground">
            规则命中预演台
          </h3>
        </div>
        <Badge variant="outline" size="sm">
          离线关键字示意
        </Badge>
      </div>

      <p className="text-[11.5px] leading-relaxed text-muted-foreground">
        基于当前本地关键词与模式开关做离线简化示意（不含完整语义检索与节流状态），不消耗模型额度、不触碰发送通道。
      </p>

      <div className="flex flex-wrap gap-1.5">
        {PRESET_INPUTS.map(preset => (
          <button
            key={preset.label}
            type="button"
            onClick={() => setSampleInput(preset.text)}
            className="inline-flex h-6.5 cursor-pointer items-center rounded-md border border-border/80 bg-muted/45 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {preset.label}
          </button>
        ))}
      </div>

      <textarea
        rows={3}
        value={sampleInput}
        onChange={e => setSampleInput(e.target.value)}
        placeholder="输入客户留言或评论内容进行预演…"
        aria-label="规则预演测试消息"
        className="w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-xs leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
      />

      <div className="rounded-xl border border-border/80 bg-muted/25 p-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
            {outcomeVariant === "success" ? (
              <ShieldCheckIcon className="size-3.5 text-success" />
            ) : outcomeVariant === "warning" || outcomeVariant === "error" ? (
              <ShieldAlertIcon className="size-3.5 text-warning" />
            ) : (
              <SparklesIcon className="size-3.5 text-muted-foreground" />
            )}
            <span>预判去向</span>
          </span>
          <Badge variant={outcomeVariant} size="sm">
            {outcomeVariant === "success"
              ? "放行"
              : outcomeVariant === "error"
                ? "急停"
                : outcomeVariant === "warning"
                  ? "转人工"
                  : "观察"}
          </Badge>
        </div>
        <div className="text-xs font-semibold text-foreground">{outcomeTitle}</div>
        <p className="text-[11.5px] leading-relaxed text-muted-foreground">{outcomeDetail}</p>
      </div>
    </Card>
  );
}
