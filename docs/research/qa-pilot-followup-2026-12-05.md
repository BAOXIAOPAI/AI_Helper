# 试点缺陷修复后的对比复测（2026-12-05）

> **本次为开发者沿引用核对的真实模型实测，尚无真实新手试用。**
> 报告中的「准确 / 引偏 / 无法核实」全部由开发者打开被引用的源码行逐条核对得出，不是用户试用反馈；「可照做」只表示步骤在源码上成立，未由真实新手验证。

## 1. 这次复测做了什么

[首次试点](qa-pilot-2026-12-05.md) 的 §4 暴露了三类原型缺陷：字面量/正则混淆造成的检索假阴性（69/189 次搜索）、`docs-and-source` 9/9 触顶的检索预算、以及 `docs-only` 模式把语言包过滤成 0 条却无说明的假象。本次按任务规格（`.local/task-fixes-spec.md`，未入库）修掉这三处，再用同一模型、同一批固定版本、同一批问题做对照复测。

| 项 | 取值 |
| --- | --- |
| 模型 | `mimo-v2.6-flash`（temperature 0），与首次试点一致 |
| 接口 | Xiaomi MiMo OpenAI 兼容接口 `https://api.xiaomimimo.com/v1`（密钥只存在于本地 `.env`，未写入本报告、代码或测试） |
| 仓库与版本 | SillyTavern `7e8663cd`（tag 1.19.0）、Uptime Kuma `df601c58`（tag 2.5.9），与首次试点同一提交，均 clean |
| 运行数 | 6 题 × 指定模式 = **8 次真实运行**，全部退出码 0，全部 `--save` 归档到 `.local/qa-runs/2026-12-05T05-*.json` |
| 检索预算 | 未设置 `AI_HELPER_MAX_ROUNDS`，按模式分层默认值：`docs-and-source` 20 轮、`docs-only` 12 轮 |
| 归档 | 8 份新记录；首次试点的 18 份记录未改动，两批可按文件名区分 |

选这 6 题的理由：它们是首次试点里直接暴露缺陷的代表性用例（ST-Q1 的假阴性否定证据、ST-Q2 的入口名错误、ST-Q3 的 docs-only 语言包假象、UK-Q1 的 Test 按钮遗漏、UK-Q2 的 `en.json` 假阴性、UK-Q4 的心跳文案位置遗漏）。未重跑 ST-Q4、ST-Q5、UK-Q3 与 3 道 docs-only 题，以控制模型调用费用；这意味着**本次不对这些题目的修复效果下结论**。

### 1.1 本次修改的原型行为

| 缺陷 | 修改 | 位置 |
| --- | --- | --- |
| 字面量/正则混淆 | `search_text` 描述与参数说明明确「含 `\| ( ) [ ] \s \d \w \b` 等元字符时传 `regex: true`」；调用方**未显式传 `regex: false`**、字面量搜到 0 条、且 pattern 明显含正则结构时，自动按正则重跑一次并标注 `fallbackUsed` / `fallbackNote`；正则语法非法或被 ReDoS 护栏拒绝时安全降级为 0 条 | `src/tools.mjs` |
| 检索预算 | 默认预算按模式分层（`docs-and-source` 20 / `docs-only` 12），优先级为 `--max-rounds` > `AI_HELPER_MAX_ROUNDS` > 按模式默认值；`docs-and-source` 提示词增加「先查 `locales/`、`lang/`、`i18n/` 对齐界面真实名称、不要猜抽屉名或组件名」；`docs-only` 下 `find_docs` 文档文件数 ≤ 15 时提醒一次尽早收尾 | `src/qa.mjs` |
| docs-only 过滤假象 | `search_text` / `list_files` 在 docs-only 下因跳过非文档文件而使实际扫描的文档文件数为 0（或跳过了非文档文件）时，返回 `skippedNonDocScope: true`、`scannedDocFiles`、`skippedNonDocFiles` 与 `scopeNote` | `src/tools.mjs` |

