# inbora 硬件与运行成本优化方案（Phase 1-3 已合入，Phase 4 待评估）

- **编制与更新日期**：`2026-11-28`（Phase 1-3 施工设计）；`2026-11-30`（Phase 1-3 离线/合成已合入 `main`，实机压测待补验）
- **实施状态**：
  - **Phase 1-3 已完工合入 `main`**（提交 `56df455..8cf75ff`、`4188630`、`cd83e18` -> `8336620`）：离线单元测试、集成测试与门禁检查全部通过；真实单号/多号内存前后压测对比待实机补验。
  - **Phase 4 与后续轻量内核跟踪池**：仍处于待评估/阻塞跟踪状态，未进入施工。
- **文档定位**：保留 Phase 1-3 的架构设计、接口契约、验证命令与回滚说明供维护与实机验收对照，同时记录 Phase 4（须先修订 ADR）与后续轻量浏览器内核跟踪池。
- **硬性红线**：全程守住 [ADR-004](ARCHITECTURE-DECISIONS.md)（唯一 `SendCoordinator`、未知不重发、急停不自解、网页人稿零覆盖、禁伪造指纹/覆写 UA）；不引入外部付费依赖或新语言运行时。
- **总目标与度量口径**：将 10-20 个网页客服账号常驻内存从 ~5-8 GB（16 GB 主机）压降至 **~1.2-2.0 GB（4-8 GB 主机稳跑）**；前后对比统一基于 [browser-resources.ts](../src/observability/browser-resources.ts) 产出的 `reports/browser-resources.json`（`workingSetBytes`/`privateBytes` 的 P50/P95/Max、`browserProcesses`、`pageCount`）与 Phase 3 多树聚合快照。

---

## 一、施工前源码消耗诊断与高危文件行数基线（历史基线）

> 本章记录 Phase 1-3 施工前（基线 `fb05719`）的消耗点定位与物理行数预算，作为设计背景留档。

### 1.1 五处施工前消耗点（`fb05719` 基线）

