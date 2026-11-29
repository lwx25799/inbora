<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/variants/inbora-horizontal-white-1200.png" />
    <img src="assets/brand/variants/inbora-horizontal-black-1200.png" alt="inbora" width="320" />
  </picture>
</p>

<p align="center">Windows 本地优先的智能客服桌面工作台</p>

# inbora

inbora 跑在你自己的 Windows 上，用来值守抖音评论和私信：收取消息、人工回复，以及在你打开开关后做受控的自动回复。知识库、浏览器配置、发送记录和模型密钥都留在本机。只有在你配置并启用某个模型时，才会向该模型服务发出请求。

当前开发版 **0.3.5**。技术栈是 Tauri v2、React、Node.js / TypeScript、Playwright 与 SQLite。

## 一眼看清现状

| | |
|---|---|
| 已有实机范围 | 单账号抖音：评论（含楼中楼）与私信的收取、人工回复、受控自动回复 |
| 当前桌面 | 八个工作区，Harbor Frame（归港方匣）暖白纸感 / 深松青，浅色与深色 |
| 代码已合入，待本人实测 | 多模型切换的真实付费调用、本人语料上的知识库与回复人格、真实库升到 schema4 |
| 尚未开始 | 企业微信、微信客服、小红书、B站、个人微信等真实平台接入 |
| 离线视觉预览 | `ui-preview/` 用合成数据预览九页版式；其中「数据统计」还没有进入当前桌面 |

实机基线是 Windows 10 专业版 x64 Build 19045。Windows 11 与安装包分发仍待正式验收。

## 工作台

侧栏按日常使用分成三组：

- **日常运营**：工作台总览、会话中心
- **资产与智能**：账号与通道、自动化规则、知识库与人格、多模型配置
- **治理与系统**：调度与审计、系统设置

会话中心同时处理评论和私信。自动回复有统一开关；关掉之后，账号仍在线收取，人工回复也还在。发送结果不明，或进程中断恢复时，系统只做有界的只读核对，不会自动重发。网页里尚未发出的人工草稿会保留。遇到安全验证时，在原来的无头页面里由人完成。

知识库可以导入 TXT、MD、DOCX、文字 PDF、CSV、XLSX，也可以从已确认的聊天样本里整理回复人格，再做试聊对比。检索在本机 SQLite 里完成，不训练、不微调模型权重。本人真实语料上的质量，还需要你在开发窗口里自己看过。

模型连接支持 DeepSeek、OpenAI、Claude、Gemini、通义千问、豆包、硅基流动、OpenRouter，以及自定义云端地址。全应用共用一个当前模型（SQLite `m_selection`）。密钥放在后端内存里；勾选本机保存时，使用 Windows 当前用户 DPAPI。生成请求不会自动重试。离线合成验证已经覆盖上述供应商，真实 Key 的付费调用还没有实测。

本机另有一个 stdio MCP 入口（`@modelcontextprotocol/server` 2.4.0），提供 16 个受控工具，沿用同一套授权和唯一发送协调。

底层已经抽离共享契约 `src/contracts/`、`PlatformConnector`（已落地抖音连接器，另有仅供测试的合成平台）、单库 schema4、鉴权协议 v2、独立的 Node Browser Worker，以及 Tauri Rust 的 Win32 能力桥。

更细的操作、恢复和工具列表见 [操作与恢复手册](docs/AUTOMATION-OPERATIONS.md)。该手册里仍有按早期三页界面写的入口名称；当前桌面以侧栏这八个工作区为准，发送、人稿和急停的安全规则没有改。

## 环境

在 Windows 10 / Windows 11 x64 上开发。

| 依赖 | 要求 |
|---|---|
| Node.js | `>=24.22.1 <25`，或 `>=26.13.0 <27` |
| pnpm | `11.25.0` |
| 浏览器 | Microsoft Edge |
| SQLite | `better-sqlite3@13.0.3` 预编译 Node-API 包 |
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
pnpm inbora --help       # 源码 CLI（tsx）
node dist/cli.js --help  # 编译后的 CLI；需先执行 pnpm build
```

日常值守以桌面为准。CLI 仍保留内核操作入口，默认数据目录是 `%LOCALAPPDATA%\inbora`，可用 `--runtime <私有目录>` 改到别处。`compare-modes` 已停用。schema3 / schema4 上，草稿和发送以桌面客户端为准；帮助文本里仍列出的 `approve` 与 `retry-comment-once` 属于早期入口。

## 数据放在哪里

浏览器 Profile、Cookie、API Key、SQLite 数据库、私人消息、本机缓存的真实头像，以及原始页面证据，都只放在私有运行目录。这些内容不要提交进仓库。

发送意图和预算记录留在数据库里。需要备份或恢复时，按 [操作与恢复手册](docs/AUTOMATION-OPERATIONS.md) 做在线备份；已经发生过真实外发之后，不要用旧快照盖掉意图、回执或已用额度。

## 界面参考

下面两张图来自 `assets/brand/screenshots/`，由 `ui-preview/` 以合成数据渲染，用来固定 Harbor Frame 的版式。图中的多平台账号和「数据统计」页尚未接到当前桌面。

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
| [架构决策与演进路线](docs/ARCHITECTURE-DECISIONS.md) | 路线为何如此，以及全程保留的安全红线 |
| [核心契约与 schema4](docs/CORE-PROTOCOL-AND-SCHEMA4.md) | 连接器、协议 v2、单库迁移、浏览器 Worker、Win32 桥 |
| [阶段交接与实机待验](docs/STAGE-HANDOFF.md) | 哪些离线已通过，哪些还要本人实机补验 |
| [操作与恢复](docs/AUTOMATION-OPERATIONS.md) | 值守、安全验证、本机 MCP 的 16 个工具、备份 |
| [知识与回复人格](docs/KNOWLEDGE-PERSONA.zh-CN.md) | 导入、样本、人格学习与试聊的数据边界 |
| [多模型路由契约](docs/MODEL-CONTRACT.md) | 当前模型如何选定，九家供应商验证到哪一步 |
| [品牌与视觉规范](assets/brand/BRAND-AND-UI-SPEC.md) | Harbor Frame、主题、字体和页面规格 |
| [界面预览说明](ui-preview/README.md) | 离线九页预览的命令与目录 |
| [第三方来源与许可](UPSTREAM.md) | 依赖版本、上游核对记录与许可证归档 |

## 已清理的旧材料

早期静态效果图和单页 HTML 原型已经从仓库移除。界面以 `desktop/`、`assets/brand/` 和 `ui-preview/` 为准。早期 PoC 的过程记录只留在本机忽略目录，供审计回溯，不作为现行操作说明。
