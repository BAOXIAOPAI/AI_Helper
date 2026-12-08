# AI Helper

面向开源软件新手的助手。用户贴出 GitHub 项目链接，用自己的话提问。助手按对应版本查阅源码和文档，把「在哪里设置」「这个选项有什么用」「遇到这个提示怎么办」回答成用户能照着做的步骤，并附上依据。

例如，用户问「酒馆能列出模型，为什么发消息还会失败？」在 SillyTavern 1.19.0 的自定义聊天补全设置里，获取列表和生成回复走两个请求。助手可以解释这一区别，引导用户用连接设置里的测试消息验证生成，并提醒这会调用模型。仅凭这个现象还无法判断该用户的具体报错原因。[列表请求](https://github.com/SillyTavern/SillyTavern/blob/7e8663cd9c184a550b37238218bdd32c6efc68e9/src/endpoints/backends/chat-completions.js#L2072) · [测试消息](https://github.com/SillyTavern/SillyTavern/blob/7e8663cd9c184a550b37238218bdd32c6efc68e9/public/scripts/openai.js#L6172)

## 现在做到哪里

通用助手处于验证阶段，尚无可安装版本。下一步是用真实新手问题检验源码能回答到什么程度，并在第二个开源项目上复用同一套方法。H05 实验单独考察哪些适配知识能从实现中生成、哪些需要用户案例补足。[产品范围](docs/product.md) · [路线图与实验方法](docs/roadmap.md) · [定位决策](docs/decisions.md)

## 工作区入口

| 位置 | 内容 |
| --- | --- |
| [智绘姬源码调研](docs/research/st-chatu8.md) | 手写适配器的构成、可对照的内容和许可边界 |
| [双仓库源码问答对照实验（2026-12-05）](docs/research/qa-pilot-2026-12-05.md) | SillyTavern 1.19.0 与 Uptime Kuma 2.5.9 的 `docs-only` / `docs-and-source` 实测、逐条引用核对与原型局限 |
| [试点缺陷修复后的对比复测（2026-12-05）](docs/research/qa-pilot-followup-2026-12-05.md) | 修掉字面量/正则假阴性、检索预算分层与 docs-only 过滤假象后，对 6 道代表题重跑的 before/after 对照 |
| [H05 源码知识生成对照实验（2026-12-05）](docs/research/h05-st-chatu8-2026-12-05.md) | 在 st-chatu8 v3.2.4 上隔离作者手写答案后，只凭实现源码生成字段说明与排障要点，逐条核对的四分法统计 |
| [H05 第二轮：界面动作与设置读写入口（2026-12-07）](docs/research/h05-round2-st-chatu8-2026-12-07.md) | 补齐四类产物的后两类，新增 HTML 隔离，汇总四类产物的源码生成适合度与作者手写答案的偏差 |
| [开源客户端基座调研（2026-12-05）](docs/research/client-base-survey-2026-12-05.md) | 9 个开源 AI 客户端的许可证原文、技术栈、MCP/插件能力与形态逐项核实，及路径 A/B/C 对比与分步建议 |
| [三个开源 AI 工具的源码问答迭代（2026-12-06）](docs/research/multi-ai-tools-iter-2026-12-06.md) | 在 claude-code-router v3.1.6、cc-switch v4.0.48、magpie v0.1.5834 上用真实 Issue 题做基线实测与逐条核对，修掉转义标点假阴性、非 ASCII 路径漏抽、basename 引用消歧、超限文件口径不一致与失败不归档后的 before/after 对照 |
| [SillyTavern 历史实验](experiments/sillytavern/README.md) | 只读插件、实验脚本、隔离约束、2026-11-02 的真实宿主记录及原 M0～M4 计划 |
| [协作规范](CONTRIBUTING.md) · [Agent 约定](AGENTS.md) | 工作顺序、证据标注与验证要求 |

根目录的 npm 命令用于复现酒馆实验。开始做仓库问答时，无需启动酒馆或配置远程模型凭据到酒馆。

## 源码问答原型（验证阶段）

`src/` 下是一个最小可用的只读问答原型，用来检验「一个陌生仓库的源码能帮新手到什么程度」。它**尚未**用真实新手问题评测。2026-12-05 已用真实远程模型（`mimo-v2.6-flash`）在 SillyTavern 1.19.0 与 Uptime Kuma 2.5.9 上做过端到端实测，结果由开发者沿引用核对，见[对照实验报告](docs/research/qa-pilot-2026-12-05.md)；本地 mock 模型的闭环测试仍是回归基线。

- `src/repo.mjs` 定位仓库与版本：GitHub 仓库链接（浅克隆到 `.local/repos/`）或本机仓库目录，可选 `--ref`
- `src/tools.mjs` 只读检索工具：`find_docs` / `list_files` / `search_text` / `read_file`，路径穿越与符号链接逃逸由程序拒绝
- `src/qa.mjs` 通过 OpenAI 兼容接口（function calling）驱动多轮检索，回答分三段：下一步怎么做、依据、源码能确定的与仍缺的现场证据
- `src/cli.mjs` 命令行入口，`src/server.mjs` + `src/web/` 本地极简页面（只监听 `127.0.0.1`）
- `src/config-store.mjs` 界面录入的本机模型配置（密钥进系统钥匙串，不落明文）
- `src/mcp.mjs` 零依赖 stdio MCP Server，把同一套只读检索工具暴露给支持 MCP 的客户端

原型全程只读：不修改目标仓库，不执行其中任何代码，不接入运行现场。`docs-only` 模式只允许读取文档类文件，用于「纯文档」与「文档加源码」的对照。

检索预算按模式分层：`docs-and-source` 默认 20 轮 / 60 次工具调用，`docs-only` 默认 12 轮 / 30 次（`--max-rounds` > `AI_HELPER_MAX_ROUNDS` > 按模式默认值；`AI_HELPER_MAX_TOOL_CALLS` > 按模式默认值）。`search_text` 的 pattern 含 `|` `(` `)` `[` `]` `\s` `\d` `\w` `\b` 等正则元字符时应传 `regex: true`；省略 `regex` 且按字面量搜到 0 条时，工具会自动按正则重跑一次并在结果里标注 `fallbackUsed`。`docs-only` 下因只放行文档类文件而跳过目标范围的非文档文件时，返回值带 `skippedNonDocScope` 与说明，0 条不代表仓库里没有该内容。

检索能力的三项事实：

- **文档发现**：`find_docs` 按「新手入口优先」排序——根目录 `README*`（含多语言版本）、用户手册 / 指南 / 快速开始 / FAQ / 配置文档在前，更新日志、发布说明、归档类降权。文档数超过上限（40 条）时额外返回 `directorySummary`（按前两级目录统计文档总数与本次已返回数）。文档类文件包括 `.md` / `.mdx` / `.rst` / `.adoc` / `.txt`，以及文档路径下的文档站页面（如 `docs/src/pages/**/*.astro`）；文档站内部的组件、布局、样式目录与普通源码目录里的同名后缀不算文档。
- **大文本文件**：体积按分层阈值处理——不超过 1MB 整文件读取；1MB～8MB 的纯文本文件走流式逐行读取（`read_file` 只返回目标行区间并带 `streamed: true`，`verifyCitation` 只流式数行数）；超过 8MB 或含 NUL 字节的二进制文件一律拒绝（`FILE_TOO_LARGE` / `BINARY_FILE`）。`search_text` 在 `rg` 与 JS 两个引擎下对这三档的口径完全一致。
- **检索收敛**：`search_text` 命中被 `maxMatches` 截断时返回 `hitsByDir`（按前两级目录统计全范围内的命中分布，最多前 8 个目录）与精确合计 `hitsByDirTotal`，下一轮可据此把 `path` 限定到命中最多的子目录。同一会话内完全相同的只读调用（工具名 + 规范化参数）不重复扫描磁盘，直接返回上次结果并标注 `duplicateCall: true`，但仍计入轮次预算。

`glob` 支持一层无嵌套的花括号展开（`*.{md,txt}`、`src/*.{js,ts}`、`{src,docs}/*`）；嵌套花括号、不含逗号的花括号（`{src}`）与畸形写法一律拒绝。指定了 `glob` 却在目标范围内没有匹配到任何候选文件时，返回值带 `emptyGlobScope: true` 与 `scopeNote`，明确「0 条不代表仓库中无此内容」。

```sh
cp .env.example .env   # 填入 AI_HELPER_API_KEY 与 AI_HELPER_MODEL，或改在 Web 界面里录入

npm run qa:ask -- --repo https://github.com/<owner>/<repo> --ref <tag> --question "<问题>"
npm run qa:ask -- --repo .local/lab/SillyTavern --mode docs-only --save --question "<问题>"
npm run qa:web        # 默认 http://127.0.0.1:4610，可用 PORT 覆盖
npm run qa:mcp        # 启动 stdio MCP Server（供 Cherry Studio / Jan 等宿主接入）

npm run test:qa       # 秒级 Node 测试，不启动浏览器 / Electron，不调用外部模型
npm run test:e2e      # 独立的真实 Chromium + Electron E2E，仅调用本地 mock 模型
npm run check:qa      # src/ 与 desktop/ 语法检查
npm run check:e2e     # test/e2e/ 测试与共用夹具语法检查
```

引用链接按固定提交拼装（`blob/<commit>/<path>#L<起>-L<止>`）；回答里核实不了的路径或行号不会生成链接，并单独列出。`--save` 把问答与引用归档到 `.local/qa-runs/`，便于人工沿引用核对。

## 本地 Web 界面：BYOK 与实时进度

`npm run qa:web` 启动后打开 `http://127.0.0.1:4610`。

界面是**双栏工作台**：左栏放「+ 新建提问」、本机缓存仓库、历史记录与模型设置入口；右栏是仓库条、对话与结果区、底部提问栏。浏览器与桌面客户端共用同一份 `src/web/`。

- **模型与密钥设置**（左栏底部入口，点击弹出对话框）：没有 `.env` 也能用。提供 Xiaomi MiMo / OpenAI / DeepSeek / 自定义快捷填入，以及 `API Base`、`API Key`（密码框，不回显旧密钥）、`Model`。
  - 生效优先级：环境变量（含已加载的 `.env`）是基准，界面保存的配置覆盖当前运行时；「重置为环境默认」清除覆盖。
  - 密钥存放：浏览器版在 macOS 上存系统钥匙串（`security add/find/delete-generic-password`）；桌面版优先用 Electron `safeStorage` 加密后写入应用数据目录。`apiBase` 与 `model` 存 `.local/config.json`（已 gitignore，不含密钥）。两者都不可用时，**只保留在当前服务进程内存，不落盘**，并在返回里明确说明。
  - 任何情况下都不写 `.env`、不写浏览器 `localStorage`；`GET /api/config` 只返回 `hasApiKey` 与掩码（如 `sk-***mgg4`）。
- **实时进度**：`POST /api/ask/stream`（SSE）推送 `progress` / `result` / `error` 事件，界面显示阶段进度条与滚动的检索动态（「正在定位仓库… → 第 3/20 轮：搜索 `chat-completions` → 读取 `openai.js`」）。**停止回答**按钮会断开连接，服务端据此用 `AbortController` 中止正在进行的检索，不会后台继续烧 token。
- 原有 `POST /api/ask`（一次性 JSON 返回）保持不变。
- 界面文案已外置到 `src/web/i18n.js`（默认 `zh-CN`）。

### 新手向功能（Wave 2）

- **快捷仓库与示例问题**：页面加载时调用 `GET /api/repos`，左栏列出本机 `.local/repos/` 下已缓存的仓库与 `.local/lab/SillyTavern`（若存在），点一下同时填入 `repo` 与 `ref`；空状态另附 3 条新手示例问题按钮。快捷项只列 `.local/` 内的目录，符号链接指向外部的会被跳过；给出的 `ref` 一定是能在该仓库解析到当前提交的值，解析不到时留空查默认分支。
- **多轮追问**：拿到一轮回答后，底部输入栏自动切到「发送追问」。追问会带上最近 6 轮的问答（`POST /api/ask` 与 `/api/ask/stream` 的可选 `history` 字段，每项 `{ question, answer }`）。历史在服务端严格校验（必须为数组、最多 6 项、每项只含两个字符串且有长度上限，非法即 400），拼进模型消息前对 `question` 与 `answer` 都做密钥脱敏。追问沿用本轮仓库、版本与检索范围，改了仓库会提示先「新建提问」。
- **自动脱敏粘贴**：`src/web/redact.js` 在浏览器里就地识别 `sk-…`、`ghp_…` / `github_pat_…`、`Bearer …`、`Authorization: …`、`api_key=` / `token=` 等 key=value 形式、AWS / Google / JWT / 常见服务令牌以及长随机串，替换为 `[已脱敏]` 并提示命中处数与类别。粘贴时自动执行，也可点「脱敏检查」。**脱敏后的文本才是发给本机服务的内容**；提交哈希、UUID、版本号、路径与 `your-api-key-here` 这类占位值不会被误伤。启发式规则，不保证覆盖所有密钥形式。
- **安全 Markdown 渲染**：`src/web/markdown.js` 只用 `createElement` / `textContent` 渲染标题、列表、段落、加粗、行内代码、围栏代码块（带「复制」按钮）与链接，**不使用 `innerHTML`**；链接只放行 `http://` 与 `https://`，`javascript:` / `data:` 等一律降级为纯文本。
- **历史记录只读回看**：左栏「历史记录」调用 `GET /api/runs`（最多 30 条，按时间倒序，跳过损坏文件）列出本机 `.local/qa-runs/` 里的归档；点一条用 `GET /api/runs/:id` 在右侧完整回看当时的问题、三段式回答、引用徽章与工具轨迹。回看是只读的，不重新调用模型、不修改归档文件。归档 ID 只接受单个 `.json` 文件名，任何路径穿越写法都返 400。提问时勾选「保存到历史」才会归档。
- **新手零门槛引导**：未配置模型或密钥时，空状态显示两步上手卡片；桌面端检测到本机没有 `git` 时，说明仍可查本地目录、克隆 GitHub 链接需先安装 git。

> **验证范围如实说明**：以上功能已通过单元测试（`test/web-utils.test.mjs`、`test/qa.test.mjs`、`test/server.test.mjs`）与本地 HTTP 冒烟，并在真实浏览器里做过端到端点击验证（快捷仓库填入、粘贴与手动脱敏、历史回看、设置对话框、多轮追问带 `history`、改仓库被拦、停止回答、新建提问重置、1280 与 560 宽布局）。这些点击验证用的是本地桩模型，**没有调用真实远程模型**；**尚未做真人手工验收**；深色模式、复制按钮在各家浏览器里的表现都**未验证**。

## 桌面客户端（Electron 壳，验证阶段）

`desktop/` 是独立的 Electron 壳：主进程直接 `import` `src/server.mjs`，在随机空闲回环端口（`port: 0`，`127.0.0.1`）拉起只读服务，再把 `src/web/` 装进原生窗口。没有 Node sidecar，不占用 4173/4610。

```sh
cd desktop && npm install     # 只在这里装 electron 与 electron-builder；根目录 package.json 与 src/ 保持零第三方运行时依赖
npm run desktop:dev          # 等价于 cd desktop && npm run dev
npm run desktop:pack         # 产出未签名的本地 .app（desktop/dist/，已 gitignore）
AI_HELPER_DESKTOP_SMOKE=1 npm run desktop:dev   # 自动启动冒烟：加载完成、校验桥与 /api/health 后自行退出
```

- **依赖与许可**：实际安装 `electron@45.6.1`（MIT）、`electron-builder@26.18.0`（MIT），均只在 `desktop/package.json` 的 devDependencies 里。`npm audit` 对 `electron-builder` 的传递依赖报告 11 moderate / 1 high（`tar`、`minimatch`、`glob` 等，均为开发期打包工具，不进入产物）。npm 给出的修复方向是回退到 `electron-builder@25.1.0`，属于主版本降级，**未采用**。
- **窗口安全**：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true`；权限请求一律拒绝，禁止 `<webview>`。`preload.cjs` 只暴露 `isDesktop`、`platform`、`pickRepoFolder`、`openExternal`、`appInfo`。页面另带 `Content-Security-Policy`，脚本与样式只来自自身。
- **导航与外链**：只允许 `http://127.0.0.1:<随机端口>` 的内部导航；`http:`/`https:` 外链统一经协议白名单后交给 `shell.openExternal`；`file:` / `javascript:` / `data:` 一律拦截。IPC 只接受来自该窗口主框架的调用。
- **密钥**：桌面端优先用 Electron `safeStorage` 把 BYOK 密钥加密后写入应用数据目录；不可用时回退到 `src/config-store.mjs` 的钥匙串/内存机制，不落明文。开发态（`npm run desktop:dev`）按需加载项目根目录 `.env`，仓库缓存与历史读项目根目录；打包后的 `.app` 没有仓库检出，这些数据改放应用数据目录。打包产物不含 `.env`、`.local/`、`experiments/`、`test/`、`docs/`。
- **界面差异**：桌面端顶部留出拖拽区，并显示「选择本地文件夹」按钮（`window.aiHelperDesktop.pickRepoFolder()`）；普通浏览器里没有 `window.aiHelperDesktop`，按钮隐藏，外链走 `target="_blank"`。

> **验证范围如实说明**：已完成单元测试（`test/desktop.test.mjs`）与两类真实启动冒烟——开发态 `AI_HELPER_DESKTOP_SMOKE=1 npm run desktop:dev`，以及打包产物 `AI Helper.app` 直接启动；两者都核对了页面渲染完成、桥方法恰为 5 个、`/api/health` 返回 200、渲染进程 `sandboxed: true`、无 console 错误、服务端优雅关闭。`desktop:pack` 已产出本地 `.app`，产物 asar 内只有 `package.json`、`desktop/` 三个文件与 `src/` 运行所需文件，不含 `.env`、`.local/`、`experiments/`、`test/`、`docs/`。**产物未签名、未做苹果公证**，只用于验证打包链路，不能分发给其他机器。**尚未在真实新手手里试用**；macOS 以外平台的窗口、拖拽区与 `safeStorage` 行为未验证。

## 自动化 Web / Electron E2E（本地、零外部模型费用）

```sh
npm run test:e2e      # node --test test/e2e/*.test.mjs；不会混入 test:qa
npm run check:e2e    # 含共用 helpers.mjs 的语法检查
```

复用根目录已有的 `playwright@1.62.1`、`desktop/` 已安装的 Electron 和 Node 内置 `node:test`，**没有新增依赖**。运行前需要本机已有 Chromium 可执行文件与 `desktop/node_modules/electron`；测试不会安装依赖或下载浏览器。Chromium 优先选择 Playwright 对应 revision，缺失时尝试同一缓存中的已有 revision（兼容性由实际运行检验），也可用 `AI_HELPER_E2E_CHROMIUM_EXECUTABLE=/绝对路径/浏览器` 指定。桌面测试会打开真实 Electron 窗口，需要可用的图形会话。异常退出时测试会在超时后强制回收本次启动的 Electron 进程树并使测试失败；`git`、`ps` 与 macOS 的 `/usr/libexec/PlistBuddy` 只用于夹具、进程核对与读取 bundle 的可执行文件名。

- **Web**（`test/e2e/web.e2e.test.mjs`）：真实 `startServer` + Chromium，验证浏览器/桌面桥隔离、快捷仓库填入、BYOK 保存/刷新/重置、真实 SSE 进度与工具动态、三段式安全 Markdown、XSS 文本不执行、固定提交引用徽章、自动粘贴脱敏、多轮 `history`、`CONTEXT_CHANGED` 拦截、停止回答及只读历史回看（归档内容与修改时间不变，不再调用模型）。
- **桌面**（`test/e2e/desktop.e2e.test.mjs`）：Playwright `_electron.launch` 启动真实主进程与窗口，核对沙箱/Node 隔离及桥白名单、文件夹 IPC、BYOK 加密文件、**关闭进程后针对同一临时工作区与 userData 重启恢复**，复用 Web 核心问答/脱敏/XSS 断言；引用链接只记录主进程外链调用，窗口不离开内置回环源；停止及关闭窗口均验证在途模型连接中止、服务端口关闭和主/渲染进程退出。首屏的 console 错误、未捕获异常、preload 错误与渲染进程崩溃由主进程在 `loadURL` 前挂监听记录，测试侧页面监听覆盖其后的交互，两份都要为空。
- **隔离**：每项测试新建临时 cwd、HOME、git 夹具仓库与浏览器/Electron 数据目录，清理时先关进程和 HTTP 服务再删临时文件。只向随机 `127.0.0.1` 端口的 mock OpenAI HTTP 服务发送合成请求，断言请求正文没有测试明文密钥；BYOK 虚构密钥仅用于回环鉴权头。拒绝非白名单模型请求，浏览器阻断非内置源请求，git 禁止远程协议。不读写真实 `.env`、`.local/config.json`、历史记录或系统钥匙串条目。桌面首屏期间的联网由主进程注入的 DNS 规则（`MAP * ~NOTFOUND`）与页面 CSP（`connect-src 'self'`）拒绝；Playwright 路由拦截在首屏就绪后启用，之后任何非内置源的请求都会被记录并让测试失败。
- **测试替身的边界**：Web 注入进程内保险箱；桌面显式开发态 `AI_HELPER_DESKTOP_E2E=1` 只接受 `mkdtemp` 专用临时根目录，禁用 `.env` 与钥匙串回退，启用 Chromium **mock keychain**，仍调用真实 Electron `safeStorage` 加解密与磁盘存储；不可用则断言内存模式和不落明文。文件选择和外链由 Playwright 在主进程替换并记录，**不弹系统文件框、不打开默认浏览器、不操作系统剪贴板**。preload 桥与生产 IPC/协议/导航校验没有放宽；打包态不启用 E2E 入口。
- **冒烟联动**：同一命令还执行现有开发态启动冒烟；若存在 `desktop/dist/mac-arm64/AI Helper.app`，追加打包态冒烟，否则明确跳过该项，不自动打包。本次因增加主进程隔离入口，使用 `CSC_IDENTITY_AUTO_DISCOVERY=false npm --prefix desktop run pack -- --config.electronDist=node_modules/electron/dist` 复用已安装 Electron 重新打包，并使用新产物验证。

> **验证范围如实说明**：上述自动化使用本机 Chromium 与 macOS Electron、本地桩模型和合成源码，**不代表真实远程模型质量，也未用真实远程模型跑桌面交互**。mock keychain 下的 `safeStorage` 重启恢复不等于真实 macOS 钥匙串、硬件安全存储或权限弹窗验收。**未测 Windows/Linux、未做真人新手试用**；`.app` 仍**未签名、未做苹果公证**。自动粘贴测试在页面内派发带 `clipboardData` 的 paste 并模拟默认插入，不读取系统剪贴板；复制按钮只检查存在，跨浏览器剪贴板行为与深色模式仍未验证。

## 接入 stdio MCP Server（Cherry Studio / Jan）

`src/mcp.mjs` 是零依赖的 MCP JSON-RPC 2.0 over stdio 服务，复用 `src/repo.mjs` 与 `src/tools.mjs` 的只读工具。日志只写 `stderr`，`stdout` 严格只输出 JSON-RPC 行。

> **验证范围如实说明**：已完成本地协议单元测试与真实 stdio 子进程全链路实测（2026-12-07，73 项核对全部通过）。实测在三个仓库上用真实 JSON-RPC 2.0 行协议走完 `initialize` → `tools/list` → `resolve_repo` → `find_docs` / `search_text` / `read_file` / `verify_citation`：
>
> - `.local/lab/SillyTavern`（`7e8663c`）、`farion1231/cc-switch` v4.0.48（`73ce411`）、`yetone/magpie` v0.1.5834（`b4ff05c`）
> - `find_docs` 在 cc-switch 上返回 `directorySummary`，根目录 README 排第一，`docs/guides/` 与 `docs/user-manual/` 排在 242 个 `docs/release-notes/` 之前
> - `search_text` 支持 `*.{md,txt}` 花括号 glob、返回 `hitsByDir` / `hitsByDirTotal`，并在客户端声明 `_meta.progressToken` 时推送 `notifications/progress`（未声明时不推送）
> - `read_file` 与 `verify_citation` 在 magpie 的 1.05MB `docs/subsystems/gateway-routing.md:4352` 上走流式读取，只返回目标行区间并输出固定提交链接
> - `docs-only` 下读取、搜索、核实源码文件都被拒绝（`DOCS_ONLY_VIOLATION`），路径穿越被拒绝（`PATH_OUTSIDE_REPO`）
> - 四个会话全程 `stdout` 只有合法 JSON-RPC 行；非法 JSON 行返回 `-32700` 且进程继续服务
>
> **尚未在 Cherry Studio / Jan 的宿主客户端真实 UI 里实测**：这两款软件在本机没有安装（已只读核查 `/Applications`、`~/Applications`、Homebrew Caskroom 与各自的配置目录，均未发现），因此宿主里的工具轨迹样式、进度显示与固定提交链接能否点击跳转都**未验证**。

暴露的只读工具：`resolve_repo`、`find_docs`、`list_files`、`search_text`、`read_file`、`verify_citation`。全部受路径穿越、符号链接、`core.fsmonitor=false` 与 `docs-only` 硬校验保护；同一进程内缓存同一 `repo + ref + mode` 的已解析仓库与工具箱。客户端传 `_meta.progressToken` 时会收到 `notifications/progress`。

Cherry Studio 配置（设置 → MCP 服务器 → 添加，类型选 stdio）：

```json
{
  "mcpServers": {
    "ai-helper": {
      "command": "node",
      "args": ["/绝对路径/AI_Helper/src/mcp.mjs"],
      "env": {}
    }
  }
}
```

Jan 配置（Settings → MCP Servers → 新建）：

```json
{
  "command": "node",
  "args": ["/绝对路径/AI_Helper/src/mcp.mjs"],
  "active": true
}
```

把 `/绝对路径/AI_Helper` 换成本机仓库的实际路径；`node` 需要在 PATH 里（Jan 的 GUI 进程有时不继承 shell 的 PATH，可写成 `node` 的绝对路径）。MCP Server 只做检索，不调用任何模型，也不需要配置密钥。