1. **完整桌面 Edge 启动与参数缺口**：[profile-owner.ts](../src/browser/profile-owner.ts#L18) 与 [browser-worker-entry.ts](../src/workers/browser-worker-entry.ts#L137-L139) 均固定启动完整桌面版 `channel: 'msedge'`；前者缺少 `serviceWorkers: 'block'`，两者均缺少无头裁切参数（`--disable-gpu`、`--disable-extensions`、`--disable-background-networking`、`--disable-sync`、`--disable-component-update`、`--disable-default-apps`、`--no-first-run`、`--metrics-recording-only`）。
2. **网络层零拦截**：[browser-worker-entry.ts](../src/workers/browser-worker-entry.ts#L428-L433) 的 `guardRequest` 对全部 `GET`/`HEAD`/`OPTIONS` 直接调用 `route.fallback()` 放行；[media-pause.ts](../src/browser/media-pause.ts) 仅在 DOM 挂载后调用 `pause()`，视频流、大字体与图片仍完成下载和解码。
3. **冗余 Page 永不关闭**：[profile-owner.ts](../src/browser/profile-owner.ts#L20-L23) 与 [browser-worker-entry.ts](../src/workers/browser-worker-entry.ts#L144-L160) 无头启动即强制建双 Page；[browser-worker-entry.ts](../src/workers/browser-worker-entry.ts#L83-L84) 与 [browser-worker-entry.ts](../src/workers/browser-worker-entry.ts#L215-L221) 持有的 `observePages`（最多 2 个）与 `verifyPages`（最多 2 个）永不主动释放，单号最多常驻 6 个渲染 Page。
4. **多账号全量常驻**：[account-controller.ts](../src/app/account-controller.ts#L195-L212) 启动时挂载全部 `ACTIVE` 网页号，[online-keeper.ts](../src/app/online-keeper.ts) 未落地 [ADR-003](ARCHITECTURE-DECISIONS.md) 已批准的「>3 网页号服务等级轮转」。
5. **本地 ONNX 内存防反弹 & 多树采样限制**：[embedding-engine.ts](../src/knowledge/embedding-engine.ts#L77-L85) 与 [embedding-engine.ts](../src/knowledge/embedding-engine.ts#L366-L388) 当前因 `expectedSha256: null` 与未绑 runtime 而默认退守零内存 `FTS5_ENHANCED`，须在策略层锁死防止未来接入 runtime 后常驻暴涨 300-500 MB；同时 [browser-metrics.ts](../src/observability/browser-metrics.ts#L47-L48) 在检测到 `roots.length !== 1` 时返回 `PROCESS_AMBIGUOUS`，多网页号并存时会导致现有单树采样报错，Phase 3 必须旁路新增多树聚合纯函数。

### 1.2 高危文件物理行数预算表（施工硬约束）

以下现行核心文件已逼近 `<= 800` 物理行硬限，**严禁把新逻辑塞入旧文件**，新增逻辑一律拆至独立小模块，旧文件只做最小接线：

| 文件路径 | 现行物理行数 | 剩余余量 | 施工净增上限 | 拆分与接线策略 |
|---|---|---|---|---|
| `src/app/service.ts` | `799` 行 | `1` 行 | `<= 0` 行（禁增） | 严禁直接加代码；Phase 3 只读汇总辅助函数落新模块并由 `diagnostics.ts` 委托 |
| `src/app/browser-service.ts` | `792` 行 | `8` 行 | `<= 4` 行 | 仅向 `this.launch(...)` 透传资源过滤状态回调 |
| `src/workers/browser-worker-entry.ts` | `762` 行 | `38` 行 | `<= 15` 行 | 抽出 `launch-options`、`resource-filter`、`page-reclaimer` 三模块 |
| `src/app/account-controller.ts` | `747` 行 | `53` 行 | `<= 25` 行 | 轮转逻辑全部放 `src/app/browser-slot-scheduler.ts`，仅保留构造与生命周期挂接 |
| `src/platform/web-platform-worker-connector.ts` | `747` 行 | `53` 行 | `<= 15` 行 | 仅透传状态只读字段与打开参数，不加轮转状态机 |
| `src/app/web-account-runtime.ts` | `709` 行 | `91` 行 | `<= 20` 行 | 仅向调度器暴露 `ManagedWebSlot` 最小适配器 |

### 1.3 组件协作与规则冲突摘要

```text
AccountController
  └──> BrowserSlotScheduler (服务等级 / 5 重休眠门禁 / 水位限流)
         ├──> BrowserWorkerHost / BrowserService (open / close 释放 OS 内存)
         │      └──> LaunchOptions + ResourceFilter + IdlePageReclaimer ──> Edge
         └──> FleetBrowserResources (只读多树采样 ──> reports/fleet-browser-resources.json)
```

- **Phase 1-3 与现行规则零冲突**：Phase 1 为 `+0` 用户配置项；Phase 2 落地 ADR-003「>3 网页号服务等级轮转」；Phase 3 复用现有 `account_ai_features` 表，不额外建表。共涉及约 15-18 个代码与测试文件，按 3 个工作包逐包送审合入，任一包单独合入后系统均完整可用。
- **Phase 4 须先修订 ADR 才可施工**：`4A`（`chrome-headless-shell`）、`4B`（分桶多 `BrowserContext`）、`4C`（卸载 WebView2 / 本地 Web 控制台）分别与复用系统 Edge、单 `ProfileOwner`/独立 Worker、Tauri 唯一桌面形态冲突，已单列第四章。

---

## 二、Phase 1-3 实现明细（已合入 `main`，离线回归通过）

### Phase 1：浏览器无头瘦身、安全富媒体拦截与冗余 Page 回收

- **范围与非范围**：仅改造无头启动参数、只读资源网络拦截与 `verifyPages`/`observePages` 生命周期；不动多账号调度、不改有头人工登录窗口、不改 SQLite schema 与 `SendCoordinator` 提交链。

#### 1. 逐文件新增与精确接口签名

1. **新增 `src/browser/launch-options.ts`**（预算 `<= 80` 行）
   - 导出常量 `HEADLESS_TRIM_ARGS: readonly string[]`：包含 `'--mute-audio'`、`'--disable-gpu'`、`'--disable-extensions'`、`'--disable-background-networking'`、`'--disable-sync'`、`'--disable-component-update'`、`'--disable-default-apps'`、`'--no-first-run'`、`'--metrics-recording-only'`（严禁任何 UA 覆写或反检测伪造参数）。
   - 导出常量 `HEADED_BASE_ARGS: readonly string[]`：`['--mute-audio', '--no-first-run']`。
   - 导出函数：
     ```ts
     export function buildPersistentLaunchOptions(
       mode: BrowserMode,
       extra?: { timeout?: number },
     ): Parameters<typeof chromium.launchPersistentContext>[1]
     ```
     行为：`mode === 'headless'` 时返回 `{ channel: 'msedge', headless: true, locale: 'zh-CN', serviceWorkers: 'block', args: [...HEADLESS_TRIM_ARGS], ...(extra?.timeout !== undefined ? { timeout: extra.timeout } : {}) }`；`mode === 'headed'` 时返回 `{ channel: 'msedge', headless: false, locale: 'zh-CN', args: [...HEADED_BASE_ARGS], ...(extra?.timeout !== undefined ? { timeout: extra.timeout } : {}) }`。

2. **新增 `src/browser/resource-filter.ts`**（预算 `<= 140` 行）
   - 导出类型与默认策略：
     ```ts
     export interface HeadlessResourcePolicy {
       readonly blockMediaAndFont: boolean;
       readonly blockImages: boolean;
     }
     export type ResourceFilterDecision = 'abort' | 'fallback';
     export function resolveAccountResourcePolicy(
       features: Pick<AccountAiFeatures, 'visionEnabled' | 'syncCustomerAvatars'>,
       calibratedImageBlocking: boolean,
     ): HeadlessResourcePolicy
     ```
     约定：`blockMediaAndFont` 默认 `true`；仅当 `calibratedImageBlocking && !features.visionEnabled && !features.syncCustomerAvatars` 时 `blockImages` 才为 `true`。
   - 导出纯判定函数：
     ```ts
     export function decideHeadlessResourceAction(input: {
       method: string;
       resourceType: string;
       url: string;
       policy: HeadlessResourcePolicy;
       manualRecoveryActive: boolean;
       securityHostPatterns?: readonly RegExp[];
     }): ResourceFilterDecision
     ```
     判定顺序（出错一律 `'fallback'`）：
     1. 非 `GET`/`HEAD` 直接 `'fallback'`；
     2. `resourceType === 'media' || resourceType === 'font'` 且 `policy.blockMediaAndFont` 时返回 `'abort'`；
     3. `resourceType === 'image'` 且 `policy.blockImages && !manualRecoveryActive && !isSecurityOrCaptchaUrl(url, securityHostPatterns)` 时返回 `'abort'`（默认安全正则匹配 `captcha|verify|security|geetest|bytestatic|turnstile|arkose` 及自定义扩展模式）；
     4. 其余全部返回 `'fallback'`。
   - 导出安装函数（供 `BrowserProfileOwner` 无头上下文使用）：
     ```ts
     export async function installHeadlessResourceFilter(
       context: BrowserContext,
       getState: () => { policy: HeadlessResourcePolicy; manualRecoveryActive: boolean },
     ): Promise<void>
     ```

3. **新增 `src/browser/page-reclaimer.ts`**（预算 `<= 110` 行）
   - 导出类 `IdlePageReclaimer`（管理 `observePages` 的 `60_000 ms` 空闲回收）：
     ```ts
     export class IdlePageReclaimer {
       constructor(
         private readonly idleMs = 60_000,
         private readonly canReclaim: (channel: Channel, page: Page) => Promise<boolean> | boolean,
         private readonly onReclaimed?: (channel: Channel) => void,
       ) {}
       touch(channel: Channel, page: Page): void;
       cancel(channel?: Channel): void;
       dispose(): void;
     }
     ```
   - 导出共享安全人稿检测函数 `hasNoUnsavedHumanInput(page: Page): Promise<boolean>`（检查 `textarea`、`input` 及 `[contenteditable="true"]` 均无非零文本，页面已关闭直接返回 `true`，异常时保守返回 `false` 拒绝回收）。

4. **修改已有文件（最小接线）**
   - `src/contracts/browser-worker.ts`：在 `WorkerCommandSchema` 的 `open` 分支追加可选字段 `resourcePolicy: z.object({ blockMediaAndFont: z.boolean(), blockImages: z.boolean() }).strict().optional()`（向后兼容旧协议帧）。
   - `src/browser/profile-owner.ts`：`launch(profile, headless, options?: { getFilterState?: () => { policy: HeadlessResourcePolicy; manualRecoveryActive: boolean } })` 改用 `buildPersistentLaunchOptions(...)`；当 `headless && options?.getFilterState` 时挂接 `installHeadlessResourceFilter`；保留抖音既有双 Page 初始化避免破坏老测试。
   - `src/app/browser-service.ts`（净增 `<= 4` 行）：向 `this.launch(...)` 传入状态读取回调 `() => ({ policy: { blockMediaAndFont: true, blockImages: false }, manualRecoveryActive: this.manualRecoveryActive })`。
   - `src/workers/browser-worker-entry.ts`（净增 `<= 15` 行）：
     - `open()` 使用 `buildPersistentLaunchOptions(mode, { timeout: 10_000 })`，缓存本次 `resourcePolicy`；
     - **单 Route 入口合并（防 Playwright LIFO 双 route 顺序踩坑）**：在 `guardRequest` 的 `readOnlyMethods` 分支中先对 `GET`/`HEAD` 调用 `decideHeadlessResourceAction(...)`，命中 `'abort'` 则 `await route.abort('blockedbyclient').catch(() => route.fallback())`，否则 `await route.fallback()`；
     - `verifyExisting` 外层包 `try ... finally`，无论校验成功或抛错立即关闭并从 `this.verifyPages` 删除对应通道 Page；
     - `observe` 结束在 `finally` 触发 `reclaimer.touch(...)`（`canReclaim` 同步检查 `!this.prepared && !this.sendWindow` 且 `!this.closing` 并调 `hasNoUnsavedHumanInput(page)`）；
     - 非抖音平台（`isWebBrowserPlatform(this.platformId)`）`open('headless')` 时仅创建首通道 Page，第二通道在 `pageFor()` 首次访问时惰性 `newPage()`。
   - `src/workers/browser-worker-host.ts` & `src/platform/web-platform-worker-connector.ts`：透传可选 `resourcePolicy`。

#### 2. Phase 1 验收测试、命令与回滚

- **新增测试**：`tests/unit/browser-resource-trim.test.ts`
  - 正常路径：`buildPersistentLaunchOptions('headless')` 含 `serviceWorkers: 'block'` 与裁切 flags；`decideHeadlessResourceAction` 拦截 `media`/`font`；`verifyPages` 用毕关闭；`IdlePageReclaimer` 空闲超时关闭并从映射移除。
  - 错误路径：URL 解析异常或 DOM 检查抛错时回退 `fallback` / 放弃回收；已关闭 Page 重复触发不抛错。
  - 边界路径：`headed` 模式不安装拦截；`POST`/`PUT` 不走资源过滤；`manualRecoveryActive = true`、`visionEnabled = true`、`syncCustomerAvatars = true` 及验证码 URL 放行 `image`；存在 `prepared`、`sendWindow` 或未发送人稿时拒绝回收 `observePages`。
- **验证命令与指标**：
  ```powershell
  .\node_modules\.bin\tsc.cmd --noEmit
  .\node_modules\.bin\vitest.cmd run tests/unit/browser-resource-trim.test.ts tests/integration/browser-worker-isolation.test.ts tests/integration/web-platform-lifecycle.test.ts
  .\node_modules\.bin\tsc.cmd -p tsconfig.build.json
  node scripts/browser-smoke.mjs; node scripts/media-pause-smoke.mjs
  node scripts/check-source-size.mjs
  ```
  - 实机前后对比：单账号稳定采集 10 分钟，比对 `reports/browser-resources.json` 中 `workingSetBytes.p95` 与 `pageCount`（目标内存下降 25%-45%）。
- **回滚**：无表结构变更，直接 `git revert` 工作包提交即可零损失回滚。

---

### Phase 2：多账号服务等级与冷热休眠轮转调度（落地 ADR-003）

- **范围与非范围**：实现 [ADR-003](ARCHITECTURE-DECISIONS.md)「>3 网页账号服务等级轮转」；单账号与 `<= 3` 网页号默认全常驻零变化；不改 `wecom-aibot` / `wechat-kf` 官方通道；休眠不改写账号授权、自动回复开关、急停或游标。

#### 1. SQLite 惰性表结构与契约变更

- **新增惰性扩展表 SQL（`STRICT` 模式，与 `account_ai_features` 同构）**：
  ```sql
  CREATE TABLE IF NOT EXISTS account_resource_tier (
    account_id TEXT PRIMARY KEY,
    tier TEXT NOT NULL CHECK(tier IN ('RESIDENT', 'ROTATING')),
    max_idle_ms INTEGER NOT NULL DEFAULT 180000 CHECK(max_idle_ms >= 90000 AND max_idle_ms <= 3600000),
    updated_at INTEGER NOT NULL
  ) STRICT;
  ```
- **迁移清单登记**：在 [schema4-migration.ts](../src/storage/schema4-migration.ts#L25-L28) 的 `lazyExtensionTables` 数组追加 `'account_resource_tier'`（自动纳入 [migration-inventory.ts](../src/storage/migration-inventory.ts) 迁移核验）。
- **只读状态契约（`src/contracts/browser-resources.ts`、`src/platform/platform-connector.ts`）**：`BrowserStatus` 与 `BrowserTransportStatus` 追加可选只读字段 `hibernating?: boolean`、`nextPollAt?: number | null`，前端「调度与审计」页诚实显示「低频轮转待机中（上次/下次巡检时间）」。

#### 2. 逐文件新增与精确接口签名

1. **新增 `src/storage/resource-tier-store.ts`**（预算 `<= 140` 行）
   - 导出类型 `ResourceTier = 'RESIDENT' | 'ROTATING'` 与 `AccountResourceTierRecord = { accountId: AccountId; tier: ResourceTier; maxIdleMs: number; updatedAt: number | null }`。
   - 导出类 `ResourceTierStore(db, now)`：纯只读 `get(accountId)` / `list()`（缺表不建表，按规则推断默认值）与事务化 `save(accountId, { tier, maxIdleMs })`。
   - 零配置默认推断函数 `resolveEffectiveResourceTiers(accounts: readonly AccountSummary[], overrides: ReadonlyMap<AccountId, ResourceTier>): Map<AccountId, ResourceTier>`：仅统计 `status === 'ACTIVE'` 且使用网页浏览器的账号；总数 `<= 3` 全标 `'RESIDENT'`；`> 3` 时未显式覆盖的按序前 3 个保留 `'RESIDENT'`，其余默认 `'ROTATING'`。

2. **新增 `src/app/browser-slot-scheduler.ts`**（预算 `<= 280` 行）
   - 固定调度常量：
     ```ts
     export const RESIDENT_AUTO_THRESHOLD = 3;
     export const DEFAULT_MAX_ROTATING_SLOTS = 2;
     export const MEMORY_PRESSURE_SLOT_CAP = 1;
     export const MIN_RESIDENT_MS = 90_000;
     export const MIN_ROTATING_INTERVAL_MS = 120_000;
     ```
   - 接入适配器契约：
     ```ts
     export interface ManagedWebSlot {
       readonly accountId: AccountId;
       readonly platformId: string;
       readonly connector: PlatformConnector;
       readonly tier: ResourceTier;
       readonly maxIdleMs: number;
       isIdle(): boolean;
       hasUnsavedHumanDraft(): Promise<boolean>;
       pollIntervalMs(): number;
       nextDueAt(): number;
       hasInFlightIntent(): boolean;
       runScheduledTurn(signal: AbortSignal): Promise<void>;
       onWakeFailed(code: string): void;
     }
     ```
   - **休眠前 5 重硬门禁 `canHibernate(slot, now)`**（任一不满足立即放弃休眠）：
     1. `slot.tier === 'ROTATING'` 且 `slot.isIdle() === true`；
     2. `!slot.hasInFlightIntent()`（SQLite 查询 `send_intents` 中 `account_id = ? AND status = 'INTENT_RECORDED'` 与 `human_reply_turns` `INTENT_RECORDED` 均为空）；
     3. `!slot.connector.loginRecovery && !slot.connector.manualRecoveryActive`；
     4. `now - openedAt >= MIN_RESIDENT_MS` 且 `slot.pollIntervalMs() >= MIN_ROTATING_INTERVAL_MS`；
     5. `(await slot.hasUnsavedHumanDraft()) === false`。
   - **公平排队与水位保护**：轮转池按 `nextDueAt()` 升序分配空闲槽位；唤醒通过 `slot.connector.open('headless')` 执行一轮采集，失败则调用 `onWakeFailed(code)` 进入退避并立即释放槽位给下一排队账号；休眠仅调用 `slot.connector.close()` 释放 Worker 与 Edge 进程；可用内存不足（Phase 3 聚合告警或 `os.freemem() < 1_024 * 1024 * 1024`）时动态缩减至 `MEMORY_PRESSURE_SLOT_CAP = 1`。

3. **修改接入文件**
   - `src/app/account-controller.ts`（净增 `<= 25` 行）：在 `initialize()` / `attachWeb()` / `disconnectAccount()` 时注册或注销 `ManagedWebSlot`，统一纳管 `isDouyinSecondaryAccount`（副号）与小红书/B 站账号；全局急停触发时冻结新唤醒。
   - `src/app/web-account-runtime.ts`（净增 `<= 20` 行）：实现 `ManagedWebSlot` 接口方法（查询 `send_intents` / `human_reply_turns` 在途意图与活跃采集间隔），向调度器开放受控单轮执行入口。
   - `src/app/online-keeper.ts`：当宿主被调度器标记为 `ROTATING` 休眠态时跳过自动重连，避免调度器刚关掉又被 `OnlineKeeper` 强行拉起冲突。

#### 3. Phase 2 验收测试、命令与回滚

- **新增测试**：`tests/integration/browser-slot-scheduler.test.ts`
  - 正常路径：`<= 3` 网页号全常驻零休眠；6 网页号时 3 常驻 + 2 轮转槽位按 `nextDueAt` 公平轮流唤醒休眠；唤醒复用原有游标续收。
  - 错误路径：单号登录失效或打开失败触发退避并立即让出槽位；急停生效时冻结所有唤醒；模拟休眠前崩溃恢复不重发旧意图。
  - 边界路径：5 重门禁逐一验证拦截（`INTENT_RECORDED`、未保存人稿、`loginRecovery`、`manualRecoveryActive`、驻留 `< 90s` 及轮询间隔 `< 120s`）；休眠后授权、自动回复开关与游标完好保留。
- **验证命令与指标**：
  ```powershell
  .\node_modules\.bin\tsc.cmd --noEmit
  .\node_modules\.bin\vitest.cmd run tests/integration/browser-slot-scheduler.test.ts tests/integration/schema4-migration.test.ts tests/integration/protocol-v2-and-accounts.test.ts
  node scripts/check-source-size.mjs
  ```
  - 实机指标：挂载 6-10 个网页账号运行 1 小时，核对峰值 `browserProcesses`、`totalWorkingSetBytes.max`（10 账号浏览器总内存目标 `<= 2 GB`）。
- **回滚**：惰性表不影响既有业务表，按工作包 `git revert` 即可无损恢复全量常驻。

---

### Phase 3：非浏览器常驻内存防守与全账号多树资源聚合

- **范围与非范围**：锁定低内存知识库检索策略（复用 `account_ai_features` 表，免建新表）；新增旁路多进程树采样聚合以解决 `browser-metrics.ts:48` 多浏览器并存报错问题；不删现有 FTS5 与云端 `embedding` 槽位。

#### 1. 逐文件新增与精确接口签名

1. **检索策略锁定（修改 `src/contracts/ai-runtime.ts`、`src/storage/account-ai-features.ts`、`src/app/ai-runtime-commands.ts`、`src/knowledge/service.ts`、`src/knowledge/embedding-engine.ts`）**
   - `src/contracts/ai-runtime.ts`：
     ```ts
     export const RETRIEVAL_POLICIES = ['FTS5_ONLY', 'CLOUD_EMBEDDING', 'LOCAL_ONNX'] as const;
     export const retrievalPolicySchema = z.enum(RETRIEVAL_POLICIES);
     export type RetrievalPolicy = z.infer<typeof retrievalPolicySchema>;
     ```
     在 `accountAiFeaturesSchema` 增加兼容字段 `retrievalPolicy: retrievalPolicySchema.default('FTS5_ONLY')`（旧行 JSON 缺该字段时 `safeParse` 自动回填 `'FTS5_ONLY'`），`DEFAULT_ACCOUNT_AI_FEATURES.retrievalPolicy = 'FTS5_ONLY'`；在 `accountAiFeaturesCommandSchema` 新增 `{ command: z.literal('accountAiFeatures'), action: z.literal('setRetrievalPolicy'), policy: retrievalPolicySchema }`。
   - `src/storage/account-ai-features.ts`：新增事务化原子方法 `setRetrievalPolicy(policy: RetrievalPolicy): AccountAiFeatures`（与 `setSyncCustomerAvatars` 同构，防止覆盖其余开关）。
   - `src/knowledge/service.ts` & `src/knowledge/embedding-engine.ts`：初始化及 `embeddingStatus` / `debugRetrieval` 前读取当前账号 `AccountAiFeaturesStore(this.store.db, accountId).get().retrievalPolicy`；当策略为 `'FTS5_ONLY'` 或 `'CLOUD_EMBEDDING'` 时，**禁止激活或下载本地 ONNX 模型**（即使本机已缓存模型文件也不加载进内存），返回 `retrievalPolicy` 与 `reason: 'RETRIEVAL_POLICY_LOCAL_ONNX_DISABLED'`；仅当用户显式切换至 `'LOCAL_ONNX'` 时才走原校验/加载逻辑。

2. **多进程树聚合观测（新增 `src/observability/fleet-browser-resources.ts`，预算 `<= 180` 行）**
   - **保留原 `src/observability/browser-metrics.ts` 单树函数不动**，新增旁路多树纯函数：
     ```ts
     export interface FleetBrowserProcessSample {
       browserTreeCount: number;
       browserProcesses: number;
       totalWorkingSetBytes: number;
       totalPrivateBytes: number;
       cpuSeconds: number;
     }
     export type FleetBrowserProcessResult =
       | { ok: true; value: FleetBrowserProcessSample }
       | { ok: false; reason: BrowserProcessFailure };
     export function attributeFleetBrowserProcesses(
       rows: readonly BrowserProcessRow[],
       sidecarPid: number,
       sidecarCreatedAt: number,
     ): FleetBrowserProcessResult
     ```
     行为：复刻 `descendants` 构建与 `statCreatedAt === createdAt` PID 复用校验；允许 `roots.length >= 1`（彻底消除 `roots.length !== 1` 导致的 `PROCESS_AMBIGUOUS`）；`roots.length === 0` 返回 `{ ok: false, reason: 'PROCESS_UNAVAILABLE' }`。
   - 导出类 `FleetBrowserResources`：定时采样或按需汇总 `FleetBrowserProcessSample` 与 `BrowserSlotScheduler` 的 `{ activeResidentCount, activeRotatingSlots, hibernatingCount }`，写入 `reports/fleet-browser-resources.json` 并供调度器水位检查读取；诊断入口接线放在 `src/app/diagnostics.ts`（严禁直接改动已达 799 行的 `src/app/service.ts`）。

#### 2. Phase 3 验收测试、命令与回滚

- **新增测试**：`tests/unit/retrieval-policy-and-resource-rollup.test.ts`
  - 正常路径：旧 `account_ai_features` JSON 自动回填 `'FTS5_ONLY'`；`setRetrievalPolicy('CLOUD_EMBEDDING')` 保留其余 AI 开关不变；`attributeFleetBrowserProcesses` 对 1 棵/3 棵并行 `msedge.exe` 树正确累加总工作集、私有字节与进程数。
  - 错误路径：0 棵浏览器树返回 `PROCESS_UNAVAILABLE`；PID 复用（`statCreatedAt !== createdAt`）返回 `PROCESS_UNAVAILABLE`；采样超时/拒访降级不抛异常。
  - 边界路径：`FTS5_ONLY` 下即使存在合法 ONNX 模型文件与 SHA-256 仍保持未加载（零常驻推理内存）。
- **验证命令与回滚**：运行 `tsc` + 新单测 + `node scripts/check-source-size.mjs`；无破坏性变更，按提交 `git revert` 即可。

---

## 三、脆弱假设检验与三大攻击视角

1. **假设**：无头拦截 `image` 不影响 DOM 可见性判断（`getClientRects()`/`isVisible()`）且不误拦冷门验证码。
   - **对策**：Phase 1 默认仅强拦 `media`/`font`，`image` 拦截仅在完成该平台真实 DOM 校准且非安全/非恢复/非看图/非头像同步时开启。
2. **假设**：`ROTATING` 账号轮询周期足够宽松（`>= 120_000 ms`），冷启 Edge 代价低于常驻收益。
   - **对策**：强约束 `minResidentMs = 90_000` 且仅 `pollIntervalMs >= 120_000` 允许入池；15 秒高频轮询号留在常驻或提示调宽间隔。
3. **假设**：空闲 60 秒关闭 `observePages` 不影响翻页续查。
   - **对策**：单轮采集循环内不启动倒计时，仅整轮结束后开始 60 秒静默计时。

| 攻击视角 | 风险点 | 防护与降级手段 |
|---|---|---|
| **依赖失败** | 多树资源采样器超时或受限；资源拦截路由抛错 | 采样失败自动退回静态 `DEFAULT_MAX_ROTATING_SLOTS = 2`（结合 `os.freemem()`）；拦截异常一律 `route.fallback()` 放行 |
| **10x 负载爆炸点** | 网页号扩至 50+ 时单机轮转单轮延迟超 10 分钟 | Phase 2 适用上限为单机 10-25 网页号；突破后按第四章 **4B 分桶多 Context** 或多节点执行器扩容 |
| **回滚成本** | 上线后某平台发生兼容性或漏收问题 | Phase 1-3 不改核心意图/收据账本与 Profile，任一阶段 `git revert` 零数据损失 |

---

## 四、Phase 4：需先修订 ADR 审批的进阶降本方案（暂不施工）

1. **4A：无头通道切换 Playwright `chrome-headless-shell`**：可再省 ~80-150 MB/进程；须先修订「复用系统 Edge、零浏览器内核下载」约定，并锁死与有头登录同主版本防 Profile schema 冲突。
2. **4B：受控分桶单进程多 `BrowserContext`**：每 5-10 同平台低风控号共享 1 进程，单号边际 ~50-80 MB；须先修订 `AGENTS.md` 1.6 与 ADR-001，并实测脱离 `--user-data-dir` 仅用 `storageState`（含 IndexedDB）能否免重登及崩溃隔离。
3. **4C：后台卸载 Tauri WebView2 / 按需本地 Web 控制台**：后台值守销毁 WebView2 窗口（留 Rust 托盘壳）或改一次性令牌保护的 `127.0.0.1` 网页控制台，立省 ~150-250 MB；须先修订 ADR-001 唯一桌面形态。

---

## 五、后续优化跟踪池（当前做不了 / 客观条件未就绪）

| 候选项与许可 | 核查基线（2026-11-28） | 潜在收益 | 当前阻塞证据（做不了的原因） | 解锁触发与半天 PoC 门槛 |
|---|---|---|---|---|
| **[Obscura](https://github.com/h4ckf0r0day/obscura)**（`Apache-2.0`，Rust + V8） | `v0.2.7`，提供原生 Windows x64 包、渲染截图与 `--storage-dir` | 单实例 ~30 MB，有希望在 Windows 上替代重型 Chromium | 上游实存阻塞：页面 `WebSocket` 打开后不连网且 `send()` 静默丢弃（`#1038`）；同源 `fetch()` 缺默认 `Referer`（`#875`）；iframe ES module 跳过（`#1528`） | 上游修复 `#1038`、`#875` 后，用标准非 stealth 版跑 4 项半天 PoC：① 私信/评论页正常渲染；② 收新消息不漏；③ 回复送达不即刻弹验证；④ 72 小时挂机掉线率接近 Edge |
| **[Lightpanda](https://github.com/lightpanda-io/browser)**（`AGPL-3.0`，Zig + V8） | `v1.0.6`，仅 Linux glibc/macOS，默认含遥测（须设 `LIGHTPANDA_DISABLE_TELEMETRY=true`） | 社区实测单页 ~7 MB（20 页 ~140 MB），适合 Linux 高密服务端 | 无原生 Windows（`#2330`/`#4195`）；无有头窗口及 Turnstile（`#1869`）/拖拽（`#4186`）/滚动命中（`#4171`）缺口；`Session` 仅内存无落盘 Profile；重型 SPA 静默失效与 `AGPL-3.0` 边界 | 出原生 Windows 或产品迁往 Linux 服务端后，跑通同款 4 项 PoC 并完成 `AGPL-3.0` 独立进程边界与 Chromium 登录兜底评审 |
| **Playwright WebKit 对比**（`LGPL`/`BSD`） | 原生支持 Windows / Linux 无头 | 比 Chromium 省约 30%-50%，支持真截图与 WebSocket | 使用 JavaScriptCore（非 V8），国内重型 SPA 兼容与小众指纹风控未实测 | 多账号实测阶段选 1 测试号跑 72 小时稳定性对照 |
| **Linux 多节点远端执行器** | 对应根目录多账号风控方案路线 C | 单机触顶后横向拆至廉价 VPS | 需建跨节点认证、远程 `OwnerLock` fencing 与增量数据同步 | 单机 Phase 1-3 与 4B 触顶后再立项 |
| **官方无浏览器接口替代** | 企微 WS / 微信客服 API 已进阶段 4 | 单通道近似零浏览器内存 | 个人号受平台开放资质、配额与授权边界限制 | 随平台开放与账号资质逐步替换 |

**明确排除项**：`daijro/camoufox`（反检测不合规且仍耗 ~200 MB+）、`pinchtab/pinchtab` 与 `browserless/browserless`（底层仍跑完整 Chrome，不降浏览器内存本体）、`servo/servo` / `Ladybird`（非无头自动化生产定位）。

---

## 六、历史施工指令留档（Phase 1-3 已完成，勿重复开工）

> 以下三段手令为 Phase 1-3 施工期的历史留档，对应模块与测试已全部合入 `main`。日常维护直接按第二章命令运行回归验证即可。

- **外部凭据**：Phase 1-3 **零新增第三方 Key、付费服务或新运行时**；测试只依赖已有本机环境与合成夹具。
- **Shell 与交付门禁**：Windows PowerShell 5.1 禁用 `&&`（请用分号或 `$LASTEXITCODE` 判断）；缺 `pnpm` 时直接调用 `.\node_modules\.bin\tsc.cmd`、`.\node_modules\.bin\vitest.cmd` 与 `node scripts/...`；验证门禁包含 `node scripts/check-source-size.mjs` 与 `node scripts/check-privacy.mjs`。

### 历史手令 A：Phase 1（已合入 `56df455`）

```text
请按 docs/RESOURCE-OPTIMIZATION-PLAN.md 第二章「Phase 1」直接施工（当前基准分支 dev）。
先读 docs/ARCHITECTURE-DECISIONS.md、src/browser/profile-owner.ts、src/workers/browser-worker-entry.ts、src/app/browser-service.ts、src/contracts/browser-worker.ts。
仅实现 Phase 1（新增 launch-options.ts、resource-filter.ts、page-reclaimer.ts、tests/unit/browser-resource-trim.test.ts，并做最小接线；严禁撑大 browser-service.ts 与 browser-worker-entry.ts 超出预算，单文件 <= 800 行，严禁顺手重构无关代码或修改测试断言，严禁执行 pnpm desktop:build）。
PowerShell 5.1 请勿用 &&，验证用 .\node_modules\.bin\tsc.cmd、.\node_modules\.bin\vitest.cmd、pnpm build 链脚本及 node scripts/check-source-size.mjs；完成后走三轮收敛审查并仅暂存 Phase 1 文件做本地 git commit（保留工作区其他未提交修改）。
```

### 历史手令 B：Phase 2（已合入 `0e24c67`、`e930fe1`）

```text
请按 docs/RESOURCE-OPTIMIZATION-PLAN.md 第二章「Phase 2」直接施工（当前基准分支 dev，要求 Phase 1 已合入）。
先读 docs/ARCHITECTURE-DECISIONS.md、src/storage/schema4-migration.ts、src/storage/account-ai-features.ts、src/app/account-controller.ts、src/app/web-account-runtime.ts、src/app/online-keeper.ts。
仅实现 Phase 2（新增 resource-tier-store.ts、browser-slot-scheduler.ts、tests/integration/browser-slot-scheduler.test.ts，登记 lazyExtensionTables，并按行数预算做最小接线；严格落实 5 重休眠门禁、<= 3 号零变化与状态诚实标注，单文件 <= 800 行，严禁改动无关模块）。
验证通过定向集成测试、schema4 迁移测试、check-source-size 与 check-privacy，完成三轮收敛审查后仅暂存 Phase 2 文件做本地 git commit。
```

### 历史手令 C：Phase 3（已合入 `9fc6754`、`417b50e`、`19c078d`）

```text
请按 docs/RESOURCE-OPTIMIZATION-PLAN.md 第二章「Phase 3」直接施工（当前基准分支 dev，要求 Phase 2 已合入）。
先读 src/contracts/ai-runtime.ts、src/storage/account-ai-features.ts、src/knowledge/service.ts、src/knowledge/embedding-engine.ts、src/observability/browser-metrics.ts、src/app/diagnostics.ts。
仅实现 Phase 3（在 account_ai_features 增加向后兼容 retrievalPolicy 默认 FTS5_ONLY 并锁死本地 ONNX 默认不加载；新增旁路多树聚合 src/observability/fleet-browser-resources.ts 解决 browser-metrics.ts:48 多树 PROCESS_AMBIGUOUS，禁止破坏原单树函数及既有单测；禁止改动已达 799 行的 src/app/service.ts，接线放 diagnostics.ts）。
验证通过 tests/unit/retrieval-policy-and-resource-rollup.test.ts、tsc、check-source-size 与 check-privacy，完成三轮收敛审查后仅暂存 Phase 3 文件做本地 git commit。
```
