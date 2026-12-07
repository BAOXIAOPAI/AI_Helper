# 三个开源 AI 工具的源码问答迭代（2026-12-06）

> **本次为开发者 / Issue 驱动的源码核对实测，尚无真实新手试用。**
> 报告里的「准确 / 引偏 / 无法核实」全部由开发者打开被引用的源码行逐条核对得出，不是用户试用反馈；「可照做」只表示步骤在源码上成立，未由真实新手验证。问题题面来自各仓库的公开 Issue，用新手口吻改写。

## 1. 这次做了什么

前两轮（[首次试点](qa-pilot-2026-12-05.md)、[修复复测](qa-pilot-followup-2026-12-05.md)）只在 SillyTavern 与 Uptime Kuma 两个仓库上验证。本次按任务规格（`.local/task-ai-tools-iter-spec.md`，未入库）换成三个**技术栈各不相同**的 AI 工具仓库，检验原型在陌生仓库上的通用性，并针对暴露出的通用缺陷迭代 `src/`。

| 项 | 取值 |
| --- | --- |
| 模型 | `mimo-v2.6-flash`（temperature 0），与前两轮一致 |
| 接口 | Xiaomi MiMo OpenAI 兼容接口；密钥只存在于本地 `.env`，未写入本报告、代码或测试 |
| 检索预算 | 运行时把 `.env` 的 `AI_HELPER_MAX_ROUNDS` 置空，按模式分层默认值：`docs-and-source` 20 轮 / 60 次工具调用，`docs-only` 12 轮 / 30 次 |
| 归档 | 全部 `--save` 到 `.local/qa-runs/`；淘汰记录移到 `.local/qa-runs/discarded/` 并注明原因 |
| 核对方式 | 对每条回答的每条引用，打开对应文件与行号区间读原文；关键结论另做全仓调用点枚举 |

### 1.1 选型核实（含 ccswitch / magpie）

任务规格要求优先核查 `ccswitch` / `magpie` 及其替代候选。核实结果：**两个点名候选都是真实、活跃、MIT 许可的开源 AI 工具，直接采用**；另补一个不同技术栈的候选。

| 仓库 | URL | 固定版本 | commit SHA | 主要语言 | 许可 | 跟踪文件 |
| --- | --- | --- | --- | --- | --- | --- |
| claude-code-router | `github.com/musistudio/claude-code-router` | tag `v3.1.6` | `beff3fc92b4e262ade755fab21fd14427a80f54f` | TypeScript（monorepo，含 Astro 文档站） | MIT | 901 |
| cc-switch | `github.com/farion1231/cc-switch` | tag `v4.0.48` | `73ce411e2c987dca21628678e731b947eb91b4b3` | Rust + Tauri（前端 TSX） | MIT | 2306 |
| magpie | `github.com/yetone/magpie` | tag `v0.1.5834` | `b4ff05ca193bd2b8473357fa9d4747a2f3459fc5` | Go | MIT | 13178 |

三者覆盖三种栈：TypeScript monorepo、Rust/Tauri 桌面端、Go 单体。仓库均为固定 tag 的浅克隆，放在 `.local/repos/`（已被 `.gitignore` 忽略），`git status` 均为 clean。

**检出范围说明（影响结论的边界）**：受本次网络链路限速（约 20–40 KB/s）约束，cc-switch 与 magpie 用 `git clone --filter=blob:none --no-checkout` + 分阶段稀疏检出，只取问答需要的部分。实测在盘文件数：claude-code-router 901/901（完整）、cc-switch 1834/2306（缺 `tests/` 与 `assets/`）、magpie 1522/13178（缺 `internal/gui`、`site/` 与全部 `_test.go`）。**因此本次不评价「测试代码里的行为」与「GUI 层实现」**；三道 magpie 题的证据都落在已检出的 `internal/` 与 `docs/` 内，已逐条核对。

### 1.2 测试题集与 Issue 来源

每题都来自对应仓库的公开 Issue，问题用新手口吻改写。Issue 编号与标题于 2026-12-06 逐个访问 `github.com/<owner>/<repo>/issues/<n>` 确认存在（HTTP 200），标题为页面原文。