单元测试：`test/tools.test.mjs` 12 条、`test/qa.test.mjs` 6 条，共 83 条全部通过（`npm run test:qa`）。

### 1.2 核对方法

与首次试点同一口径：对每条回答的每条引用，打开对应文件与行号区间阅读原文，分「准确支撑 / 行号存在但引偏 / 无法核实」三类；模型自己标注为推断或未标注但源码不支持的说法另记为「过度推断」。另外对正文里以反引号出现、但原型未生成链接的引用（basename 形式）单独打开原文核对，因为原型按设计不给 basename 生成链接。

---

## 2. before/after 对照表

「before」取自[首次试点报告](qa-pilot-2026-12-05.md) §2.1 与 §3.2 的表格数字，「after」取自本次 8 份记录。

| 题号 | 模式 | 轮数 | 工具调用 | 搜索 | 零结果搜索 | 耗时(s) | 强制收尾 | tokens |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ST-Q1 | docs-only | 6 → **5** | 10 → **7** | 4 → **2** | 3 → **1** | 103.3 → **55.9** | 否 → 否 | 7,940 → **6,658** |
| ST-Q1 | docs-and-source | 12 → 20 | 22 → 30 | 13 → 25 | 5 → **3** | 136.7 → 229.4 | 是 → 是 | 26,287 → 35,210 |
| ST-Q2 | docs-and-source | 12 → **15** | 20 → 30 | 15 → 15 | 8 → **3** | 167.8 → 241.3 | 是 → **否** | 16,272 → 32,516 |
| ST-Q3 | docs-only | 8 → **4** | 13 → **5** | 6 → **2** | 6 → **1** | 124.5 → **49.6** | 否 → 否 | 9,159 → **6,018** |
| ST-Q3 | docs-and-source | 12 → 12 | 22 → 22 | 13 → **10** | 7 → **1** | 141.5 → **130.2** | 是 → **否** | 28,106 → **23,546** |
| UK-Q1 | docs-and-source | 12 → **17** | 19 → 30 | 10 → 19 | 6 → **3** | 140.6 → 170.5 | 是 → **否** | 24,682 → 33,078 |
| UK-Q2 | docs-and-source | 12 → **11** | 18 → **16** | 13 → **8** | 8 → **0** | 123.3 → 127.6 | 是 → **否** | 14,998 → 21,332 |
| UK-Q4 | docs-and-source | 12 → **18** | 25 → 30 | 14 → 18 | 6 → **2** | 152.7 → 168.7 | 是 → **否** | 25,093 → 41,068 |

汇总（8 次运行）：

| 指标 | before | after |
| --- | --- | --- |
| 零结果搜索总数 | 49 | **14** |
| 强制收尾次数 | 6/8 | **1/8** |
| 平均轮数 | 10.8 | 12.8 |
| 平均工具调用 | 18.6 | 21.3 |
| 平均耗时 | 136.3 s | 146.7 s |
| 平均 tokens | 19,067 | 24,928 |

读法：零结果搜索从 49 次降到 14 次，强制收尾从 6 次降到 1 次，这是两项修复的直接效果。代价是 `docs-and-source` 的 token 与耗时上升（预算从 12 轮放宽到 20 轮，模型确实用掉了更多预算）；`docs-only` 两题则同时下降（轮数、调用、耗时、token 都减少），因为文档集很小时的早停提醒生效了。

### 2.1 检索假阴性的直接审计

对 8 份新记录里全部 99 次成功的 `search_text` 调用做回放审计（脚本 `.local/qa-logs/followup-audit.mjs`）：

| 指标 | 首次试点（189 次调用） | 本次（99 次调用） |
| --- | --- | --- |
| 返回 0 条的调用 | 111 | 14 |
| 含正则元字符但按字面量搜到 0 条 | 88 | — |
| 其中按正则重跑有命中（假阴性） | **69** | **1** |
| 自动正则回退命中（`fallbackUsed: 'regex'`） | 不适用 | 24 |
| 自动正则回退仍无命中（`fallbackUsed: 'regex-no-match'`） | 不适用 | 3 |
| docs-only 范围跳过提示（`skippedNonDocScope`） | 不适用 | 3 |

