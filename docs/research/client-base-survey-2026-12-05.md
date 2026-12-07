# 开源客户端基座调研（2026-12-05）

> **本报告为纯调研，未编写客户端业务代码，未改动 `src/`、`test/`、`package.json`、`docs/roadmap.md`、`docs/decisions.md`、`experiments/sillytavern/`。**
> 所有许可证、技术栈、MCP/插件能力、形态与版本结论均来自 2026-12-05 对各仓库固定提交的**实际抓取**（GitHub API + 浅克隆到 `.local/survey/`），不依赖记忆。每条结论后标注依据文件与行号。
> 本报告不含任何真实新手试用结论，也不构成法律意见；许可证风险判断为工程侧梳理，正式分发前需法务确认。

## 1. 核查方法与可复现依据

| 项 | 做法 |
| --- | --- |
| 元数据 | `gh api repos/<owner>/<repo>`（星标、fork、open issues、语言、默认分支、`pushed_at`） |
| 许可证 | 抓取仓库根 `LICENSE` 原文到 `.local/survey/raw/`，逐个打印首尾与附加条款；另用 `gh api repos/.../license` 交叉核对 SPDX 识别结果 |
| 许可证历史 | `gh api repos/.../commits?path=LICENSE` 列出变更记录；对关键变更取 `.patch` 读 diff |
| 技术栈 | 抓取 `package.json` / `Cargo.toml` / `pyproject.toml` / `tauri.conf.json` / `docker-compose.yml`，用 `jq` 提取依赖版本 |
| MCP / 插件 / UI | `git clone --depth 1 --filter=blob:none --no-checkout` 到 `.local/survey/clones/<name>`，按路径 `ls-tree` 枚举，再 `sparse-checkout` 读关键文件原文 |
| 安装包体积 | `gh api repos/.../releases/latest` 的 asset `size` 字段 |
| 核查日期 | 2026-12-05 |

固定提交（报告内所有源码依据均对应这些 commit）：

| 项目 | 仓库 | 核查 commit | commit 日期 |
| --- | --- | --- | --- |
| Cherry Studio | `CherryHQ/cherry-studio` | `ebb54d483db12017ef1f69a940e0938a8fc377bd` | 2026-12-05 |
| Chatbox | `chatboxai/chatbox` | `96548912184802b338ffcf8ed6f5cd59d1225e1d` | 2026-12-03 |
| Jan | `janhq/jan` | `49a84bdeaebdfc0f36c00f252eb638f516a48432` | 2026-11-18 |
| 5ire | `nanbingxyz/5ire` | `d075d9802dfcb83a738629047644e71e239aabae` | 2026-12-04 |
| Witsy | `Kochava-Studios/witsy` | `c81c7de417a6362825bced2e865184d6e3fb73ba` | 2026-04-09 |
| LobeHub（原 LobeChat） | `lobehub/lobehub` | `37c6a79bc82d2cf59890985400d71e4a76a831e4` | 2026-12-05 |
| AnythingLLM | `Mintplex-Labs/anything-llm` | `b01447009150507ae0cfd1304e3492fcaf2a92d8` | 2026-11-24 |
| DeepWiki-Open | `AsyncFuncAI/deepwiki-open` | `327da9735eac38b2a035c5e319872a14ce96e1a7` | 2026-11-26 |
| LibreChat | `LibreChat-AI/LibreChat` | `7b580c48848bfefd26d5777eb8cd1ca87f8ac9d9` | 2026-12-04 |

原始抓取物（`.local/survey/`，已被 `.gitignore` 忽略，未入库）：`raw/*LICENSE*.txt`、`raw/*package.json`、`clones/<name>`。许可证文件 sha256 记录在 `.local/survey/raw/`（可用 `shasum -a 256` 复核）。

**初筛说明**：任务给出的候选里 `nbonamy/witsy` 只有 8 星、无 `LICENSE`、无代码（README 仅 68 字节），不是 Witsy 本体。真正的仓库是 `Kochava-Studios/witsy`（2,046 星，AGPL-3.0）。本报告按后者核查。

---

## 2. 许可证核实结果（本轮最关键的发现）

| 项目 | 根 `LICENSE` 实际内容 | GitHub SPDX 识别 | `package.json` 的 `license` 字段 | 分发风险 |
| --- | --- | --- | --- | --- |
| Cherry Studio | **AGPL-3.0 全文**（661 行，无中文附加条款） | `AGPL-3.0` | 未填（`null`） | **高**。copyleft + 网络服务条款 |
| Chatbox | **GPL-3.0 全文**（673 行，无附加条款） | `GPL-3.0` | 未填（`null`） | **高**。copyleft |
| Witsy | **AGPL-3.0 全文**（660 行，无附加条款） | `AGPL-3.0` | `AGPL-3.0-or-later` | **高**。copyleft + 网络服务条款 |
| 5ire | **自定义「修改版 Apache 2.0」**（1,843 字节，含 5 节附加条款） | `NOASSERTION` | `Modified Apache-2.0` | **高**。非 OSI 开源许可证 |
| LobeHub | **LobeHub Community License**（1,118 字节，Apache 2.0 + 附加条件） | `NOASSERTION` | **`MIT`（与 LICENSE 文件矛盾）** | **高**。衍生作品分发需商业授权 |
| Jan | Apache-2.0 全文 + Menlo Research 署名请求 | `NOASSERTION` | `src-tauri/Cargo.toml` 写 `Apache-2.0` | **低**。需履行署名请求 |
| AnythingLLM | MIT 全文（Copyright Mintplex Labs Inc.） | `MIT` | `MIT` | **低** |
| DeepWiki-Open | MIT 全文（Copyright (c) 2024 Sheing Ng） | `MIT` | `api/pyproject.toml` 写 `MIT License` | **低** |
| LibreChat | MIT 全文（Copyright (c) 2026 LibreChat） | `MIT` | **`ISC`（与 LICENSE 文件矛盾）** | **低**，但需留意子包差异 |

