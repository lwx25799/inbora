# Inbora 硬件与运行成本优化执行方案（0.3.5）

- **编制日期**：`2026-11-28`
- **适用基线**：`0.3.5`（`dev` 分支，当前单账号抖音实机 GO，阶段 3/4/5 离线回归已合入）
- **文档状态**：待审批执行方案（未经批准不修改业务源码；本方案不新增外部付费依赖）
- **核心目标**：在守住 [ADR-004](ARCHITECTURE-DECISIONS.md) 全部硬安全红线（唯一 `SendCoordinator`、未知不重发、急停不自解、网页人稿零覆盖、禁伪造指纹/覆写 UA）的前提下，将 10–20 个网页客服账号的本机常驻内存门槛从 ~5–8 GB（16 GB 主机）压降至 **~1.2–2.0 GB（4–8 GB 主机可稳跑）**。
- **度量口径**：所有优化前后的内存与进程对比，统一采用现有 OS 资源采样器 [browser-resources.ts](../src/observability/browser-resources.ts) 输出的 `reports/browser-resources.json`（统计 `workingSetBytes`、`privateBytes` 的 P50 / P95 / Max、`browserProcesses` 与 `pageCount`）。

---

## 一、现行源码资源消耗诊断（实查证据）

通过核查现行源码，当前硬件开销主要来自 5 个具体实现点，而非业务功能必需：