**残留假阴性 1 例**：UK-Q1 `docs-and-source` 第 10 轮 `search_text{pattern: "sendNotification\\("}`，未传 `regex`、字面量 0 条，按正则重跑可命中 10 处（`server/notification-providers/*.js`）。原因是这个 pattern 的转义括号 `\(` `\)` 不成对（只有左括号被转义），`looksLikeRegexPattern` 按设计不把它判为正则结构。影响有限：模型没有把它当作否定证据，随后改用其它写法查到了 `smtp.js` 的发送逻辑。

---

## 3. 逐题核对

### 3.1 ST-Q1 列出模型但发消息失败

- **docs-only：诚实回答，否定证据不再失效。** 5 轮收尾（before 6 轮），7 条引用全部准确（`README.md:1-3`、`README.md:5-9`、`Update-Instructions.txt:3-6`、`Update-Instructions.txt:64`、`SECURITY.md:1-3`、`SECURITY.md`、`README.md:8`）。它读了 3 个文档文件就作答，并在第三段明确区分「文档可证」与「需要现场证据」。**首次试点里「关键词搜索均无匹配」那句假阴性否定证据本次没有出现**——它这次改用 `regex: true` 搜索（`troubleshoot|error|fail|401|403|quota|rate limit|connection`），命中 4 条。
  - **残留问题**：最后一条搜索 `API|key|provider|模型`（`glob: "*.{md,txt}"`）返回 0 条，回答里没有把它当作「仓库里没有」的证据（正确做法），但也**没有说明原因**。核对后确认：这条搜索的 glob 在 JS 引擎下按字面量 `*.{md,txt}` 匹配，仓库里没有这种文件名的文件，所以扫了 0 个文件。这是 glob 写法（brace expansion）不被支持导致的**空范围**，与本次修的三类缺陷无关，属于新发现的独立问题（见 §5）。
- **docs-and-source：结论正确，但仍遗漏测试按钮。** 23 条引用逐条核对全部准确，核心结论与首次试点一致且更完整：
  - 列表走 `/api/backends/chat-completions/status`（`public/scripts/openai.js:4542`），保存到 `model_list`（`:4557`、`:2025-2027`）；生成走 `/api/backends/chat-completions/generate`（`:3148`），失败出口包括非 2xx（`:3156-3159`）、`data.error`/配额/审核（`:3193-3200`）、流内错误（`:3174`）。
  - 服务端侧 `/models` 地址拼接（`src/endpoints/backends/chat-completions.js:1913`、`:2072`）。
  - **新增价值**：`no_connection` 状态下静默不发送（`public/script.js:4387-4394`），以及 `pingServer()` 失败时直接 return（`:4334-4342`）——这是「列表能拉到但发不出去」之外的另一条可解释路径。
  - **仍遗漏**：首次试点核对时补上的「测试消息」按钮（`public/scripts/openai.js:6172` `testApiConnection`，按钮绑定在 `:6774`）与「跳过状态检查」开关（`public/index.html:3163-3164`）**本次仍未提到**。模型把 30 次工具预算用在了 `openai.js` 的列表/生成两条链路上（第 19 轮已触发 `BUDGET_EXCEEDED`），没有回到 UI 入口。这是「预算提高后仍遗漏」的实例，说明 20 轮不是充分条件。
  - **1 处引偏**：`public/scripts/slash-commands.js:6673` 与 `public/locales/zh-cn.json:3157` 支撑的论点是「存在只影响生成、不影响列表的告警」，原文是 VertexAI 区域未知时的 `Generation requests may fail.` 提示。行号与内容真实，但用它说明「生成与列表是两条独立链路」只是旁证，不是直接证据。判定为**引偏（弱支撑）**，不影响结论。
  - **6 条未核实引用**：均为 basename 形式（`openai.js:3156`、`script.js:4336` 等）与符号名（`data.error`）。核对后这些 basename 引用的行号与内容**全部真实**，只是原型按设计不给 basename 生成链接。