### 2.1 逐项依据与风险说明

**Cherry Studio（AGPL-3.0，当前无附加条款）**
- 依据：`raw/cherry_LICENSE.txt` 首行为 `GNU AFFERO GENERAL PUBLIC LICENSE Version 3, 19 November 2007`；全文 661 行；`grep -cP '[\x{4e00}-\x{9fff}]'` 结果为 **0**，即当前 LICENSE 里**没有**任何中文附加条款。
- **历史变更（重要）**：`gh api repos/CherryHQ/cherry-studio/commits?path=LICENSE` 显示 6 次变更。2025-09-05 的 `6531d403` 是一次**删除**：`@@ -1,48 +1,3 @@` 把开头的「区分用户的双重许可」整段（个人与 10 人以下组织用 AGPLv3、超过 10 人必须买商业许可）移除，只剩 AGPL-3.0 正文。更早的 2025-03-18 `9ae7c510` 曾把附加条款改得更严（「修改与衍生」即需书面商业授权）。2024-10-17 `267c60f2` 之前是「商业许可协议」。
- 读法：**当前 LICENSE 是纯 AGPL-3.0**，但仓库在 2024–2025 年间多次调整许可条款方向。这说明上游对授权边界仍在变动，二开前必须重新核对最新 LICENSE，并注意 AGPL-3.0 第 13 条对「通过网络提供服务」也要开放源码的要求。

**Chatbox（GPL-3.0）**
- 依据：`raw/chatbox_LICENSE.txt` 首行 `GNU GENERAL PUBLIC LICENSE Version 3, 29 June 2007`，673 行，中文行数 0。
- 历史：3 次变更（2023-03-12 `5e8bf1aa`、2024-03-26 `4703526d`、2024-04-02 `32f196ae` revert）。2024 年那次改动被 revert，当前为 GPL-3.0。
- 风险：GPL-3.0 对「分发修改版」要求整体以 GPL-3.0 授权。若把 AI Helper 做成 Chatbox 的衍生桌面应用并分发，会触发 copyleft 义务。

**Witsy（AGPL-3.0）**
- 依据：`raw/witsy_LICENSE.txt` 首行 `GNU AFFERO GENERAL PUBLIC LICENSE Version 3`，660 行，中文行数 0；`package.json` 的 `license` 为 `AGPL-3.0-or-later`，与 LICENSE 一致。
- 历史：2025-08-29 `4f3f926b`「license update」，2024-05-29 `642d4953`「license fix」。

**5ire（自定义许可，非开源）**
- 依据：`raw/5ire_LICENSE.txt` 全文 1,843 字节，自称「a modified version of the Apache License 2.0」，附加条款包括：
  - 3.1：修改版**不得使用 5ire 品牌**，且必须显著标注「This product is based on 5ire Community Edition and is not affiliated with 5ire.」
  - 3.2：满足任一条件即需**付费商业许可**——分发修改版（直接分发或 SaaS）且服务 >10 人的企业客户、或集成进售卖硬件、或政府/教育涉敏感数据采购；以及任何品牌使用
  - 3.3：贡献者授予 5ire **独家双许可**权利并放弃专利主张
  - 5：5ire 保留**单方更新条款**的权利，「Continued use after 30 days constitutes acceptance」
- 历史：2025-02-27 `0fb9a02a`「replace GNU GPLv3 with a modified Apache 2.0 license」——即**从 GPLv3 换成了当前的自定义许可**。
- 读法：这不是 OSI 认可的开源许可证，且上游可单方改条款。作为基座二开并分发的路径在法律上不可行。

**LobeHub（LobeHub Community License）**
- 依据：`raw/lobe_LICENSE.txt` 全文 1,118 字节：「From 1.0, LobeChat is licensed under the LobeHub Community License, based on Apache License 2.0 with the following additional conditions」，其中第 1.b 条明确「a commercial license must be obtained from the producer if you want to develop and distribute a derivative work based on LobeChat」。
- **`package.json` 写 `license: "MIT"`，与根 LICENSE 矛盾**（`raw/lobe_package.json`）。以 LICENSE 文件为准。
- README 自身也承认矛盾：第 434 行写「This project is LobeHub Community License licensed」，但第 484 行的徽章链接仍指向 `license-apache 2.0`（`raw/lobe_README.md`）。
- 历史：2025-09-21 `f25fda6d`「renamed license to LobeHub Community License」；2024-06-17 `97bb3773`「release LobeChat 1.0」与 `6c1f6db2`「Update LICENSE to Apache 2.0 from LobeChat v1」。即**从 Apache 2.0 收窄为带商业限制的自定义许可**。
- 读法：路径 B（fork 后二开并分发）直接命中第 1.b 条，需向 LobeHub 买商业授权。

**Jan（Apache-2.0 + 署名请求）**
- 依据：`raw/jan_LICENSE.txt` 728 字节，Apache-2.0 全文 + 结尾「Attribution is requested in user-facing documentation and materials, where appropriate.」；`src-tauri/Cargo.toml` 写 `license = "Apache-2.0"`；`packages/extension-api/package.json` 写 `license: "Apache-2.0"`；示例扩展 `extensions-samples/hello-provider/LICENSE` 同为 Apache-2.0 + 署名（Copyright 2026 Menlo Research）。
- **历史（重要）**：2023-10-25 `ec612fc5`「Change license to AGPL」，2025-05-20 `e8ca7f3c`「Jan's code is now under the Apache license (#5042)」。即**曾是 AGPL，2025 年 5 月改为 Apache-2.0**。
- 读法：当前是本轮**许可最宽松的桌面基座**之一，但上游有过 AGPL 历史与改许可记录，二开前需在目标 commit 上复核。