1. **完整桌面 Edge 启动与无头参数缺口**
   - [profile-owner.ts](../src/browser/profile-owner.ts#L18) 与 [browser-worker-entry.ts](../src/workers/browser-worker-entry.ts#L137-L139) 均固定启动完整桌面版 `channel: 'msedge'`。
   - 主连接器路径缺少 `serviceWorkers: 'block'`；两条路径均缺少无头低内存裁切参数（`--disable-gpu`、`--disable-extensions`、`--disable-background-networking`、`--disable-sync`、`--disable-component-update`、`--disable-default-apps`、`--no-first-run`、`--metrics-recording-only`）。
2. **网络层缺少富媒体拦截**
   - [browser-worker-entry.ts](../src/workers/browser-worker-entry.ts#L428-L433) 的 `guardRequest` 对全部 `GET`、`HEAD`、`OPTIONS` 请求直接 `route.fallback()` 放行。
   - [media-pause.ts](../src/browser/media-pause.ts) 仅在 DOM 挂载后调用 `HTMLMediaElement.prototype.pause()` 静音停播，视频流、大体积字体与装饰图片仍会完成网络拉取和解码缓存。
3. **冗余 Page 常驻不回收**
   - [profile-owner.ts](../src/browser/profile-owner.ts#L20-L23) 与 [browser-worker-entry.ts](../src/workers/browser-worker-entry.ts#L144-L160) 在无头启动时强制建双 Page。
   - [browser-worker-entry.ts](../src/workers/browser-worker-entry.ts#L83-L84) 额外维护 `observePages`（最多 2 个）与 `verifyPages`（最多 2 个），且在 `pageFor` 创建后永不主动关闭，单账号最高常驻 6 个渲染 Page。
4. **多账号全量常驻，未落地 ADR-003 轮转**
   - [account-controller.ts](../src/app/account-controller.ts#L195-L212) 在启动时挂载全部 `ACTIVE` 网页账号；[online-keeper.ts](../src/app/online-keeper.ts) 仍按单号常驻逻辑直接 `open("headless")`，尚未落地 [ADR-003](ARCHITECTURE-DECISIONS.md) 已批准的「大于 3 个网页账号可选服务等级轮转」。
5. **本地 ONNX 向量模型防回弹确认**
   - 核查 [embedding-engine.ts](../src/knowledge/embedding-engine.ts#L77-L85) 与 [embedding-engine.ts](../src/knowledge/embedding-engine.ts#L366-L388)，当前 `DEFAULT_ONNX_MODEL_SPEC.expectedSha256` 为 `null` 且未注入本地 ONNX runtime，运行态默认走零额外内存的 `FTS5_ENHANCED`。需在配置契约层显式锁定低配默认策略，防止后续接入 runtime 后常驻内存反弹 300–500 MB。

---

## 二、方案架构、简单性闸门与规则冲突声明

### 2.1 组件协作图（无循环依赖）

```text
AccountController
  └──> BrowserSlotScheduler (服务等级 / 休眠门禁 / 内存水位限流)
         ├──> BrowserWorkerHost / BrowserService (open / close 释放 OS 进程内存)
         │      └──> LaunchOptions + ResourceFilter ──> Edge / Chromium
         └──> BrowserResources (只读采样并汇总 reports/browser-resources.json)
```

- 控制流单向向下：`BrowserResources` 仅采样并上报只读指标，不直接驱动连接器开关；`BrowserSlotScheduler` 依据水位与账号策略调用既有 `open()` / `close()` 接口，不绕过 `AccountActor` 或 `SendCoordinator`。

### 2.2 简单性闸门（Simplicity Gate）

- **暴力最小版**：仅实施 **Phase 1**（无头裁切启动参数 + `media`/`font` 网络拦截 + `verifyPages` 即用即关），不改 SQLite schema、不新增调度器，单账号立省约 25%–45% 内存。
- **推荐组合**：顺序实施 **Phase 1 + Phase 2 + Phase 3**（每阶段独立可合入，20 账号内存预期压降 70%–75%）。
- **表面增量（Surface Delta）**：
  - Phase 1：`+0` 新增用户配置项、环境变量或命令行参数；
  - Phase 2：仅新增 1 张惰性表 `account_resource_tier`（默认零配置按活跃网页号数量自动生效）与 1 个只读状态枚举字段 `hibernating`；
  - Phase 3：仅新增 1 个知识库检索策略枚举 `retrievalPolicy`。
- **文件规模声明**：Phase 1–3 跨阶段共涉及约 15–18 个源码与测试文件（超过 8 个文件），按 3 个独立工作包分阶段送审合入；每阶段合入后系统均完整可用，单个受影响文件严格 `<= 800` 物理行。

### 2.3 现行规则与 ADR 冲突声明

- **Phase 1 – Phase 3**：与现行 `AGENTS.md` 及 `ADR-001 ~ ADR-007` **零冲突**。Phase 2 直接落实 ADR-003 第 1 条（「单账号场景保持默认持续在线，大于 3 个网页账号允许引入可选服务等级轮转」）。
- **Phase 4（需先修订 ADR 才可施工）**：
  1. **4A 切用 `chrome-headless-shell`**：冲突当前「复用系统已安装 Edge、零额外浏览器二进制下载」约定；
  2. **4B 受控分桶单进程多 `BrowserContext`**：冲突 `AGENTS.md` 1.6「同账号严格单专属 Profile、单 `ProfileOwner`」及 ADR-001「独立 Node Browser Worker 隔离」；
  3. **4C 后台卸载 Tauri WebView2 / 按需本地 Web 控制台**：冲突 ADR-001「Tauri v2 + React + 鉴权 stdio 唯一桌面形态」。

---

## 三、现阶段可执行路线（Phase 1 – Phase 3）

每个阶段均作为独立工作包推进，遵循 [ADR-005](ARCHITECTURE-DECISIONS.md) 的三轮独立审查闭环。

### Phase 1：浏览器无头瘦身、安全富媒体拦截与冗余 Page 回收

- **范围与非范围**：仅优化单账号无头浏览器启动参数、只读资源网络拦截与辅助 Page 生命周期；不改多账号调度、不改有头人工登录窗口、不触碰发送路径与 SQLite 表结构。
- **涉及文件（预计 5–6 个）**：
  - 新增 `src/browser/launch-options.ts`：统一输出 `buildBrowserLaunchOptions(mode)`。`headless` 模式注入 `serviceWorkers: 'block'` 与 `--mute-audio`、`--disable-gpu`、`--disable-extensions`、`--disable-background-networking`、`--disable-sync`、`--disable-component-update`、`--disable-default-apps`、`--no-first-run`、`--metrics-recording-only`；`headed` 模式仅保留 `--mute-audio`、`--no-first-run`。严禁写入 UA 覆写或反检测伪造参数。
  - 新增 `src/browser/resource-filter.ts`：提供 `installHeadlessResourceFilter(context, options)`。仅在 `headless` 生效；固定拦截 `resourceType` 为 `media` 与 `font` 的只读请求；`image` 仅在同时满足 `!isManualRecoveryActive() && !isSecurityOrCaptchaUrl(url) && !allowVisionPreview && !syncCustomerAvatars` 时拦截。任何 URL 解析异常或状态不确定分支一律调用 `route.fallback()` 放行。
  - 修改 [profile-owner.ts](../src/browser/profile-owner.ts) 与 [browser-worker-entry.ts](../src/workers/browser-worker-entry.ts)：接入上述两模块；`verifyPages` 在 `verifyExisting` 的 `finally` 块立即 `close()`；`observePages` 在空闲超过 `60_000 ms`（且确认无未保存人稿、无 `prepared`、无 `sendWindow`）后自动 `close()`；非抖音平台无头启动按通道按需惰性建 Page（保留抖音主账号双 Page 兼容，避免破坏既有回归）。
  - 新增单测与更新集成测试：`tests/unit/browser-resource-trim.test.ts`（并同步补充构建链验证）。
- **测试路径**：
  - 正常路径：无头参数包含裁切 flags、`media`/`font` 返回 `abort`、`verifyExisting` 结束立即关闭 `verifyPages`、`observePages` 超时回收。
  - 错误路径：拦截判断抛错时回退 `route.fallback()`；页面已关闭时重复释放不抛异常。
  - 边界路径：`headed` 模式不挂资源拦截；`manualRecoveryActive` 为 `true` 或验证码域名放行全部图片；存在未保存人稿、活跃 `prepared` 或 `sendWindow` 时拒绝回收 `observePages`。
- **验证命令与实机指标**：
  - 离线：`pnpm typecheck`、`vitest run tests/unit/browser-resource-trim.test.ts`、`pnpm build` + 双链烟测。
  - 实机对比指标：同一真实账号启动后稳态采集 10 分钟，对比 `reports/browser-resources.json` 中 `workingSetBytes.p95` 与 `pageCount`（目标单号内存下降 25%–45%，无额外验证码触发）。
- **回滚方式**：仅改运行期无状态逻辑，零数据库变更；按工作包 `git revert` 即可无损恢复。

### Phase 2：多账号服务等级与冷热休眠轮转调度（落地 ADR-003）

- **范围与非范围**：落实 [ADR-003](ARCHITECTURE-DECISIONS.md)「>3 网页账号服务等级轮转」；不改单账号默认持续在线体验，不修改官方 API 通道（`wecom-aibot` / `wechat-kf`），严禁把休眠当作日常暂停状态或清除发送/游标数据。
- **存储与契约变更**：
  - 新增惰性扩展表 `account_resource_tier(account_id TEXT PRIMARY KEY, tier TEXT NOT NULL CHECK(tier IN ('RESIDENT','ROTATING')), max_idle_ms INTEGER NOT NULL DEFAULT 180000, updated_at INTEGER NOT NULL)`，同步登记进 [schema4-migration.ts](../src/storage/schema4-migration.ts#L25-L28) 的 `lazyExtensionTables`，受 [migration-inventory.ts](../src/storage/migration-inventory.ts) 迁移核验覆盖。
  - 零配置默认规则：当前活跃网页账号总数 `<= 3` 时全部固定 `RESIDENT`；`> 3` 时按加入/权重顺序保留前 3 个网页账号为 `RESIDENT`，其余自动归为 `ROTATING`。
  - 状态契约新增 `hibernating: boolean` 与 `nextPollAt: number | null`，前端仅用业务语言展示「低频轮转待机中（上次/下次巡检时间）」，不得宣称实时在线。
- **涉及文件（预计 7–8 个）**：
  - 新增 `src/app/browser-slot-scheduler.ts`：参考 [apify/crawlee](https://github.com/apify/crawlee) 内存水位与有界池机制，控制同时开启的 `ROTATING` 账号槽位上限（默认 `maxRotatingSlots = 2`，且当本机可用内存低于安全阈值时自动缩减为 `1`）。休眠前必须全部通过强门禁：`connector.isIdle()`、SQLite 无该账号 `INTENT_RECORDED` 在途意图、无 `manualRecoveryActive` 或 `loginRecovery`、页面无未保存人稿、且本次已驻留 `>= minResidentMs (90_000 ms)` 以防高频启停抖动。休眠通过既有 `connector.close()` 释锁释放全部 Edge 进程内存，保留授权、自动回复开关、急停与收取游标。
  - 修改 [account-controller.ts](../src/app/account-controller.ts)、[web-account-runtime.ts](../src/app/web-account-runtime.ts)、[online-keeper.ts](../src/app/online-keeper.ts)、[schema4-migration.ts](../src/storage/schema4-migration.ts)、[account.ts](../src/contracts/account.ts) 与运行态只读视图；统一纳管 `isDouyinSecondaryAccount` 与小红书/B 站连接器。
  - 新增测试：`tests/integration/browser-slot-scheduler.test.ts`。
- **测试路径**：
  - 正常路径：`<= 3` 网页账号全常驻零轮转；6 个网页账号时 3 常驻 + 2 轮转槽位公平轮流唤醒与休眠；唤醒后复用原有游标续收。
  - 错误路径：单账号唤醒或登录失败触发退避并立即释放槽位给下一排队账号；进程崩溃恢复不自动重发未确认意图。
  - 边界路径：存在 `INTENT_RECORDED`、未保存人稿或人工恢复会话时拒绝休眠；急停生效时冻结唤醒；`ROTATING` 采集间隔 `< 120_000 ms` 时自动钳位或提示保留常驻避免冷启抖动。
- **验证命令与实机指标**：
  - 离线：`pnpm typecheck`、`vitest run tests/integration/browser-slot-scheduler.test.ts`、`vitest run tests/integration/schema4-migration.test.ts`。
  - 实机对比指标：模拟或挂载 6–10 个网页账号连续运行 1 小时，核对峰值 `browserProcesses`、`workingSetBytes.max` 与轮转切换耗时（预期 10 账号总浏览器内存控制在 2 GB 以内）。
- **回滚方式**：惰性表不影响既有业务表结构；`git revert` 后删除或忽略该扩展表，原有账号自动恢复全量挂载，零数据损失。

### Phase 3：非浏览器常驻内存防守与全账号资源汇总观测

- **范围与非范围**：固化知识库检索的低内存默认策略，并补齐全账号浏览器总资源汇总；不删除现有 FTS5 与云端 `embedding` 槽位能力，不引入新本地推理框架。
- **涉及文件（预计 4–5 个）**：
  - 修改 [embedding-engine.ts](../src/knowledge/embedding-engine.ts) 及知识库设置存储/命令契约：增加显式配置 `retrievalPolicy: 'FTS5_ONLY' | 'CLOUD_EMBEDDING' | 'LOCAL_ONNX'`，默认 `FTS5_ONLY`（已配置云端 `embedding` 槽位时支持 `CLOUD_EMBEDDING`）。未由用户显式切换为 `LOCAL_ONNX` 前，禁止自动下载或加载本地 ONNX 模型，避免常驻增加 300–500 MB 内存。
  - 修改 [browser-resources.ts](../src/observability/browser-resources.ts) 及相关契约：聚合统计主连接器与全部活跃 Browser Worker 的 `totalWorkingSetBytes`、`totalPrivateBytes`、`activeWorkerCount`、`hibernatingCount`，直接供给 `BrowserSlotScheduler` 作水位控制依据，并在「运行状态」页展示汇总数据。
  - 新增单测：`tests/unit/retrieval-policy-and-resource-rollup.test.ts`。
- **测试路径**：默认配置下即使存在未启用本地模型文件也不主动加载进内存；切换 `CLOUD_EMBEDDING` 走既有受控云端路由；多账号资源聚合跳过已关闭连接器并正确处理采样超时降级。
- **验证命令与回滚**：`pnpm typecheck` 与新增单测通过；不改核心发送/知识库表结构，支持直接代码回滚。

---

## 四、脆弱假设检验与攻击视角

### 4.1 脆弱假设（Premise Collapse）

1. **假设**：无头拦截 `image` 不会影响 DOM 可见性校验（`getClientRects()` / `isVisible()`）或误拦未列明的验证码资源。
   - **失效后果**：页面布局尺寸塌陷导致误报 `NATIVE_REPLY_DOM_CHANGED`，或安全挑战图加载失败卡死。
   - **变形对策**：Phase 1 默认仅强拦 `media`/`font`；`image` 拦截设为按平台校准门控，且安全态/人工恢复期/含图业务全量放行。
2. **假设**：`ROTATING` 账号的巡检周期足够宽松（`>= 120_000 ms`），冷启 Edge 的 CPU 耗时低于常驻收益。
   - **失效后果**：若用户把轮询周期设成 15 秒（[automation.ts](../src/contracts/automation.ts#L10-L11) 下限 `15_000 ms`），频繁冷启会导致 CPU 持续飙高且内存来不及释放。
   - **变形对策**：强约束 `minResidentMs = 90_000` 且仅允许 `intervalMs >= 120_000` 的账号进入休眠轮转，高频账号保留常驻或提示调整巡检间隔。
3. **假设**：空闲 60 秒关闭 `observePages` 不会拖慢高频翻页续查。
   - **失效后果**：连续翻页中途频繁关页重建导致单轮采集超时。
   - **变形对策**：仅在单轮巡检完全结束后开始 60 秒空闲倒计时，翻页循环内保持复用不回收。

### 4.2 三大攻击视角检查

| 攻击视角 | 风险点 | 防护与降级手段 |
|---|---|---|
| **依赖失败** | 系统资源采样器超时或受限无法读取 OS 内存；网络拦截钩子内部抛错 | 采样失败时 `BrowserSlotScheduler` 自动退回静态 `maxRotatingSlots = 2` 保底；拦截路由 catch 后一律 `route.fallback()` 放行 |
| **10x 负载爆炸点** | 当网页账号规模扩至 50+ 时，单机轮转单轮延时将突破 10 分钟，调度队列成为瓶颈 | Phase 2 明确适用上限为单机 10–25 网页号；达到 30–50+ 号需切入 **Phase 4B 分桶多 Context** 或后续 **多节点远端执行器** |
| **回滚成本** | 上线后若某平台出现未预期的兼容性或休眠漏收问题 | Phase 1–3 均保留既有 `SendCoordinator`、单库账本与原始 Profile；任一阶段回滚代码均零数据库损坏与意图丢失 |

---

## 五、Phase 4：需先修订 ADR 审批的进阶降本方案（暂不直接实施）

以下三项可继续把资源压降推向极限，但与现行架构裁决或运行基线冲突，须先批准修订对应 ADR 再行立项：

1. **4A：无头通道切换 Playwright `chrome-headless-shell`**
   - **收益**：去掉完整桌面 Edge UI/窗口外壳依赖，每进程再省 ~80–150 MB。
   - **前提冲突**：需修订「复用系统 Edge、不随应用分发浏览器内核」约定，并要求与有头登录用的完整 Chromium **严格锁同主版本**，防止同一 Profile 目录因版本不匹配触发 SQLite/LocalStorage schema 降级报错。
2. **4B：受控分桶单进程多 `BrowserContext`**
   - **收益**：每 5–10 个同平台低风控风险账号共享 1 个无头浏览器进程、独立 `BrowserContext` 隔离 Cookie，单账号边际内存可降至 ~50–80 MB（20 号压入 ~1 GB 内）。
   - **前提冲突**：需修订 `AGENTS.md` 1.6 与 ADR-001；且实施前必须先验证抖音/小红书/B 站脱离 `--user-data-dir`、仅靠 `storageState`（尤其含 IndexedDB 场景）恢复登录态的实机可用率与进程级崩溃恢复机制。
3. **4C：后台挂机卸载 Tauri WebView2 / 按需本地控制台**
   - **收益**：长期后台值守时彻底释放常驻 WebView2 渲染器约 150–250 MB 内存。
   - **前提冲突**：需修订 ADR-001 桌面进程形态；可选保留 Rust 最小托盘壳并在最小化/后台挂机时销毁 WebView2 窗口（需要查看时重建），或演进为纯后台守护进程 + 受一次性鉴权令牌保护的 `127.0.0.1` 网页控制台。

---

## 六、后续优化跟踪池（当前做不了 / 客观条件未就绪）

| 候选项与许可 | 核查基线（2026-11-28） | 潜在硬件收益 | 当前阻塞证据（做不了的原因） | 解锁触发条件与半天 PoC 门槛 |
|---|---|---|---|---|
| **[Obscura](https://github.com/h4ckf0r0day/obscura)**（`Apache-2.0`，Rust + V8） | `v0.2.7`，提供原生 Windows x64 包、渲染截图及 `--storage-dir` | 单实例 ~30 MB，有希望在不改 Windows 形态下取代重型 Chromium | 上游已确认存在阻塞：页面内 `WebSocket` 打开后不连网且 `send()` 静默丢弃（`#1038`）；同源 `fetch()` 缺默认 `Referer`（`#875`）；iframe ES module 被跳过（`#1528`） | 上游修复 `#1038` 与 `#875` 后，用标准（非 stealth）版跑 4 项半天 PoC：① 私信/评论页正常渲染；② 收取新消息不漏；③ 回复送达不即刻弹验证；④ 72 小时挂机掉线率接近现役 Edge |
| **[Lightpanda](https://github.com/lightpanda-io/browser)**（`AGPL-3.0`，Zig + V8） | `v1.0.6`，仅 Linux glibc / macOS，默认含遥测（须设 `LIGHTPANDA_DISABLE_TELEMETRY=true`） | 社区实测单页 ~7 MB（20 页 ~140 MB），适合 Linux 服务端高密部署 | 无原生 Windows 二进制（`#2330`、`#4195`）；无有头窗口与真图形管线，Turnstile 挂起（`#1869`）、Playwright 拖拽（`#4186`）及滚动命中（`#4171`）未完备；`Session` 仅存内存无落盘 Profile；重型 SPA 静默失效与 `AGPL-3.0` 商业边界 | 上游出原生 Windows 或产品迁往 Linux 服务端后，先跑通上述同款 4 项半天 PoC，并通过 `AGPL-3.0` 独立进程边界与按需 Chromium 登录兜底评审 |
| **Playwright WebKit 实机对比**（`LGPL`/`BSD`） | 原生支持 Windows / Linux 无头 | 常见场景比 Chromium 省约 30%–50% 内存，带真图形截图与 WebSocket | 使用 Apple JavaScriptCore（非 V8），国内重度按 Chrome 优化的 SPA 兼容性及小众指纹风控未知 | 多账号实测阶段选 1 个测试号对比 72 小时稳定性与掉线率 |
| **Linux 轻量多节点远端执行器** | 见根目录多账号风控方案路线 C | 单机内存触顶后横向拆至多台廉价 VPS | 需新建跨节点安全认证、远程 `OwnerLock` fencing 与增量数据同步 | 单机 Phase 1–3 与 4B 均触及硬件上限时再立项 |
| **平台官方无浏览器接口持续替代** | 企微 WS / 微信客服 API 已进阶段 4 | 单通道近似零浏览器内存开销 | 个人社媒号受平台开放资质、接口配额与商业授权边界限制 | 随各平台开放能力与账号主体资质同步接入 |

**明确排除的候选方案（不投入调研与适配）**：
- **`daijro/camoufox`**（`MPL-2.0`）：反检测指纹浏览器，单实例仍需 ~200 MB+ 且指纹伪造路线不符合本仓合规红线。
- **`pinchtab/pinchtab`**（`MIT`）：只把控制面与 AI 文本抽取做轻，底层驱动的仍是完整 Chrome 进程，无法降低浏览器本身硬件开销。
- **`browserless/browserless`**：商业使用受限且基于 Docker 化完整 Chrome，不降单内核内存。
- **`servo/servo` / `Ladybird`**：通用实验或桌面新引擎，CDP/Playwright 兼容与重型 SPA 生态远未就绪。

---

## 七、前置条件、外部凭据与通用验证命令

- **外部凭据清单**：Phase 1–3 **零新增第三方 API Key、付费账号或云端服务**；仅当 Phase 3 用户主动选用 `CLOUD_EMBEDDING` 时复用既有阶段 2 多模型连接配置；实机前后内存对比复用本机已有测试账号运行目录。
- **通用门禁检查命令**（每阶段施工完成必须通过）：

```powershell
pnpm typecheck
node scripts/check-source-size.mjs
node scripts/check-privacy.mjs
pnpm build
pnpm test:built
```

- **实施约束备忘**：单文件严格 `<= 800` 物理行；未获用户明确要求不运行 `pnpm desktop:build`；严禁顺手重构无关文件或修改测试断言。