### 3.2 ST-Q2 上下文长度填 20 万

- **docs-and-source：E1 已修复，30 条引用全部准确，0 条未核实。** 这是本次修复效果最明确的一题。
  - **入口名修正**：回答称滑块在「**AI 响应配置**」里。核对：`public/index.html:70` 的 `#leftNavDrawerIcon` title 为 `AI Response Configuration`，`public/locales/zh-cn.json:7` 中文为「AI 响应配置」，`#left-nav-panel` 在 `public/index.html:72`；滑块 `#max_context` 在 `:290`，处在该抽屉内。**首次试点的 E1（说成隔壁的 `AI Response Formatting`）本次未复现**，且全程没有出现 `AI Response Formatting` / `AI 回复格式化` 字样。
  - **E2 未复现**：本次用 `public/locales/zh-cn.json:29`（`"context size(tokens)": "上下文长度 (Token)"`）解释滑块标签，正确；没有再用 `:3527` 的 `Context Length`（那是 `textgen-models.js:839` 的模型下拉标签）。
  - **新增价值**：区分了界面上两个同名「上下文长度 (Token)」——`#max_context`（`zh-cn.json:29`，Kobold/Horde/textgen/NovelAI 用）与 `#openai_max_context`（`zh-cn.json:74`，默认 `min=512 max=4095`，见 `public/index.html:640`）。首次试点没有指出这一点，而它正是新手最容易改错的地方。
  - 其余核对确认：解锁上限 `MAX_CONTEXT_UNLOCKED = 512 * 1024`（`power-user.js:84`）、解锁事件绑定（`:1860-1868`，首次试点自述未定位到）、`switchMaxContextSize`（`:1883-1895`）、滑块 `input` 立即写内存并 `saveSettingsDebounced()`（`script.js:11794-11800`、`:470`）、生成时实时读取（`:4560`）、超限裁剪（`:5107-5113`）、各后端分支（`:5929-5959`、`:5933-5954`）、NovelAI 预设覆盖（`nai-settings.js:181-182`）、OpenAI 侧按模型上限钳制（`openai.js:5701`、`:5705-5717`、`:5730-5742`）。
  - **诚实缺口**：它说明「服务端保存端点的具体实现本轮未能核实（工具调用次数已达上限，`src/endpoints/settings.js` 的 `/save` 处理未读）」。核对确认该文件共 382 行，`/save` 路由确实存在但本轮未读到行号。**这条缺口是真实的，且模型标注了原因**。
  - **1 处表述略强**：它说 `changeMainAPI()` 的 OpenAI 分支「同样显示 `#max_context_block`」（`script.js:7756-7804`）。核对：`:7796` 是 `'openai'` 分支的起点，`:7802` 确实是 `maxContextElem: $('#max_context_block')`，所以成立；但该分支同时带 `apiRanges: $('#range_block_openai')`（OpenAI 自己的滑块块），回答已在别处说明生效值是 `openai_max_context`，不构成错误。

### 3.3 ST-Q3 自动翻译回复

- **docs-only：E3 已修复。** 4 轮收尾（before 8 轮），7 条引用全部准确（`README.md:1-8`、`README.md:14`、`Update-Instructions.txt:3`、`Update-Instructions.txt:5-6`、`CONTRIBUTING.md:65-67`、`public/scripts/extensions/tts/readme.md:33`、`README.md:8`）。
  - **不再断言语言包无翻译字符串**。回答全文没有出现 `locales`、`语言包`、`没有翻译` 等说法，第三段明确写「翻译功能的具体开关位置、菜单名称……都在源码/前端文件里，本次按规则不能读源码，因此**不作断言**」。
  - 它还主动用了新字段：`search_text` 检索 `翻译|translation|translate` 在 **12 个文档类文件中 0 条命中**（`scannedDocFiles: 12`），并说明 `CONTRIBUTING.md:65-67`（贡献用英语）与 `tts/readme.md:33`（TTS 的 lang 参数）都与界面翻译无关。核对：这两处确实与聊天回复翻译无关，判断正确。**这是新返回值被正确使用的实例**。
  - **残留问题**：第一段仍给出「右上角扩展菜单里通常有一个带 Translation 字样的开关」这类通用猜测，标注为「未经本仓库文档核实」。首次试点里同样的猜测被标为「未证实」，本次标注方式一致，不算退步，但也说明 docs-only 无法给出门户级答案。