**AnythingLLM（MIT）**
- 依据：`raw/anythingllm_LICENSE.txt` 20 行 MIT 全文，Copyright (c) Mintplex Labs Inc.；`package.json` 与 `server/package.json` 均为 `MIT`。
- 另有 `TERMS_SELF_HOSTED.md`（3,871 字节，最后更新 2026-03）：声明自托管版数据本地、无外部访问、可选遥测（可关闭）、核心为 MIT、不提供 SLA。**该文件是隐私与支持说明，不是许可证附加条款**，未改变 MIT 授权。
- 注意点：同组织的其他仓库许可不一致——`anythingllm-mobile` 为 GPL-3.0、`anythingllm-gapps` 与 `open-computer` 为 AGPL-3.0、`anythingllm-embed` 为 MIT。引用代码时须按具体仓库判断。

**DeepWiki-Open（MIT）**
- 依据：`raw/deepwiki_LICENSE.txt` 21 行 MIT 全文，Copyright (c) 2024 Sheing Ng；`api/pyproject.toml` 写 `license = {text = "MIT License"}`；README 第 52 行「This project is licensed under the MIT License」。
- 根目录**没有** `pyproject.toml`（只有 `api/pyproject.toml`），首次抓取根路径返回 404。

**LibreChat（MIT，但子包不一致）**
- 依据：`raw/librechat_LICENSE.txt` 21 行 MIT 全文，Copyright (c) 2026 LibreChat；README 未提许可证。
- **根 `package.json` 写 `license: "ISC"`，与 LICENSE 矛盾**。子包也不统一：`api`、`client`、`packages/data-provider`、`packages/api` 为 `ISC`；`packages/data-schemas` 为 `MIT`（且有独立 `LICENSE` 文件，Copyright (c) 2025 LibreChat）；`packages/client` 无 `license` 字段；`vendor/code/LICENSE` 为 Apache-2.0。
- LICENSE 历史 4 次，全部只是年份更新（2023→2024→2025→2026），**未改授权性质**。
- 读法：整体是宽松许可，但「根 LICENSE 是 MIT 而清单写 ISC」说明仓库许可元数据不严谨。二开时按子包逐一确认。

---

## 3. 技术栈与形态

| 项目 | 形态 | 核心栈（依据） | 安装包体积 / 部署门槛 |
| --- | --- | --- | --- |
| Cherry Studio | Electron 桌面 | Electron 45.2.2 + React 19.3.1 + Vite 8.2.2 + TypeScript 5.9.3 + Tailwind 4 + better-sqlite3 13.0.3；Node `>=24.21.0 <25`；pnpm 12.6.0（`raw/cherry_package.json`） | mac arm64 dmg **312 MB**、win x64 setup **327 MB**、linux AppImage 330 MB（v2.2.6，2026-11-30） |
| Chatbox | Electron 桌面 | Electron ^35.7.5 + React 18.2.0 + Vite ^7.3.6 + MUI 5 + zustand 5 + electron-store 8；Node `>=22.13.0 <23.0.0`；pnpm 10.33.0（`raw/chatbox_package.json`） | **GitHub release 无二进制资产**（v1.24.4 等 3 个版本 `assets=0`），需从 `chatboxai.app` 下载 |
| Jan | Tauri 桌面 + CLI | Tauri 2（`src-tauri/tauri.conf.json` 的 `$schema: .../config/2`）+ Rust（`src-tauri/Cargo.toml` version 0.8.8、`rust-version = "1.88"`）+ React 前端（`web-app/`）+ `@tauri-apps/cli ^2.7.0`（`raw/jan_package.json`） | mac universal dmg **110 MB**、win x64 setup **545 MB**、linux deb **1013 MB**、AppImage 679 MB（v0.8.8，2026-10-28） |
| 5ire | Electron 桌面 | Electron 31.7.1 + React 18.3.1 + Fluent UI 9 + better-sqlite3 12.4.1 + rsbuild；Node `>=16.x`（`raw/5ire_package.json`） | mac arm64 dmg **142 MB**、win setup **131 MB**、linux AppImage 213 MB（v0.15.4，2026-03-18） |
| Witsy | Electron 桌面 | Electron 38.2.0 + **Vue 3.5.25** + Vite 5.4.20 + electron-forge 7.4 + TypeScript 5.9.2（`raw/witsy_package.json`） | mac arm64 dmg **293 MB**、win setup **303 MB**、linux deb 328 MB（v3.5.2，2026-03-04） |
| LobeHub | Next.js Web + Electron 桌面 | Next.js ~16.3.8 + React + tRPC 11 + Drizzle ORM + **PostgreSQL（`pg`）+ Redis（`ioredis`）**；桌面为 Electron 44.5.1 + electron-builder（`raw/lobe_package.json`、`raw/lobe_desktop_pkg.json`） | 自托管需 **Postgres + Redis + RustFS(MinIO) + SearXNG + Elasticsearch** 六个服务（`docker-compose/deploy/docker-compose.yml`） |
| AnythingLLM | Web（Docker）+ 桌面 | Node/Express + Prisma + Vite/React 前端 + LanceDB/Chromadb；`server/package.json` 含 `@prisma/client`、`express`、`@modelcontextprotocol/sdk`、`@lancedb/lancedb`、`chromadb` | Docker 部署或 `BARE_METAL.md`；**桌面版源码不在本仓库**（见 §5.2） |
| DeepWiki-Open | Web（Docker/K8s） | Python 3.11 + **FastAPI + uvicorn** + adalflow + **faiss-cpu** + tiktoken + gitpython；前端 Next.js 15.5.28 + React 19 + Tailwind 4（`raw/deepwiki_api_pyproject.toml`、`raw/deepwiki_package.json`） | **仅 Docker / Helm**（README 只有 Helm 安装示例，端口 3000 + 8001）；无桌面形态 |
| LibreChat | Web（Docker） | Node/Express（`api/`）+ React SPA（`client/`）+ **MongoDB 8.0.20 + Meilisearch 1.35.1 + pgvector + RAG API**（`raw/lc_docker-compose.yml`） | 需 5 个容器；无桌面形态 |