| 题号 | 模式 | 问题（新手口吻） | Issue 来源（标题原文） |
| --- | --- | --- | --- |
| CCR-Q1 | docs-and-source | 我想让 Claude Code 走自己的第三方模型，配置要写在哪里？是改 config.json 还是别的地方？ | [#991](https://github.com/musistudio/claude-code-router/issues/991) kimi for coding配置问题 |
| CCR-Q2 | 两种模式 | 我在请求里写了一个没配置的模型名，ccr 没有报错，而是悄悄用别的模型回答了。路由里的默认模型和 fallback 是怎么决定的？ | [#1993](https://github.com/musistudio/claude-code-router/issues/1993) [Feature request] Option to reject unknown / unresolvable model names instead of silently routing to the default model |
| CCR-Q3 | docs-and-source | 我运行 ccr serve 之后，日志里显示 Core gateway exited during startup with 1，然后就用不了了，怎么查原因？ | [#1990](https://github.com/musistudio/claude-code-router/issues/1990) Core gateway fails with EADDRINUSE — shares the same port as the web management server |
| CCS-Q1 | docs-and-source | 我在 CC Switch 里配好了供应商，可是终端里 claude 还是提示要登录，它到底改了我哪个文件？ | [#404](https://github.com/farion1231/cc-switch/issues/404) 配置好 setting.json 文件之后，Claude任然要求登录？怎么办？ |
| CCS-Q2 | 两种模式 | CC Switch 里的「直连」「路由」「聚合」这几种连接模式有什么区别？我该选哪个？ | [#10303](https://github.com/farion1231/cc-switch/issues/10303) [Bug][Codex] 升级后路由模式自定义模型在新建会话中不显示，历史会话仍可正常使用 |
| CCS-Q3 | docs-and-source | 我恢复了数据库备份，界面里显示全局代理已经配好了，但实际请求还是不走代理，怎么回事？ | [#10322](https://github.com/farion1231/cc-switch/issues/10322) [Bug] 同步、导入或恢复数据库后未重载全局代理到内存，导致运行态与设置不一致 |
| MG-Q1 | docs-and-source | 我想把生图和生视频的模型也通过 magpie 中转，完全不会设置，要在哪里配？ | [#1399](https://github.com/yetone/magpie/issues/1399) 这里生图和生视频模型如何中转，完全不会设置，有没有教程 |
| MG-Q2 | docs-and-source | 我在 Routing Group 里放了两个账号和一个中转站，为什么一直只在第一个上报 Selected model is at capacity，不自动换下一个？ | [#1418](https://github.com/yetone/magpie/issues/1418) [Router] 持续遇到 Selected model is at capacity |
| MG-Q3 | docs-and-source | 我的 Claude 订阅经 magpie 用，5 小时额度消耗得比直接用 Claude Code 快很多，是不是 magpie 的调用方式有问题？ | [#606](https://github.com/yetone/magpie/issues/606) Claude订阅 经 Magpie 使用时 5h 额度消耗疑似过快，可能与 claude -p 有关 |

题集覆盖任务规格要求的三类：界面 / 配置入口（CCR-Q1、CCS-Q1、MG-Q1）、路由 / 切换 / 参数含义（CCR-Q2、CCS-Q2、MG-Q2）、缺本机证据的报错排查（CCR-Q3、CCS-Q3、MG-Q3）。共 11 个用例（9 题，其中 CCR-Q2 与 CCS-Q2 各跑两种模式）。

## 2. 基线实测

**基线的严格定义**：`src/` 与 `test/` 在本仓库尚未被 git 跟踪，无法用 `git stash` 回退。因此把本轮全部改动逐条还原成一份独立副本 `.local/baseline-src/src/`，并验证它与改动前一致（原始 33 条测试全通过；在真实仓库上复现全部原始缺陷）。所有基线都用这份副本运行。

| 运行 | 模式 | 轮数 | 工具调用 | 搜索 | 零结果 | 已核实引用 | 未核实 | 强制收尾 | 耗时 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| CCR-Q1 | docs-and-source | 17 | 31 | 14 | 5 | 17 | 4 | 否 | 167s |
| CCR-Q2 | docs-and-source | 20 | 32 | 15 | 0 | 23 | 13 | 是 | 244s |
| CCR-Q2 | docs-only | 5 | 8 | 4 | 0 | 11 | 6 | 否 | 78s |
| CCR-Q3 | docs-and-source | 19 | 33 | 19 | 1 | 15 | 10 | 否 | 212s |
| CCS-Q1 | docs-and-source | 20 | 35 | 22 | 3 | 25 | 4 | 是 | 288s |
| CCS-Q2 | docs-and-source | 6 | 11 | 3 | 0 | 14 | 0 | 否 | 95s |
| CCS-Q2 | docs-only | 6 | 9 | 2 | 0 | 19 | 1 | 否 | 88s |
| CCS-Q3 | docs-and-source | 20 | 37 | 17 | 1 | 17 | 0 | 是 | 432s |
| MG-Q1 | docs-and-source | 20 | 38 | 27 | 9 | 18 | 5 | 是 | 295s |
| MG-Q3 | docs-and-source | 20 | 37 | 19 | 4 | 17 | 0 | 是 | 440s |

10 次干净基线，覆盖 3 个仓库、11 个用例中的 10 个。**MG-Q2 未能取得基线**：两次运行分别以 `NETWORK_ERROR`（第 19 轮，493s）和 `TIMEOUT`（第 11 轮，289s）失败，且失败发生在改动前的代码上（那时失败不归档），没有任何记录留存。这本身是本轮暴露的缺陷之一，见 §3.5。

8 次 `docs-and-source` 运行中有 5 次触及 20 轮上限并被强制收尾——在更复杂的仓库上，20 轮 / 60 次工具调用的预算偏紧，但这 5 次都仍给出了完成度较高的回答（见 §2.1）。`docs-only` 两次都在 5–6 轮内自然收敛。

### 2.1 逐条核对（关键结论）

以下结论都打开被引用的源码行核对过；「全仓枚举」指用 `grep` 列出所有相关调用点后逐一确认。

**CCR-Q1（配置写在哪里）— 准确。** 回答的核心结论「v3.1.6 不要改 `config.json`，配置已搬进 SQLite」经源码确认：`packages/core/src/config/constants.ts:6` 把 `config.json` 标为 `LEGACY_CONFIG_FILE`；`config.ts:698-702` 先读持久化配置并返回 `source: "sqlite"`；`config.ts:722-726` 只在 SQLite 无配置时才读旧 JSON。文档 `configuration-file.md:17` 的原话与源码一致。4 条未核实引用（`config.json`、`config.sqlite` 等）都是**用户本机文件**，不是仓库路径，原型如实判为 `NOT_FOUND`，这是正确行为。

**CCR-Q2（静默换模型）— 准确。** 回答指出「解析不出模型名不产生错误，只是不产生『用客户端模型』的决策」，对应 `claude-code-router-plugin.ts:311-330`：`resolvedExplicitModel` 为空时 `explicitDecision` 为 `undefined`，没有任何抛错分支。文档层的三处引用（`routing.md:12-14` 内置路由、`routing.md:474` fallback 只在失败后、`routing.md:484-486` 对 4xx 也切换）与原文一致。

**CCR-Q3（网关启动退出码 1）— 准确。** `supervisor.ts:945-949` 的 `assertGatewayChildRunning` 抛出的正是 `Core gateway exited during startup with ${child.signalCode ?? child.exitCode}`，回答对「1 是子进程退出码」的解读正确；`supervisor.ts:30` 的 `gatewayStartupTimeoutMs = 15_000` 也核对无误。

**CCS-Q1（改了哪个文件）— 准确。** `src-tauri/src/config.rs:91-97` 的 `get_claude_config_dir()` 先看覆盖目录再回落 `~/.claude`；`config.rs:298-311` 的 `get_claude_settings_path()` 优先 `settings.json`、兼容旧 `claude.json`。回答给出的排查顺序（确认卡片「使用中」→ `cat ~/.claude/settings.json` → 看是否覆盖目录 → 查 shell 残留环境变量）在源码与文档上都有依据。

**CCS-Q2（三种连接模式）— 准确，两种模式结论一致。** `src/i18n/locales/zh.json:84-89` 的「直连 / 路由 / 聚合」文案、`README_ZH.md:252` 的一句话定义、`docs/user-manual/zh/4-proxy/4.2-routing.md:5-11` 的对照表三处互相印证。`docs-and-source` 与 `docs-only` 两次运行给出的选型建议一致，且都正确指出「点标签只是切换查看，真正切换要点页面按钮」。

**CCS-Q3（恢复备份后代理不生效）— 准确，且经全仓枚举确认。** 回答的核心论断是「恢复数据库只换了库里的值，不会刷新进程内存里的 HTTP 客户端」。用 `grep -rn "apply_proxy\|http_client::init" src-tauri/src` 全仓枚举：非测试调用点只有 `lib.rs:1400` / `lib.rs:1418`（应用启动）与 `commands/global_proxy.rs:77`（设置页保存），**恢复路径 `import_export.rs:169-194` → `sync_support.rs:207-240`（`run_post_import_sync`）里确实没有任何一处**。这与 Issue #10322 的标题完全吻合。17 条引用全部核实，0 条未核实。

**MG-Q1（生图 / 生视频怎么配）— 准确，但暴露一处引用无法核实。** `internal/settings/settings.go:816-826` 的 `ImageGen` / `VideoGen` 字段注释、`settings.go:3493-3495` 与 `3505-3507` 的 `provider/model` 格式校验、`docs/reference.md:651` 的 "Settings → Models → Images → Image generation" 都核对无误，回答还正确指出「图片生成设为 off 会连带关掉视频」（源码注释原文）。问题在于：回答引用了 `docs/subsystems/gateway-routing.md` 的 3 处行号，而这些引用全部未核实（`FILE_TOO_LARGE`）——详见 §3.4。

**MG-Q3（5 小时额度消耗快）— 准确。** `internal/gateway/claude_subscription.go:1643-1656` 的 `claudeTUI` 注释原文写明 `-p` 的 `sdk-cli` 按约 2 倍计费且无交互模式缓存；`internal/settings/settings.go:689-698` 的 `ClaudePrintMode` 默认关闭；`docs/subsystems/claude-subscription-bridge.md:208-214` 与 README 一致。17 条引用全部核实，0 条未核实。回答还区分了「入口计费差异」与「缓存被反复重建」两条可能路径，并明确列出仍需用户提供的现场证据。

## 3. 发现的通用短板

以下都是**跨仓库**出现、与具体软件无关的原型缺陷；按任务规格要求，本轮只修通用机制，不写任何软件专属适配。

### 3.1 转义标点被当成字面量，搜索假阴性

模型很自然会写 `config\.json`、`settings\.json` 这类「把点号转义掉」的文件名写法。`looksLikeRegexPattern` 此前只认 `\s \d \w \b` 与成对括号，把转义的 ASCII 标点判为字面量，于是按字面量搜 `config\.json` 必然 0 条。

基线实测的残留假阴性（字面量 0 条，按正则本可命中）：

| 运行 | 轮 | pattern | 范围 | 字面量 | 按正则 |
| --- | --- | --- | --- | --- | --- |
| CCR-Q1 | 3 | `config\.json` | 全仓 | 0 | 69 |
| CCR-Q1 | 7 | `config\.sqlite` | `packages` | 0 | 5 |
| CCR-Q1 | 7 | `config\.json` | `packages` | 0 | 43 |
| CCS-Q1 | 2 | `settings\.json` | `src-tauri/src` | 0 | 248 |
| CCS-Q1 | 3 | `settings\.json` | 全仓 | 0 | 633 |
| CCS-Q1 | 4 | `claude\.json` | `src-tauri/src` | 0 | 84 |

**两个仓库、三种栈都中招**，6 次搜索共漏掉 1082 处本可命中的位置。这是本轮最确凿的通用缺陷。

### 3.2 引用抽取漏掉非 ASCII 路径与 `+ [ ]`

`extractCitations` 的路径正则只认 ASCII 字符。claude-code-router 仓库里真实存在 `blog/zh/项目初衷及原理.md` 与 `docs/src/pages/bot-与-im-接力-agent/[platform].astro`（中文目录名 + 方括号），在真实仓库上用基线代码探测：

| 引用 | 基线行为 |
| --- | --- |
| `blog/zh/项目初衷及原理.md:1` | **未被抽取（静默丢弃）** |
| `blog/zh/项目初衷及原理.md:68` | **未被抽取（静默丢弃）** |
| `src/routes/+page.svelte:11` | 误抽成 `page.svelte:11`（丢掉 `+` 前缀） |
| `docs/指南.md:5` | **未被抽取（静默丢弃）** |

「静默丢弃」比「未核实」更糟：答案里写了引用，原型既不给链接也不提示，读者无从发现。

### 3.3 basename / 尾部路径引用全部落入未核实

模型经常只写文件名（`supervisor.ts:945`）或尾部路径（`core-runtime/router-plugin.ts:1068`）。基线把这类引用一律判 `NOT_FOUND`。10 次基线共 43 条未核实引用；其中 **14 条是仓库里真实存在、且指向正确源码行的 basename / 尾部路径**（在 §5.1 的重放里经修复后核实通过）——它们本可以核实。例如 CCR-Q3 的 10 条未核实里有 5 条指向 `supervisor.ts` / `gateway-bootstrap.ts` 的真实行。

### 3.4 超限文件：两个引擎结论不一致，且模型引用了自己读不到的行

magpie 的 `docs/subsystems/gateway-routing.md` 有 1,096,294 字节（5133 行），超过 `fileMaxBytes`（1,000,000）。基线暴露两个问题：

1. **口径分叉**：`search_text` 走 ripgrep 时**能**在该文件里搜到内容（基线 MG-Q1 第 13 轮 `videoGenRow` 命中 1 条，第 4352 行），而 JS 引擎与 `read_file` 都拒绝它。同一查询、两个引擎、两个结论。根因是 rg 没传体积上限；实测 rg 的 `--max-filesize` **只在目录遍历时生效，`path` 直接点名文件时会被忽略**，所以单加参数并不能修好。
2. **模型引用了读不到的行**：MG-Q1 回答引用了 `gateway-routing.md:4352`、`:4357-4364`、`:102` 三处。核对原文，这三处内容**确实存在且与回答相符**——但模型是从 rg 的搜索命中行拿到文本的，`read_file` 全程失败。引用被判 `FILE_TOO_LARGE`，读者无法自行打开核对。

`read_file` 的体积上限本身是合理设计（防止把巨型文件整段塞进上下文），问题在于**搜索与读取口径不一致，且「0 条」没有说明原因**。

### 3.5 失败不归档，十几轮工作全部丢失

MG-Q2 两次基线分别跑到第 19 轮（493s，32 次工具调用）和第 11 轮（289s）后失败，`--save` **没有留下任何记录**——`saveRun` 只在成功路径调用。失败恰恰是最需要复盘的：无法判断是偶发网络抖动还是稳定缺陷，也无法知道它已经查到了哪一步。同类问题在前一轮已出现过（CCR-Q3 基线曾在第 16 轮超时，54 次工具调用全部丢失）。

## 4. 本轮代码迭代

全部改动都在 `src/`，零新增第三方依赖（只用 Node.js 内置模块与已有的 `git` / `rg`），不含任何软件专属适配或专属提示词。

| # | 缺陷 | 修改 | 位置 |
| --- | --- | --- | --- |
| 1 | 转义标点假阴性 | `looksLikeRegexPattern` 识别被转义的 ASCII 标点（`\.` `\(` `\[` `\/` `\+` 等），字面量 0 条时自动按正则重跑；转义括号仍要求成对，避免把 `sendNotification\(` 这类落单写法误判；不含字母数字与下划线，避免把 `C:\Users` 这类 Windows 路径当成正则 | `src/tools.mjs` |
| 2 | 非 ASCII / `+[]` 路径漏抽 | 引用路径段改用 `\p{L}\p{N}\p{M}` 属性转义并加 `u` 标志，字符类补入 `+ [ ]` | `src/qa.mjs` |
| 3 | basename / 尾部路径引用无法核实 | 新增 `findFilesByBasename` / `findFilesByPathSuffix`（与搜索同一套过滤：忽略目录、凭据文件、二进制扩展名、未跟踪文件、docs-only；不消耗工具预算）；`extractCitations` 在 `verifyCitation` 失败后，若同名 / 同尾路径**唯一**则重试，命中则记 `resolvedFrom`，多个同名则不猜 | `src/tools.mjs`、`src/qa.mjs` |
| 4 | 消歧可能把无关同名文件洗成「已核实」 | 见 §4.1 | `src/tools.mjs`、`src/qa.mjs` |
| 5 | 超限文件两个引擎口径不一致 | 候选阶段统一拦掉超限文件（两个引擎共用同一次遍历），rg 输出再逐条兜底；返回 `skippedOversizedFiles` 与 `scopeNote`，明说「0 条不代表这些文件里没有该内容」 | `src/tools.mjs` |
| 6 | 失败不归档 | 新增 `saveFailedRun`，把已脱敏的轨迹、最后一轮模型文本、工具用量写成 `ok:false` 记录；CLI 在 `--save` 下对失败也归档，并保证归档失败不盖掉原始错误 | `src/qa.mjs`、`src/cli.mjs` |
| 7 | 失败路径的轨迹未脱敏 | 失败时挂上去的 `trace` 包一层 `redactDeep` | `src/qa.mjs` |

### 4.1 自查发现并修掉的一个假阳性

第 3 项改动上线后，在确定性重放里发现它**自己制造了一个假阳性**：CCS-Q1 的回答里有一句「若旧版留了 `claude.json` 就继续用它」，指的是用户本机的 `~/.claude/claude.json`；而 cc-switch 仓库里恰好有一个同名的测试快照 `src-tauri/tests/integration/golden/snapshots/mcp/claude.json`。唯一同名 → 消歧成功 → 这条**与回答无关**的路径被洗成了「已核实」引用。

这类错误比「未核实」严重：它给了一条读者点开后发现与论断无关的链接。修法是加一条通用约束——**消歧只能落到模型本轮工具输出里真实出现过的路径上**：

- `src/tools.mjs` 新增 `observedPaths()`，记录 `find_docs` / `list_files` 条目、`search_text` 命中文件、`read_file` 目标；失败的调用不记录。
- `src/qa.mjs` 在采用消歧结果前检查该路径是否被观察过；没观察到则仍判 `NOT_FOUND`，并附 `ambiguousCandidate` 说明仓库里存在哪个同名文件。

这条约束与具体软件无关：任何「模型写了用户本机文件名、而仓库里恰好有同名文件」的场景都会被挡住。

### 4.2 单元测试

新增 `node:test` 用例：`test/tools.test.mjs` +10 条（转义标点识别含反例、两个引擎下的自动回退、显式 `regex:false` 不回退、转义写法确实不存在时如实说明、`findFilesByBasename` / `findFilesByPathSuffix` 的过滤与边界、超限文件在两个引擎下口径一致且如实报告）；`test/qa.test.mjs` +11 条（非 ASCII 与 `+[]` 路径、basename / 尾部路径消歧与多同名不猜、观察过才允许消歧、`observedPaths` 覆盖四类工具输出且不记录失败调用、失败归档、失败轨迹脱敏）。

`npm run test:qa`：**186 条全部通过**（改动前 176 条）。

## 5. before / after 量化对照

### 5.1 确定性重放（同一批输入，唯一变量是代码）

模型每次运行的检索路径都不同，直接比较两次运行的引用数会混入模型行为差异。因此另做一次**不调用模型**的重放：把基线归档里记录的每条 `search_text` 调用与每份答案的引用，分别交给「还原后的 src」与「当前 src」执行。

重放覆盖 10 份干净基线中的 8 份（claude-code-router 4 份 + cc-switch 4 份）。**magpie 的两份基线（MG-Q1、MG-Q3）没有纳入重放**：它们的仓库是稀疏检出、且本轮改动涉及体积上限口径，重放需要完整检出才公平；这一组数字因此不含 magpie。

| 指标 | before（还原 src） | after（当前 src） |
| --- | --- | --- |
| 搜索调用总数 | 96 | 96 |
| 零结果搜索 | 10 | **4** |
| 其中转义标点造成的假阴性 | 6 | **0** |
| 引用回退触发（`regex`） | 40 | 46 |
| 已核实引用 | 141 | **155** |
| 未核实引用 | 38 | **24** |
| 其中经 basename / 尾部路径补全 | — | 14 条 |

14 条补全引用**逐条打开源码核对过**，全部指向真实且相关的行，例如 `claude-code-router-plugin.ts:317`（`modelRegistry.resolve`）、`supervisor.ts:30`（`gatewayStartupTimeoutMs = 15_000`）、`supervisor.ts:945`（`assertGatewayChildRunning`）。第 15 条候选（`claude.json`）是 §4.1 的假阳性，已被观察过约束挡下——修复后 CCS-Q1 的已核实数保持 25 不变。

搜索侧的 6 次假阴性全部消除：`config\.json` 0→69、`settings\.json` 0→633、`claude\.json` 0→84 等。剩余 4 次零结果都如实标注了原因（`regex-no-match` 或范围确实不含该内容）。

### 5.2 真实模型复跑（5 个受影响用例）

对受上述缺陷影响的 5 个用例，用 `mimo-v2.6-flash` 与当前 `src/` 重跑。**这组数字不能当作严格对照**：修复改变了模型的检索行为（例如修好假阴性后，模型不再需要绕路），所以两次运行的检索路径本身不同。它的价值在于确认修复在真实运行中生效。

| 指标（5 次运行合计） | 基线 | 修复后 |
| --- | --- | --- |
| 搜索调用 | 97 | 83 |
| 零结果搜索 | 18 | **10** |
| 转义标点搜索 | 20 | 15 |
| 其中零结果 | 6 | **1** |
| 已核实引用 | 98 | 94 |
| 未核实引用 | 36 | 28 |
| 经消歧补全的引用 | 0 | **5** |
| 轮数 / 工具调用 | 96 / 169 | 97 / 174 |
| tokens | 254,872 | 249,312 |

逐条证据：

- **转义标点修复在真实运行中生效**：修复后 CCR-Q1 的 `config\.json` 命中 40 条（基线 0 条）、`settings\.json` 16 条（基线 0 条）、`config\.sqlite` 7 条（基线 0 条）；CCS-Q1 的 `settings\.json` 命中 30 条（基线 0 条）。5 次运行里唯一剩下的转义标点零结果是 `Router\.getRouterModel|getRouterModel`——按正则也确实不存在，属如实报告。
- **消歧在真实运行中生效**：CCR-Q3 有 4 条 `supervisor.ts` 引用经消歧核实（基线同样 4 条全部落入未核实）；CCR-Q2 有 1 条 `claude-code-router-plugin.ts` 经消歧核实。
- **假阳性被挡住**：CCS-Q1 修复后运行里，`claude.json` 被判未核实并附 `ambiguousCandidate: src-tauri/tests/integration/golden/snapshots/mcp/claude.json`——正是 §4.1 描述的场景。
- **超限文件说明生效**：修复后 MG-Q1 的零结果搜索不再包含对 `gateway-routing.md` 的无效尝试。

修复后 5 次运行里仍有 3 次触及 20 轮上限。已核实引用总数略降（98→94）不能归因于修复：两次运行的模型检索路径不同，且修复后模型在找到答案后更早收敛（搜索次数 97→83）。

## 6. 未解决的局限

1. **MG-Q2 没有基线数据**。两次尝试都因网络 / 超时失败，且发生在失败归档修复之前。这是本轮唯一缺失的用例，**不对该题下任何结论**。
2. **检出范围受限**。cc-switch 缺 `tests/` 与 `assets/`，magpie 缺 `internal/gui`、`site/` 与全部 `_test.go`。本次不对这些部分的行为下结论。
3. **超限文件仍然读不了**。本轮只统一了口径并如实说明，没有提高 `fileMaxBytes`。magpie 的 `gateway-routing.md`（1.05MB）与 cc-switch 的 `CHANGELOG.md`（1.05MB）仍是可搜索范围之外的内容；模型若引用其中的行，只能判未核实。
4. **`find_docs` 在文档密集仓库上截断严重**。cc-switch 的 `docs/` 有 363 个 `.md`（242 个 release-notes、82 个 user-manual、26 个 guides），`find_docs` 上限 40 条，实测返回 40 条并丢弃 258 条。目录条目占位使排序靠前的多为 `README_*` 与根文件，真正的手册目录可能排不上。`docs-only` 模式下 `isDocFile` 不认 `.astro`，claude-code-router 文档站的 67 个 `.astro` 页面不进入文档范围。这两点本轮**未修改**。
5. **检索预算在复杂仓库偏紧**。8 次 `docs-and-source` 基线里 5 次触及 20 轮上限被强制收尾。虽都给出了完成度较高的回答，但强制收尾意味着模型在信息可能不完整时就必须作答。
6. **仍有未核实引用**。修复后重放剩 24 条未核实，主要分两类：用户本机文件（`settings.json`、`config.sqlite`、`.cc-switch/settings.json` 等，判 `NOT_FOUND` 是正确行为）与缩写路径（`docs/.../configuration-file.md:17` 这类带 `...` 的写法，无法安全消歧）。
7. **同名文件不唯一时不猜**。`routing.md`（en / zh 各一份）、`gateway-service.ts`、`config-compiler.ts` 在 claude-code-router 里都有两份，basename 消歧按设计不给结论，保留为未核实。
8. **本轮仍无真实新手试用**。全部结论来自开发者沿引用核对源码；「可照做」只表示步骤在源码上成立。

## 7. 验收

| 检查 | 结果 |
| --- | --- |
| `npm run check` | 通过（exit 0） |
| `npm run check:qa` | 通过（exit 0） |
| `npm run check:h05` | 通过（exit 0） |
| `npm run test:qa` | 186 条全部通过，0 失败 |
| 内部链接 | 本报告链接的 5 份既有报告与 9 个 Issue 均已核对存在 |
| 密钥扫描 | `.env` 中的 API Key 未写入代码、测试、文档或归档；失败归档经 `redactSecrets` / `redactDeep` 脱敏 |
| 未跟踪产物 | 克隆仓库、运行归档、基线副本、审计脚本全部留在 `.local/`（已被 `.gitignore` 忽略） |

淘汰记录（`.local/qa-runs/discarded/`）：`round12-pinned` 2 份（`.env` 的 12 轮预算污染了模式默认值）、`post-fix-not-baseline` 1 份（在 `src/` 改动后跑的，不能当基线）、`broken-cli-test` 1 份（测试脚本缺陷导致误连真实接口）。

## 8. 结论

三个不同技术栈的真实仓库上，原型对「界面入口 / 配置位置 / 路由语义 / 报错排查」四类新手问题都给出了**可沿源码核实**的回答：10 次基线共 176 条已核实引用，逐条核对的关键结论全部成立，其中 CCS-Q3 的「恢复备份不刷新内存态」还经全仓调用点枚举确认。

本轮修掉的 7 处缺陷都是跨仓库的通用机制问题，没有一处是软件专属适配。修复效果由确定性重放给出严格对照：假阴性搜索 6→0，已核实引用 141→155，且过程中发现并修掉了自己引入的一个假阳性。

主要遗留是**证据链的完整性**：MG-Q2 缺基线、检出范围受限、超限文件仍读不了、`find_docs` 在文档密集仓库上截断严重。这些都不是「再调一次提示词」能解决的，需要在下一轮作为独立课题处理。