- **docs-and-source：正确，19 条引用全部准确。** 核对确认：
  - 入口：扩展抽屉图标 `fa-cubes`（`public/index.html:5752`），面板容器 `#translation_container`（`:5795`），折叠块标题 `Chat Translation`（`translate/index.html:4`，中文「聊天翻译」`zh-cn.json:2355`）。
  - 自动模式四选项（`index.html:8-14`，中文 `zh-cn.json:2356-2360`）、8 个提供商（`index.html:17-26`）、目标语言下拉（`index.html:40-41`，`zh-cn.json:2362`）。
  - 默认值 `target_language: 'en'` / `provider: 'google'` / `auto_mode: NONE`（`index.js:33-39`），语言表含 `'Chinese (Simplified)': 'zh-CN'`（`:55-56`），事件挂载（`:768-769`），写入 `extra.display_text` 保留 `mes`（`:197-218`），失败提示（`:481-484`）。
  - **新增价值**：明确指出「默认是关的、目标语言是英文，需要手动改成『仅翻译回复』+ 中文」，并说明下拉里的选项名是英文（`index.js:720-721` 用英文键名填充，核对确认）。首次试点只给了默认值，没有点出「默认关闭」这个新手最需要的结论。
  - 3 条未核实引用（`index.js:720`、`index.js:30`、`index.js:540`）均为 basename 形式。核对：`index.js:720-721` 确实是填充下拉框的循环，行号真实。

### 3.4 UK-Q1 邮件通知怎么配

- **docs-and-source：Test 按钮已补上，27 条链接全部准确。** 首次试点自述「未核实弹窗里是否有 Test 按钮」，本次明确给出：`src/components/NotificationDialog.vue:144-150`（按钮 `@click="test"`，标签 `$t("Test")`，中文「测试」`src/lang/zh-CN.json:141`）与 `:482-484`（`testNotification` 事件）。
  - 其余核对确认：SMTP 字段与校验（`SMTP.vue:4-5`、`:10-21`、`:326-328`）、发送逻辑（`server/notification-providers/smtp.js:14-19`、`:51-56`、`:71-89`、`:92-102`）、通知必须挂到监控项（`server/model/monitor.js:1531-1536`）、重要状态变化才发（`:966-975`）、`resendInterval` 默认 0（`EditMonitor.vue:3318`）、中文标签（`zh-CN.json:87-88`、`:101-103`、`:139`、`:229-237`）。
  - **13 条未核实引用**：其中 10 条是 basename 形式的 `SMTP.vue:23-33`、`:37-41`、`:46-55`、`:59-75`、`:78-95`、`:99-121`、`:126-146`、`:150-168`、`:171-184`、`:211`。逐条打开核对，**行号与内容全部准确**（端口 0–65535 必填、安全性两选项、忽略 TLS 错误、非 TLS 才有禁用 STARTTLS、用户名/密码、发信人/收信人、抄送/密送、自定义标题/正文、HTML 正文开关、DKIM 高级项）。这说明原型拒绝 basename 链接的策略让 10 条真实引用拿不到可点击链接，是覆盖率上的实质损失，不是准确性问题。
  - **残留问题**：首次试点的 E6（「保存失败则分组与关联都不会写入」）本次未涉及（该题未走到状态页保存路径），无法判断是否修复。
  - **注册键仍未给出**：首次试点自述未核实「SMTP 的注册键」，本次回答也没有给出 `src/components/notifications/index.js:185` 的 `smtp` 键。模型直接读了 `SMTP.vue` 而没有反查注册表，属于检索路径选择问题。