---

## 4. MCP / 插件 / 工具轨迹能力

MCP 相关路径数量（`git ls-tree -r --name-only HEAD | grep -ic mcp`，反映投入规模，不等于能力）：

| 项目 | 仓库文件数 | MCP 路径数 | MCP 角色与传输（依据） |
| --- | ---: | ---: | --- |
| Cherry Studio | 15,051 | 361 | **客户端**；stdio + SSE + streamableHttp（`src/main/ai/mcp/connections/ExternalMcpConnection.ts:8,10,14,185-197,230`） |
| Chatbox | 2,704 | 48 | **客户端**；stdio（经 IPC 桥）+ http（streamable/SSE 协商）（`packages/chatbox-core/src/mcp/types.ts:13-24`、`controller.ts:248,281,308,359`） |
| Jan | 3,136 | 94 | **客户端 + 服务端**；`models.rs:23-24` 识别 `http`/`sse` 与 command/args；`src-tauri/src/core/mcp/server/{stdio,http}.rs` 把 Jan 自身工具暴露为 MCP server（`server/mod.rs` 注释「Jan as an MCP *server*」） |
| 5ire | 513 | 23 | **客户端**；stdio + streamableHttp（`src/main/services/mcp-connections-manager.ts:2-3,73-96`） |
| Witsy | 961 | 22 | **客户端**；stdio + sse + http（`src/main/mcp.ts:3-5,608-612,698,790,889`） |
| LobeHub | 28,098 | 498 | **客户端**（服务端运行时）；`packages/device-mcp`、`src/libs/mcp`、`apps/server/src/routers/tools/mcp.ts` |
| AnythingLLM | 1,626 | 14 | **客户端**（服务端进程内）；stdio + http + sse（`server/utils/MCP/hypervisor/index.js:6-12,480-519`） |
| LibreChat | 9,441 | 437 | **客户端**（服务端）；stdio + SSE + streamableHttp + **WebSocket**（`packages/api/src/mcp/connection.ts:7-11,1748,1844,1972`） |
| DeepWiki-Open | 209 | **0** | **无 MCP**。检索靠自建 RAG（`api/rag/rag.py`、`api/rag/pipeline.py` + faiss 向量索引） |

### 4.1 工具调用轨迹 UI（新手「以为卡死」问题的直接相关项）

| 项目 | 工具轨迹 UI 组件 | 能否显示实时进度 |
| --- | --- | --- |
| Cherry Studio | `src/renderer/components/chat/messages/blocks/ToolBlockGroup.tsx`、`tools/MessageTool.tsx`、`tools/MessageTools.tsx` | **能**。`ClientMcpConnection.ts:388-391,428-432` 把 MCP `onprogress` 透传为 `onProgress(progress, total)`；`McpConnection.ts:51,57` 定义 `resetTimeoutOnProgress` 与 `onProgress`；`ToolBlockGroup.tsx:56-71` 有 pending/waiting/done/error/cancelled 状态机 |
| Chatbox | `src/renderer/components/message-parts/ToolCallPartUI.tsx`、`ReasoningInlineSummary.tsx` | 有工具调用与推理摘要渲染；未核实 MCP progress 透传 |
| Jan | `web-app/src/containers/message/ToolCallCard.tsx`、`ChainOfThoughtGroup.tsx`、`components/ai-elements/{chain-of-thought,reasoning-timeline,reasoning}.tsx` | **扩展工具不能**。`packages/extension-api/api-report.d.ts:163-178` 的 `ToolHandler` 签名是 `(input, token) => Promise<ToolResult>`，`ToolResult` 只有 `content` 与 `isError`，**没有 progress 通道**；grep `progress|onProgress|stream` 在该文件 0 命中 |
| 5ire | `src/renderer/components/ToolSpinner.tsx`、`ToolStatusIndicator.tsx`、`ToolSetup.tsx` | 有 spinner 与状态指示；未核实 MCP progress 透传 |
| Witsy | `src/renderer/components/MessageItemToolBlock.vue`、`MessageItemSearchToolBlock.vue`、`agent/StepDetail.vue` | 有工具块与步骤详情；`src/renderer/services/plugins/mcp.ts:35-45` 提供 running/completed 描述文案 |
| AnythingLLM | `frontend/src/components/WorkspaceChat/.../ChainOfThought/`、`ThoughtContainer/`、`pages/GeneralSettings/ScheduledJobs/components/ToolCallCard.jsx` | 有思维链与工具卡；**MCP 配置为管理员专属**（见 §5.2） |
| LibreChat | `packages/chat/src/components/parts/{ToolCall,ToolCallGroup,ToolCallInfo,ToolCallLimitNotice}.tsx` | 有完整工具调用 UI；`ToolCall.tsx:192-206` 注释说明「步骤自身终态优先」；`connection.ts:2615` 的 progress 命中只是 SSE 恢复日志，**不是**工具进度 |
| LobeHub | `src/features/Conversation`、`packages/builtin-tool-mcp-events` | 有 MCP 事件内置工具与对话内展示 |
| DeepWiki-Open | 无（无 MCP、无工具调用） | 不适用 |

