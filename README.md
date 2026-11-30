<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/variants/inbora-horizontal-white-1200.png" />
    <img src="assets/brand/variants/inbora-horizontal-black-1200.png" alt="inbora" width="320" />
  </picture>
</p>

<p align="center">Windows 本地优先的智能客服桌面工作台</p>

# inbora

inbora 运行在你自己的 Windows 上，用于值守评论与私信：收取消息、人工回复，以及在你开启开关后执行受控的自动回复。知识库、浏览器配置、发送记录和模型密钥都留在本机。只有在你配置并启用某个模型时，才会向该云端模型服务发出请求。

当前开发版 **0.3.5**。技术栈是 Tauri v2、React、Node.js / TypeScript、Playwright 与 SQLite。

## 一眼看清现状

| | |
|---|---|
| 已有实机范围 | 单账号抖音：评论（含楼中楼）与私信的收取、人工回复、受控自动回复 |
| 当前桌面 | 九个工作区，Harbor Frame（归港方匣）暖白纸感 / 深松青，浅色与深色，真实后端已接线 |
| 离线 / 合成已验证，待实机补验 | 企业微信智能机器人、微信客服、小红书与 B 站隔离网页连接器（未完成私有目录真页 DOM 校准前严格禁发）；ADR-007 混合检索、8 阶段自动回复与渐进四槽位多模型；浏览器槽位休眠调度与资源裁剪；账号登录与隔离工作空间；真实付费模型调用；本人语料上的知识库与回复人格；真实库 `schema3 -> schema4` 升级；9 页原生窗口走查 |
| 暂未实施 | 个人微信 4.x 纯 UIA（阶段 4 第三批） |
| 离线视觉预览 | `ui-preview/` 用合成数据与演示头像独立预览九页版式，不连接真实后端与数据库 |

实机基线是 Windows 10 专业版 x64 Build 19045。Windows 11 与安装包分发仍待正式验收。

## 工作台

侧栏按日常使用分成三组，共九个工作区：

- **日常运营**：工作台总览、会话中心
- **资产与智能**：账号与通道、自动化规则、知识库与人格、多模型配置
- **治理与系统**：调度与审计、数据统计、系统设置

会话中心同时处理评论和私信。自动回复有统一开关；关掉之后，账号仍在线收取，人工回复也正常保留。外发统一经由唯一 `SendCoordinator` 落库持久意图并单次提交；发送结果不明或进程中断恢复时，系统只做有界的只读核对，不会自动重发。网页里尚未发出的人工草稿会保留；遇到安全验证时，在原来的无头页面里由人完成。自动回复支持 ADR-007 的 8 阶段流水线（碎片消息聚合、自定义与平台双层敏感词拦截、三档写动作节流、精细转人工归因、高置信 FAQ 精确直出、召回调试台，以及从人工已解决对话提炼候选 FAQ）。

知识库可以导入 TXT、MD、DOCX、文字 PDF、CSV、XLSX，也可以从已确认的聊天样本里整理回复人格，再做试聊对比。检索在本机 SQLite 中采用中文词级 FTS5 + 本机 ONNX 向量混合检索（受账号 `retrievalPolicy` 门控，ONNX 缺失或未就绪时自动降级为增强版 FTS5 不阻塞），不训练、不微调模型权重。本人真实语料上的质量，还需要在开发窗口里实测确认。

模型连接支持 DeepSeek、OpenAI、Claude、Gemini、通义千问、豆包、硅基流动、OpenRouter，以及自定义公网 HTTPS 云端地址。路由采用 `primary`、`vision`、`utility`、`embedding` 渐进四槽位（向后兼容 SQLite `m_selection`，只配 `primary` 即可运行）。密钥放在后端内存里；勾选本机保存时，使用 Windows 当前用户 DPAPI。生成请求不会自动重试。受控扩展能力包括按账号默认关闭的多模态看图隔离（严禁发送真实缓存头像与固定说明）、授权附带本地素材库图片回复，以及白名单只读外部业务工具（订单、物流、库存，禁止写操作与绕过发送）。

底层已抽离共享契约 `src/contracts/` 与 `PlatformConnector`、单库 `schema4`、鉴权协议 v2、独立的 Node Browser Worker（禁止直连 SQLite）与 Tauri Rust 的 Win32 能力桥。多平台已合入企业微信智能机器人（`wecom-aibot` 长连接）、微信客服（`wechat-kf` 官方 API）、小红书（`xiaohongshu`）与 B 站（`bilibili`）隔离网页连接器（均为离线/合成验证）；多账号运行引入 Browser Slot Scheduler（5 道门禁休眠与槽位轮转）、无头浏览器裁剪、资源过滤、空闲页回收及全局浏览器资源诊断，以及本地用户鉴权、隔离工作空间与账号清理删除。

「数据统计」页接入纯只读 SQLite 聚合读模型（`getAnalytics`）与防公式注入脱敏 CSV 导出；本机私有目录头像安全缓存（`AvatarCacheStore`）与受控只读预览（`getAvatarPreview`）与模型输入及目标放行严格隔离。本机另提供 stdio MCP 入口（`@modelcontextprotocol/server` 2.4.0），开放 16 个受控工具，沿用同一套授权与唯一发送协调器。

更细的操作、恢复和工具列表见 [操作与恢复手册](docs/AUTOMATION-OPERATIONS.md)。手册里部分早期入口名称仍以侧栏九个工作区为准，发送、人稿和急停的安全规则没有改变。

## 环境

在 Windows 10 / Windows 11 x64 上开发。