### 3.5 UK-Q2 重试次数与心跳间隔

- **docs-and-source：E7 已修复，20 条引用全部准确。** 11 轮收尾（before 12 轮强制收尾），**8 次搜索全部有命中（零结果 0 次）**。
  - **不再出现「`en.json` 未出现 `Max Retries` / `retries`」的假阴性结论**。本次它直接检索 `src/lang/zh-CN.json`，拿到中文标签「心跳间隔 / 重试次数 / 心跳重试间隔」（`zh-CN.json:89-92`）与 `retriesDescription`（`:7`），全文没有出现 `en.json`、`Max Retries`、`Maximum Retries`。**E7 未复现。**
  - 核对确认：默认值 `interval: 60` / `retryInterval: 60` / `resendInterval: 0` / `maxretries: 0`（`EditMonitor.vue:3315-3319`）、界面输入（`:1576-1616`、`:1618-1636`、`:1597-1599`）、重试判定（`server/model/monitor.js:951-960`）、PENDING 用 `retryInterval`（`:1040-1043`）、重要状态判定（`:1425-1447`）、重复发送（`:994-1006`）。
  - **新增价值（首次试点核对时补上、模型未提的三条，本次全部答到）**：最小间隔提示（`EditMonitor.vue:1597-1599` + `zh-CN.json:1295`）、默认超时 = 间隔 × 0.8（`monitor.js:470-472`）、下次心跳按 `Math.max(1, beatInterval*1000 - elapsed)` 调度（`:1079-1086`）。还额外答出「服务重启后从上次的 `retries` 继续计数」（`:449-453`）。
  - **报警时间公式仍标注为推算**：「报警时间 ≈ 第一次失败后 N × 心跳重试间隔」，并说明「再加每次检测本身的耗时/超时」。首次试点也标注为推算，本次标注方式一致。核对：源码里确实没有这句话，公式是从 `:951-960` 与 `:1040-1043` 的逻辑推出的，标注正确。
  - 2 条未核实引用（`this.interval`、`bean.status`）为符号名，核对后对应 `monitor.js:432` 与 `:461`，真实。

### 3.6 UK-Q4 监控项一直红但浏览器能打开

- **docs-and-source：心跳文案位置已补上，31 条引用全部准确。** 首次试点自述「前端由哪个组件把心跳渲染成红色、错误文案展示位置未核实」，本次明确给出：`src/pages/Details.vue:354-365`（心跳表格三列「状态 / 时间 / 消息」，`:365` 直接显示 `{{ beat.msg }}`，中文标签 `zh-CN.json:69`「消息」、`:159`「心跳」）与 `src/components/HeartbeatBar.vue:411`（色条浮层拼 `时间 - beat.msg`）。核对：两处行号与内容完全准确。
  - 其余核对确认：服务端探测（`monitor.js:461` 预设 DOWN、`:686-687` 成功才 UP）、超时文案（`:919-924`）、重试（`:953-959`）、状态码判定（`:576-578` + `server/util-server.js:559-585`，默认 `["200-299"]` 见 `EditMonitor.vue:3297`）、关键字（`:696-712`）、Upside Down（`:910-915`）、出口路径（`:518-524`、`:526-532`、`:594-607`）、默认超时（`:470-472`、`:566`）、保存错误响应（`:926-928` + `EditMonitor.vue:3329`）、不完整响应改写（`:1201-1206`）。
  - **新增价值**：给出了「先看红色心跳的『消息』列原文」这一条最直接的自查步骤，并把消息格式与成因对应起来（例如 `404 - Not Found` 说明连通但状态码不被接受，`monitor.js:656`）。首次试点只建议用户去看，没有说明看哪里。
  - **1 处引偏**：`README.md:113` 与 `README.md:166-171` 支撑的论点是「反向代理等进阶安装看 Wiki；求助渠道为 GitHub Issues 与 r/UptimeKuma」。核对：`:113` 是安装 Wiki 链接、`:166-171` 是求助渠道列表，行号与内容真实，但它与「监控项为什么红」没有直接关系，属于补充信息。判定为**引偏（弱支撑）**，不影响结论。
  - 1 条未核实引用 `error.message` 为符号名。