### 4.2 插件 / 扩展机制

- **Jan 的扩展 API 是本轮最完整的**：`packages/extension-api`（`@janhq/extension-api` 1.0.0，Apache-2.0）定义 `ToolsApi.registerTool`、`ProvidersApi.registerProvider`、`HttpApi`（受权限约束）、`SettingsApi`、`CommandsApi`、`ui.setStatusItem`、`ui.notify`、`CancellationToken`。示例 `extensions-samples/hello-provider`（Apache-2.0）的 manifest 声明 `permissions: ["ui:notify","tools","providers","network:127.0.0.1"]` 与 `contributes.settings/tools/providers`，README 说明「Jan runs each third-party extension in its own Web Worker」，越权请求会 `E_PERMISSION` 失败。**这与 AI Helper「工具输入和写入权限由程序校验，不能只依赖模型提示词」的约定天然契合。**
- Cherry Studio 无对外第三方扩展 API，但 MCP 生态最厚（361 条路径、`McpCatalogService`、`McpPackageService`、内置 filesystem / browser / plantuml / dify 等 server）。
- Chatbox、5ire、Witsy 以 MCP 为扩展手段，无独立插件 SDK。
- LibreChat 有「Agent Marketplace」与 MCP Apps（`api/server/controllers/mcpApps.js`）。

### 4.3 Markdown / 代码渲染与中文

| 项目 | Markdown / 代码高亮 | 中文界面（locale 文件行数） |
| --- | --- | --- |
| Cherry Studio | `markdown-it` 14、`@lezer/markdown`、`@pierre/highlights`、`@uiw/react-codemirror`、自建 `packages/ui/src/components/composites/markdown/` | `src/renderer/i18n/locales/zh-cn.json` **7,247 行** + `zh-tw.json`；主进程 `src/main/i18n/locales/zh-cn.json` 376 行 |
| Chatbox | `react-markdown` 9、`shiki` 4、`highlight.js` 11、`react-syntax-highlighter` | `packages/chatbox-i18n/src/locales/zh-Hans/translation.json` **2,097 行** |
| Jan | `components/ai-elements/*`、`@tiptap` 系列 | `web-app/src/locales/zh-CN/` 多文件（`common.json` 751 行，另有 chat/assistants/extensions/hub/logs/mcp-servers/model-errors） |
| 5ire | `markdown-it` 13 + emoji/mathjax/mermaid/texmath 插件、`highlight.js` 11 | `public/locales/zh/translation.json` **377 行** + `zh-tw`（**覆盖明显最薄**） |
| Witsy | `markdown-it` 14、`@tiptap/markdown`、`highlight.js` 11 | `locales/zh.json` **3,369 行** |
| LobeHub | `marked` 17、`@lobehub/editor` 7.3.2 | `locales/zh-CN/` **60 个 json 文件**（另有 `zh-TW`）；桌面 `apps/desktop/resources/locales/zh-CN/` |
| AnythingLLM | 前端自建 | `frontend/src/locales/zh/common.js` **2,005 行** + `zh_TW` |
| LibreChat | 前端自建 | `client/src/locales/zh-Hans/translation.json` **1,449 行**（`packages/client` 同步一份） |
| DeepWiki-Open | `react-markdown` 10、`react-syntax-highlighter` 16 | `src/messages/zh.json` **135 行** + `zh-tw`（另有 8 国 README） |

### 4.4 BYOK 与密钥本地存储

| 项目 | 自带密钥（BYOK） | 密钥落盘方式（依据） |
| --- | --- | --- |
| Cherry Studio | 支持多供应商 | **供应商 API Key 明文存 SQLite**：`migrations/sqlite-drizzle/0000_orange_jasper_sitwell.sql:802-817` 的 `user_provider` 表有 `api_keys text DEFAULT '[]'` 列，`src/main/data/services/ProviderService.ts:503,757,794,876,915` 直接 `.set({ apiKeys })`；`src/main/data` 下 grep `encrypt|decrypt|safeStorage|cipher` **0 命中**。仅**本地 Agent 凭据**用了 Electron `safeStorage`（`src/main/services/localAgentCredentials.ts:3,11,63-68`，且对 Linux `basic_text` 后端做了降级判断） |
| Chatbox | 支持多供应商 | **明文 JSON**：`src/main/store-node.ts:40-42` 的 `new Store<StoreType>({ clearInvalidConfig: true })` 未配 `encryptionKey`；`settings-schema.ts:76,111` 的 `apiKey: z.string()`。注意 `src/renderer/stores/safeStorage.ts` 名字有误导性——它只是 `localStorage` 的 zustand 持久化适配器，**不做加密**；`src/` 下 grep `safeStorage` 无 Electron 用法 |
| 5ire | **支持自定义 apiBase + apiKey**（`src/providers/OpenAI.ts:381-386` 的 `name` / `apiBase` / `apiBaseCustomizable: true` / `apiKeyCustomizable: true`），27 个 provider | 自建 AES-256-CBC（`src/main/services/encryptor.ts:1,6,32-37`，`createCipheriv` + 随机 IV）。**密钥派生自应用内固定 key，非 OS 钥匙串** |
| Witsy | 支持多供应商 | `electron-store` 8.2.0；未核实是否加密 |
| Jan | 支持自定义 endpoint（`docs/.../custom-endpoint.mdx`、`openai.mdx`），示例扩展注册 OpenAI 兼容 provider | `src-tauri/src/core/server/provider_secrets.rs`、`core/agent/secrets.rs`、`docs/.../hide-secrets.mdx`；具体加密后端未核实 |
| AnythingLLM | 支持多供应商 | `server/utils/EncryptionManager/index.js`、`collector/utils/EncryptionWorker/index.js` |
| LibreChat | 支持多供应商 | `api/config/credentials.js`、`packages/api/src/actions/credentials.ts`、`packages/api/src/admin/secrets.ts` |
| LobeHub | 支持多供应商 | `apps/cli/src/auth/credentials.ts`、`apps/cli/src/utils/secretMasker.ts` |
| DeepWiki-Open | 支持（OpenAI / Google / Anthropic / Bedrock / DashScope / OpenRouter / Ollama / LiteLLM，见 `api/clients/`） | 密钥经环境变量 / K8s Secret 注入（`charts/deepwiki-open`），非用户界面录入 |