| 依赖 | 要求 |
|---|---|
| Node.js | `>=24.22.1 <25`，或 `>=26.13.0 <27` |
| pnpm | `11.25.0` |
| 浏览器 | Microsoft Edge |
| SQLite | `better-sqlite3@13.0.3` 预编译 Node-API 包（禁止隐式 `node-gyp`） |
| 桌面壳 | Rust 与 MSVC（Tauri 开发窗口需要） |

日常启动的是 Tauri 开发窗口。要做出可安装包时，再运行 `pnpm desktop:build`。

## 启动

在项目根目录安装依赖：

```powershell
pnpm install --frozen-lockfile
```

然后用下面任一方式打开开发窗口：

```powershell
.\启动inbora.cmd
```

```powershell
pnpm desktop:dev
```

`启动inbora.cmd` 使用当前 `PATH` 中的 `pnpm`；找不到时，会尝试开发机上已有的本地回退目录。若存在 `.local\start-development.cmd`，启动会交给该脚本；否则执行 `pnpm desktop:dev`。窗口打开后，在连接页打开或恢复本机私有运行目录。

桌面前端热更新地址是 `http://127.0.0.1:1420`。

只浏览版式、不连接后端、数据库或平台账号时，可以单独跑离线预览：

```powershell
cd ui-preview
npm.cmd install
npm.cmd run dev
```

浏览器打开 `http://127.0.0.1:4173`。预览里的数字、账号和头像都是合成的。

## 常用命令

```powershell
pnpm typecheck
pnpm test
pnpm test:integration
pnpm test:e2e
pnpm build
pnpm test:built
pnpm check:privacy
pnpm check:source-size
```

```powershell
pnpm desktop:dev:web     # 只启动桌面前端 Vite
pnpm desktop:dev         # Tauri 开发窗口、Vite 热更新与 Node Sidecar
pnpm auth:server         # 本地开发鉴权服务入口
pnpm inbora --help       # 源码 CLI（tsx）
node dist/cli.js --help  # 编译后的 CLI；需先执行 pnpm build
```

日常值守以桌面为准。CLI 仍保留内核操作入口，默认数据目录是 `%LOCALAPPDATA%\inbora`，可用 `--runtime <私有目录>` 改到别处。`compare-modes` 已停用。schema3 / schema4 上，草稿和发送以桌面客户端为准；帮助文本里仍列出的 `approve` 与 `retry-comment-once` 属于早期入口。

## 数据放在哪里

浏览器 Profile、Cookie、API Key、SQLite 数据库、私人消息、本机缓存的真实头像，以及原始页面证据，都只放在私有运行目录。这些内容不要提交进仓库。

发送意图和预算记录留在数据库里。需要备份或恢复时，按 [操作与恢复手册](docs/AUTOMATION-OPERATIONS.md) 做在线备份；已经发生过真实外发之后，不要用旧快照盖掉意图、回执或已用额度。

## 界面参考

下面两张图来自 `assets/brand/screenshots/`，由 `ui-preview/` 以合成数据渲染，用来固定 Harbor Frame 的版式。正式九页工作台已在 `desktop/` 完成真实后端接线，待原生开发窗口实机走查。

<p align="center">
  <img src="assets/brand/screenshots/01-overview.png" alt="工作台总览视觉基线，离线合成数据" width="780" />
</p>

<p align="center"><sub>工作台总览 · 离线合成数据</sub></p>

<p align="center">
  <img src="assets/brand/screenshots/02-inbox-light.png" alt="会话中心浅色视觉基线，离线合成数据" width="780" />
</p>

<p align="center"><sub>会话中心 · 离线合成数据</sub></p>

`assets/brand/screenshots/` 里一共七张 2x 参考图。上面两张之外，还有深色会话、账号、知识库、模型和添加账号。标识、色彩、字体和九页规格见 [品牌标识与阶段 5 前端视觉规范](assets/brand/BRAND-AND-UI-SPEC.md)，预览目录说明见 [ui-preview/README.md](ui-preview/README.md)。

## 文档

| 文档 | 什么时候读 |
|---|---|
| [架构决策与演进路线](docs/ARCHITECTURE-DECISIONS.md) | 路线为何如此（ADR-001 至 ADR-007），以及全程保留的安全红线 |
| [核心契约与 schema4](docs/CORE-PROTOCOL-AND-SCHEMA4.md) | 连接器、协议 v2、单库迁移、浏览器 Worker、Win32 桥 |
| [阶段交接与实机待验](docs/STAGE-HANDOFF.md) | 阶段 0 至 5 与 ADR-007 哪些离线已通过，哪些还要本人实机补验 |
| [资源与硬件成本优化方案](docs/RESOURCE-OPTIMIZATION-PLAN.md) | 浏览器槽位调度、休眠门禁、无头裁剪与资源诊断设计 |
| [操作与恢复](docs/AUTOMATION-OPERATIONS.md) | 值守、安全验证、本机 MCP 的 16 个工具、备份 |
| [知识与回复人格](docs/KNOWLEDGE-PERSONA.zh-CN.md) | 导入、样本、人格学习与试聊的数据边界 |
| [多模型路由契约](docs/MODEL-CONTRACT.md) | 单一主路由与渐进四槽位路由、看图隔离、只读工具与九家供应商矩阵 |
| [品牌与视觉规范](assets/brand/BRAND-AND-UI-SPEC.md) | Harbor Frame、主题、字体和页面规格 |
| [界面预览说明](ui-preview/README.md) | 离线九页预览的命令与目录 |
| [第三方来源与许可](UPSTREAM.md) | 依赖版本、上游核对记录与许可证归档 |

## 已清理的旧材料

早期静态效果图和单页 HTML 原型已经从仓库移除。界面以 `desktop/`、`assets/brand/` 和 `ui-preview/` 为准。早期 PoC 的过程记录只留在本机忽略目录，供审计回溯，不作为现行操作说明。