---

## 4. 修复效果汇总

| 首次试点的问题 | 本次结果 | 依据 |
| --- | --- | --- |
| E1 ST-Q2 把滑块入口说成 `AI Response Formatting` | **已修复** | 回答称「AI 响应配置」，与 `index.html:70` / `zh-cn.json:7` 一致；全文无 `AI Response Formatting` |
| E2 ST-Q2 用错中文标签键 | **未复现** | 用 `zh-cn.json:29` 的 `context size(tokens)`，正确 |
| E3 ST-Q3 docs-only 断言语言包无翻译字符串 | **已修复** | 全文无 `locales` / `语言包` 说法；明确「不作断言」；并用 `scannedDocFiles: 12` 说明扫描范围 |
| E7 UK-Q2 假阴性称 `en.json` 无 `retries` | **已修复** | 8 次搜索零结果 0 次；全文无 `en.json` / `Max Retries` 否定结论 |
| 字面量/正则假阴性 69/189 | **降到 1/99** | 回放审计；残留 1 例为转义括号不成对 |
| docs-and-source 全部触顶 | **6/6 → 1/6** | 仅 ST-Q1 仍触顶（20 轮）；其余 5 题在 11～18 轮自然收尾 |
| UK-Q1 的 Test 按钮遗漏 | **已补上** | `NotificationDialog.vue:144-150`、`:482-484` |
| UK-Q4 的心跳文案位置遗漏 | **已补上** | `Details.vue:354-365`、`HeartbeatBar.vue:411` |
| ST-Q1 的「测试消息」按钮与「跳过状态检查」遗漏 | **仍遗漏** | 20 轮预算用尽仍未回到 UI 入口 |
| ST-Q2 的解锁事件绑定未定位 | **已补上** | `power-user.js:1860-1868` |

## 5. 仍存在的问题（如实记录）

1. **工具调用上限（30 次）成为新的硬约束。** 6 次 `docs-and-source` 运行里有 4 次用满 30 次工具调用并触发 `BUDGET_EXCEEDED`（ST-Q1、ST-Q2、UK-Q1、UK-Q4 各 2 次被拒的调用）。轮数上限从 12 提到 20 之后，瓶颈从「轮数」转移到了「工具调用次数」：ST-Q2 在第 15 轮、UK-Q1 在第 17 轮、UK-Q4 在第 18 轮就已用完 30 次调用。**这说明只调轮数不够，下一步需要按模式一并调整 `maxToolCalls`。** 本次未改这一点，因为它不在任务规格范围内。
2. **ST-Q1 的「测试消息」按钮仍被遗漏。** 预算提高后模型把 30 次调用集中在 `openai.js` 的两条链路上，没有回到 UI 入口验证。这条正是 README 里承诺引导用户去做的动作。
3. **basename 引用让真实引用拿不到链接。** 本次 8 次运行共 29 条未核实引用，全部是 `NOT_FOUND`，分四类：
   - **basename 形式 22 条**：UK-Q1 的 13 条（`SMTP.vue` 10 条、`smtp.js` 2 条、`monitor.js` 1 条）、ST-Q1 的 5 条（`openai.js` 3 条、`script.js` 2 条）、ST-Q3 的 3 条 `index.js`、ST-Q1 docs-only 的 1 条 `secrets.json`。
   - **符号名 4 条**：`data.error`（ST-Q1）、`this.interval` 与 `bean.status`（UK-Q2）、`error.message`（UK-Q4）。
   - **网址 2 条**：`docs.sillytavern.app`（两次 docs-only）。
   - **裸文件名 1 条**：`settings.json`（ST-Q1 docs-only）。核对：该文件在仓库根目录不存在（`.gitignore:38` 忽略 `secrets.json`、`:31` 忽略 `public/settings.json`），模型引用的是用户本机才会有的文件，**这条未核实是对的**。

   逐条打开核对后，**basename 与符号名引用的行号与内容全部真实**（UK-Q1 的 10 条 `SMTP.vue` 范围已逐行核对：端口 0–65535 必填、安全性两选项、忽略 TLS 错误、非 TLS 才有禁用 STARTTLS、用户名/密码、发信人/收信人、抄送/密送、自定义标题/正文、HTML 正文开关、DKIM 高级项）。但原型按设计不给它们生成链接。这是引用抽取策略的覆盖率问题，与本次修的三类缺陷无关。