---

## 5. 活跃度与关键短板

### 5.1 活跃度（`gh api repos/...`，2026-12-05）

| 项目 | 星标 | fork | open issues | 近 90 天提交（末页数） | 最近提交 |
| --- | ---: | ---: | ---: | ---: | --- |
| LobeHub | 86,445 | 16,401 | 1,391 | ~3,696 | 2026-12-05 |
| Cherry Studio | 54,142 | 5,325 | 3,383 | ~2,418 | 2026-12-05 |
| LibreChat | 47,852 | 9,872 | 1,021 | ~2,316 | 2026-12-05 |
| Jan | 46,436 | 3,325 | 588 | ~948 | 2026-11-18 |
| Chatbox | 42,624 | 4,394 | 1,401 | ~427 | 2026-12-03 |
| AnythingLLM | 68,922 | 7,817 | 422 | ~417 | 2026-11-24 |
| DeepWiki-Open | 18,547 | 2,039 | 296 | ~17 | 2026-11-26 |
| 5ire | 5,379 | 461 | 105 | ~21 | 2026-12-04 |
| Witsy | 2,046 | 171 | 68 | **0** | **2026-04-09** |

### 5.2 逐项关键短板（全部为核实结果，非印象）

1. **Witsy 已停滞**：最近提交 2026-04-09，近 90 天 0 提交；最新 release v3.5.2（2026-03-04）而 `package.json` 已是 3.6.0。仓库 2026-04-08 有「chore: relocation」提交。叠加 AGPL-3.0，**不适合作为基座**。
2. **AnythingLLM 桌面版源码不在公开仓库**：README 第 39 行引导去 `anythingllm.com/download` 下载桌面版，但仓库内 `grep -c desktop` 为 **0**，README 的「Technical Overview」只列 `frontend`/`server`/`collector`/`docker`/`embed`/`browser-extension` 六部分，没有 desktop。组织下也找不到桌面源码仓库（只有 `anythingllm-mobile` GPL-3.0、`anythingllm-embed` MIT、`anythingllm-extension` MIT）。**若要 fork 桌面版，无公开源码可改。**
3. **AnythingLLM 的 MCP 是管理员专属**：`server/endpoints/mcpServers.js:14,37,57,80,101` 五处路由全部 `flexUserRoleValid([ROLES.admin])`；UI 在 `frontend/src/pages/Admin/Agents/MCPServers/`。对「纯新手自助」场景是额外门槛。
4. **Chatbox 不在 GitHub 发布二进制**：最近 3 个 release 的 `assets=0`（`has_downloads: false`），安装包只走 `chatboxai.app`。这影响「新手安装简单」的可控性，也说明分发渠道在上游手里。
5. **Chatbox 密钥明文存储**（见 §4.4），且 `safeStorage.ts` 命名易误导。
6. **5ire 中文覆盖最薄**（377 行 vs Cherry 7,247 行），且许可为可单方修改的自定义条款。
7. **LobeHub / LibreChat 部署门槛高**：分别需要 6 个和 5 个容器服务。对「纯新手本地零门槛」是反向指标。
8. **DeepWiki-Open 方向不匹配**：无 MCP、无工具调用、仅 Docker/Helm；它的 RAG（faiss 向量检索）与 AI Helper 已验证的「按提交浅克隆 + 精确行号引用」路线不同——后者在试点中达到 99.5% 引用准确率（`docs/research/qa-pilot-2026-12-05.md` §5.1），换成向量检索会丢掉固定提交行号引用这一核心能力。
9. **Jan 扩展工具无进度通道**（§4.1），若走 Jan 扩展路线，12～20 轮 / 120～200 秒的检索过程无法实时展示——这正是 `src/web/app.js:261-265` 目前用「已用 N 秒」计时器在缓解的问题。

---

## 6. 三条路径对比

### 路径 A：MCP Server / 插件寄生