4. **glob 不支持 brace expansion。** ST-Q1 docs-only 的 `search_text{pattern: "API|key|provider|模型", glob: "*.{md,txt}"}` 在 JS 引擎下按字面量匹配 `*.{md,txt}`，扫了 0 个文件、返回 0 条，返回值里没有「范围为空」的说明。首次试点 §4.1 曾排除过 glob 问题（当时测的是 `*.{js,vue,ts}` 之外的写法），这次是**新发现的独立缺陷**：brace expansion 在两个引擎里语义不一致，且空范围没有提示。
5. **残留假阴性 1 例**（`sendNotification\(`，转义括号不成对）。影响有限，但说明 `looksLikeRegexPattern` 对转义括号只认成对写法会漏掉一部分模型写法。
6. **`docs-only` 仍无法给出门户级答案。** 两道 docs-only 题都只答到「文档不覆盖 + 通用指引 + 脱敏采集」，ST-Q3 仍给出「扩展菜单里通常有 Translation 开关」这类猜测（已标注未证实）。这是模式的固有边界，不是本次修复能解决的。
7. **本次未重跑的题目不作结论。** ST-Q4、ST-Q5、UK-Q3 及 3 道 docs-only 题本次没有重跑，首次试点里与它们相关的 E4、E5、E8、E9、E10 是否改善**未知**。

## 6. 本次未做的事

- 未做真实新手试用，未记录任何用户反馈。
- 未修改 `experiments/sillytavern/`、`docs/decisions.md`、`docs/research/st-chatu8.md`，未勾销 `docs/roadmap.md` 中的任何里程碑。
- 未在第三个仓库上复查。
- 未调整 `maxToolCalls`（第 5 条第 1 点），未修 glob brace expansion（第 5 条第 4 点）。
- 未改动 `.env` 的最终状态：复测期间临时注释了 `AI_HELPER_MAX_ROUNDS=12` 以让按模式分层默认值生效，复测结束后已恢复原值。

---

## 附：核对依据与复现

- 本次运行记录：`.local/qa-runs/2026-12-05T05-36-53-422Z.json`、`05-40-49-612Z`、`05-44-51-123Z`、`05-45-40-839Z`、`05-47-51-213Z`、`05-50-41-804Z`、`05-52-49-690Z`、`05-55-38-604Z`（8 份，均已被 `.gitignore` 忽略）。
- 复现命令：
  ```sh
  # 复测期间需让按模式分层默认值生效：不要设置 AI_HELPER_MAX_ROUNDS
  npm run qa:ask -- --repo .local/lab/SillyTavern --mode docs-only --save --question "<问题>"
  npm run qa:ask -- --repo .local/lab/SillyTavern --mode docs-and-source --save --question "<问题>"
  npm run qa:ask -- --repo .local/repos/louislam__uptime-kuma@2.5.9 --mode docs-and-source --save --question "<问题>"
  ```
- 核对脚本（均在 `.local/qa-logs/`，已被 `.gitignore` 忽略）：`followup-questions.tsv`（题目）、`run-followup.sh`（逐条运行并归档）、`followup-audit.mjs`（检索行为与残留假阴性审计）、`show.mjs`（查看记录）、`verify.mjs`（打印被引用行的原文）。
- 报告中的所有数字均来自上述记录与脚本输出；未使用任何未脱敏的日志、密钥或聊天内容。