| 维度 | 评估 |
| --- | --- |
| 可行性 | **高**。8/9 个项目原生支持 MCP 客户端，stdio 传输全部支持（Cherry / Chatbox / Jan / 5ire / Witsy / AnythingLLM / LibreChat / LobeHub），`src/` 是 Node ESM，可直接作为 stdio MCP server 接入 |
| 许可证 | **最干净**。AI Helper 只通过 MCP 协议通信，不复制、不链接、不分发宿主代码，不触发 AGPL/GPL/自定义许可的衍生作品条款。宿主许可风险由用户自担 |
| 进度展示 | **部分可解**。Cherry Studio 已验证把 MCP `onprogress` 透传到 UI（`ClientMcpConnection.ts:388-391`），并有 pending/waiting/done/error/cancelled 状态机；但需实测 12～20 轮长流程下的表现 |
| 新手门槛 | **低**。用户装现成客户端 + 填一个 MCP server 配置；无需我们分发安装包 |
| 关键短板 | ① 引用展示受宿主 UI 约束——宿主不会理解 `blob/<sha>/<path>#L<起>-L<止>` 的固定提交语义，需实测 Markdown 链接能否点击跳转；② 三段式结构化回答只能作为普通 Markdown 输出；③ 脱敏日志/报错采集需另想办法；④ 工具轨迹样式由宿主决定；⑤ 每次换宿主都要重新验证 |

### 路径 B：Fork 开源客户端做定制基座

| 候选 | 许可 | 判断 |
| --- | --- | --- |
| **Jan** | Apache-2.0 + 署名请求 | **唯一同时满足「宽松许可 + 桌面形态 + 可扩展 API」**。Tauri 2 + Rust，安装包 mac 110 MB。有 `packages/extension-api`（Apache-2.0）提供 tools/providers/http/settings/permissions + CancellationToken，权限模型与本项目「程序校验而非提示词」约定一致。**但**：扩展工具无 progress 通道（§4.1），且有 AGPL 历史（2023-10 → 2025-05 改 Apache） |
| Cherry Studio | AGPL-3.0 | 能力最强（361 条 MCP 路径、progress 透传、7,247 行中文），但 **AGPL-3.0 + 2024–2025 多次改许可**，二开分发要开源衍生作品 |
| Chatbox | GPL-3.0 | GPL-3.0 copyleft；密钥明文；不在 GitHub 发二进制 |
| 5ire | 自定义许可 | 非开源；品牌禁用 + 商业授权 + 单方改条款。**不可行** |
| LobeHub | LobeHub Community License | 衍生分发需商业授权；6 服务部署 |
| Witsy | AGPL-3.0 | 已停滞。**排除** |
| AnythingLLM | MIT | 许可最宽松，但**桌面版无公开源码**、MCP 管理员专属 |
| LibreChat | MIT | 许可宽松，但 5 容器部署、无桌面形态 |
| DeepWiki-Open | MIT | 许可宽松，但无 MCP、仅 Docker、方向不匹配 |

**路径 B 结论**：只有 **Jan** 在许可上可接受，且它提供的是「扩展 API」而非「fork 改源码」——这实际上把路径 B 收敛成「在 Jan 上写一个 Apache-2.0 扩展」，比 fork 轻得多，许可上也只涉及 Jan 的 API 而非其全部代码。

### 路径 C：轻量自研壳（现有 `src/server.mjs` + `src/web/` + Tauri/Electron/本地启动器）

| 维度 | 评估 |
| --- | --- |
| 许可 | **零风险**。全部代码自有，不涉及任何上游许可 |
| 可控性 | **最高**。固定提交引用、三段式回答、未核实引用单独列出、脱敏采集、检索预算分层——这些都已在 `src/` 实现并经两轮实测（`qa-pilot` / `qa-pilot-followup`），换成任何宿主都要重新适配 |
| 现有资产 | `src/server.mjs` 已实现只监听回环、Host/Origin 校验（防 DNS 重绑定）、参数白名单校验、错误码到 HTTP 状态映射；`src/web/app.js` 已有三段式渲染、引用/未核实引用分区、工具调用轨迹列表 |
| 关键短板 | ① 无实时流式进度（目前只有 `setInterval` 秒表，`app.js:261-265`）；② 需自己实现 Markdown/代码渲染、BYOK 密钥录入与安全存储、中文界面（`src/web/` 目前是硬编码中文）；③ 无安装包，违反「安装简单」；④ 全部 UI 工作量落在本项目 |

---

## 7. 建议

### 7.1 现阶段是否适合重投入做重型客户端

**不适合。** 依据 `docs/roadmap.md` 与三份实验报告的当前状态：

- 尚未做真实新手试用。`qa-pilot` §5.4 与 `qa-pilot-followup` §6 都明确「未做真实新手试用，未记录任何用户反馈」；`qa-pilot` §5.3 明确「产品入口选型暂不建议在本次数据上做决定」。
- 检索预算仍是硬约束。`qa-pilot-followup` §5.1 记录：轮数上限从 12 提到 20 后，瓶颈转移到 30 次工具调用上限，6 次 `docs-and-source` 运行里 4 次触发 `BUDGET_EXCEEDED`；ST-Q1 的「测试消息」按钮在 20 轮下**仍被遗漏**。
- 仍有未修缺陷。`qa-pilot-followup` §5.4 记录 glob 不支持 brace expansion（空范围无提示）、§5.5 残留 1 例假阴性。
- 跨仓库验证只做了两个仓库，且都是文档偏薄的项目（`qa-pilot` §5.2）。

在这些前提下投入做重型客户端（Electron/Tauri 壳、完整中文 UI、密钥存储、安装包分发）会把资源从「验证源码能帮新手到什么程度」移开，而后者才是 `docs/roadmap.md` 当前的阶段目标。

### 7.2 若要先做出给真实新手试用的最小客户端

**推荐组合：先增强 `src/web/`（路径 C 的最小形态），同时把 `src/` 包装成 MCP server 作为并行低成本的路径 A 探针。**

分步建议（每步都可独立停止，不预设后续）：

**第 1 步（最小可用，优先）**——在 `src/web/` 上补三件直接对应已暴露需求的事：
1. **流式/分阶段进度**。`src/server.mjs` 的 `/api/ask` 目前是一次性返回（`server.mjs:189-201`）。把 `askQuestion` 的工具循环改成 SSE 或分阶段轮询，让前端能实时显示「正在读哪个文件 / 搜到什么」。这直接解决「120～200 秒无反馈新手以为卡死」，也是 `qa-pilot` §4 记录的 12～20 轮长流程的刚性需求。
2. **BYOK 密钥录入 + 本地安全存储**。目前密钥只从 `.env` 读（`server.mjs:260`、`README.md:38`），真实新手不可能改 `.env`。需要一个界面录入 + 不落明文的存储方式。
3. **中文界面文案外置**。`src/web/` 的中文目前硬编码在 `app.js`（如 `MODE_LABELS`、`setStatus`）。量小，但为后续多语言留口。

**第 2 步（低成本探针，可与第 1 步并行）**——把 `src/tools.mjs` 的四个只读工具（`find_docs` / `list_files` / `search_text` / `read_file`）包一层 MCP server，在 **Cherry Studio**（AGPL-3.0，仅作为用户自选的宿主，不 fork 不分发）和 **Jan**（Apache-2.0）上各实测一次。重点观察三件事：
- 12～20 轮长流程下，宿主的工具轨迹 UI 是否足以让新手知道「没卡死」（Cherry 已有 progress 透传，优先测它）；
- `blob/<sha>/<path>#L<起>-L<止>` 固定提交链接在宿主里能否点击跳转；
- 三段式结构化回答与「未核实引用单独列出」在宿主 Markdown 渲染下是否仍然清楚。

这一步的产出是「路径 A 到底够不够用」的实测答案，成本远低于做壳，且**不引入任何上游许可风险**（只通过协议通信）。

**第 3 步（仅在第 2 步证明宿主 UI 不够时）**——在 **Jan** 上写一个 Apache-2.0 扩展（基于 `packages/extension-api` 与 `extensions-samples/hello-provider` 模板），而不是 fork Jan 源码。已知的硬约束：扩展工具无 progress 通道（§4.1），需要用 `ctx.ui.setStatusItem` 或工具返回中间结果来变通；且 Jan 的 `CancellationToken` 可支持取消。

**第 4 步（仅在第 1～3 步都证明需要独立安装包时）**——用 Tauri 2 套 `src/server.mjs` + `src/web/`。选 Tauri 而非 Electron 的依据：Jan 的 mac universal dmg 只有 110 MB，而 Electron 系（Cherry 312 MB、Chatbox 未公开、5ire 142 MB、Witsy 293 MB）明显更大；且 Tauri 不引入 AGPL/GPL 宿主代码。

### 7.3 明确不建议的方向

- **不要 fork Cherry Studio / Chatbox / Witsy**（AGPL-3.0 / GPL-3.0 / AGPL-3.0），copyleft 义务与本项目「不覆盖无关改动、保持最小实现」的协作方式冲突，且 Cherry 与 Jan 都有改许可的历史。
- **不要基于 5ire**（自定义许可，非开源，上游可单方改条款）。
- **不要基于 LobeHub 做衍生分发**（第 1.b 条要求商业授权）。
- **不要把 AnythingLLM 桌面版当基座**（无公开源码）。
- **不要把 DeepWiki-Open 的 RAG 路线替换现有检索**（会丢掉固定提交行号引用这一已验证的核心能力）。
- **不要现在做安装包分发**（阶段目标未达成，见 §7.1）。

---

## 8. 本次未做的事与限制

- 未做真实新手试用，未记录任何用户反馈。
- 未编写客户端业务代码；未改动 `src/`、`test/`、`package.json`、`docs/roadmap.md`、`docs/decisions.md`、`experiments/sillytavern/`。
- 未实际启动或安装任何被调研的客户端；**未实测**任何宿主对 12～20 轮长流程、progress 透传、固定提交链接跳转、三段式回答的实际表现。§4.1 与 §7.2 中标注「未核实」的项（Chatbox / 5ire / Witsy / LibreChat 的 MCP progress 透传，Witsy / Jan 的密钥加密后端）需实测确认。
- 未在目标 commit 上做许可证法律审查；§2 的风险判断为工程侧梳理，正式分发前需法务确认。
- 未评估各客户端的模型供应商覆盖清单完整性（只核实了 5ire 的 27 个 provider 与 DeepWiki 的 `api/clients/`）。
- Witsy 的 AGPL-3.0 与停滞状态已核实，但未排查其 2026-04「relocation」提交是否迁往别处。
- `.local/survey/` 下的克隆与抓取物约 5 MB，未入库；需要复核时按 §1 的命令重新抓取。

## 9. 复现命令

```sh
# 元数据
gh api repos/<owner>/<repo>
# 许可证原文
curl -sS https://raw.githubusercontent.com/<owner>/<repo>/<branch>/LICENSE
# 许可证历史
gh api "repos/<owner>/<repo>/commits?path=LICENSE&per_page=6"
# 固定提交浅克隆（blobless，按需 sparse-checkout）
git clone --depth 1 --filter=blob:none --no-checkout https://github.com/<owner>/<repo>.git .local/survey/clones/<name>
git -C .local/survey/clones/<name> ls-tree -r --name-only HEAD | grep -ic mcp
# 安装包体积
gh api repos/<owner>/<repo>/releases/latest --jq '.assets[] | "\(.name) \(.size)"'
```

报告中的每个数字与结论都对应上述命令在 2026-12-05 的实际输出；未使用任何未脱敏的日志、密钥或聊天内容。
