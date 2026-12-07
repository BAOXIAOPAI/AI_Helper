// H05 受控生成：只把隔离后的业务实现片段（带原始行号）和样本问题发给模型，
// 不提供任何检索工具、不提供完整仓库、不提供外部资料。
// 通用实现：样本、切片关键词、区段名都来自外部 JSON，本文件不含项目专属内容。
import fs from 'node:fs';
import path from 'node:path';
import { H05Error } from './errors.mjs';
import { renderLines, sectionExcerpt, sliceByTerms, verifyEvidence } from './isolate.mjs';
import { chatCompletionsUrl, loadDotEnv, readConfig, redactSecrets } from '../qa.mjs';

export const DEFAULT_RUN_OPTIONS = Object.freeze({
  // 单次请求的片段预算（行）。超过时只保留关键词命中处附近的窗口。
  maxLinesPerSample: 260,
  context: 6,
  sectionMaxLines: 180,
  sectionContext: 14,
  // 界面控件片段：每个来源的预算与上下文，单独于实现片段计算。
  maxHtmlLinesPerSource: 60,
  htmlContext: 4,
  temperature: 0,
  timeoutMs: 180_000,
  maxOutputTokens: 3200,
});

const FIELD_SYSTEM_PROMPT = [
  '你是一个只读分析员。下面给你的是某个软件「隔离后的业务实现源码片段」，每行前缀 `L<原始行号>:` 是该行在原文件里的行号。',
  '你只能依据这些片段回答。没有文档、没有作者说明、没有互联网，也没有完整仓库。',
  '',
  '任务：为一个配置字段生成「字段说明」。必须区分两类内容：',
  '- provable：片段能直接证明的事实（默认值、取值范围、被谁读取、读到什么条件分支、保存/生效时机）。',
  '- needsExternal：单凭片段无法证明、需要外部经验或用户现场证据才能回答的部分（例如用户当前填的值、某外部服务的实际行为、社区惯例）。',
  '',
  '硬性要求：',
  '- 每条 provable 断言都要给 evidence：片段里真实出现的行号，写成 `L123` 或 `L123-130`。',
  '- 只能引用下面片段里出现过的行号。你没有看到的行号一律不许写；片段之外的代码你不知道，就放进 unverified，不要凭函数名推测它在别处怎么用。',
  '- 最多给 5 条 evidence，挑最能证明结论的；每条 claim 不超过 30 字。',
  '- constraints、effect 各最多 4 条，每条不超过 40 字；needsExternal、unverified 各最多 3 条，每条不超过 40 字。',
  '- 宁可少写，也不要为了凑满条数重复同一件事。',
  '- 看不出默认值、取值范围或生效时机就直说「片段中未出现」，不要猜。',
  '- 不要建议用户执行写操作；不要编造界面位置。',
  '- 只输出 JSON，不要输出思考过程。',
  '',
  '只输出一个 JSON 对象，不要加任何解释文字，结构如下：',
  '{',
  '  "meaning": "这个字段是做什么的（一句话）",',
  '  "defaultValue": "默认值；片段中没有就写 null",',
  '  "constraints": ["取值范围/类型/约束；没有就空数组"],',
  '  "effect": ["什么时候读取、读取后影响什么；没有就空数组"],',
  '  "evidence": [{"line": "L123", "claim": "这一行证明了什么"}],',
  '  "needsExternal": ["需要外部经验或现场证据才能确定的事"],',
  '  "unverified": ["你没能在片段里核实、但也不敢断言不存在的事"]',
  '}',
].join('\n');

const TROUBLE_SYSTEM_PROMPT = [
  '你是一个只读分析员。下面给你的是某个软件「隔离后的业务实现源码片段」，每行前缀 `L<原始行号>:` 是该行在原文件里的行号。',
  '你只能依据这些片段回答。没有文档、没有作者说明、没有互联网，也没有完整仓库。',
  '',
  '任务：针对用户描述的故障现象，生成「排障要点」。必须分成三类：',
  '- provableCauses：片段能直接证明的可能原因（某个条件分支、某个校验、某段错误处理）。',
  '- needsExternal：单凭实现无法判断、需要外部经验或用户现场证据的原因。',
  '- checks：用户可以在自己机器上做的只读检查（看哪个设置项、贴哪段已脱敏的报错）。不要让用户执行写操作或重启服务。',
  '',
  '硬性要求：',
  '- 每条 provableCauses 都要给 evidence：片段里真实出现的行号，写成 `L123` 或 `L123-130`。',
  '- 只能引用下面片段里出现过的行号。你没有看到的行号一律不许写；片段之外的代码你不知道，就放进 unverified。',
  '- 最多给 4 条 provableCauses；每条 cause 不超过 30 字，why 不超过 40 字。',
  '- needsExternal 最多 3 条，checks 最多 3 条，unverified 最多 3 条，每条不超过 40 字。',
  '- 宁可少写，也不要为了凑满条数重复同一件事。',
  '- 不要把推测写成结论；无法从片段证明的一律放进 needsExternal。',
  '- 不要编造错误文案；引用文案时必须是片段里出现的。',
  '- 只输出 JSON，不要输出思考过程。',
  '',
  '只输出一个 JSON 对象，不要加任何解释文字，结构如下：',
  '{',
  '  "provableCauses": [{"cause": "原因", "evidence": "L123-130", "why": "这段实现为什么会导致该现象"}],',
  '  "needsExternal": [{"cause": "原因", "missingEvidence": "要判断它还需要什么现场证据"}],',
  '  "checks": [{"action": "只读检查", "expect": "看到什么说明什么"}],',
  '  "unverified": ["你没能在片段里核实的事"]',
  '}',
].join('\n');

const UI_ACTION_SYSTEM_PROMPT = [
  '你是一个只读分析员。下面给你的是某个软件「隔离后的业务实现源码片段」与「隔离后的界面控件片段」，每行前缀 `L<原始行号>:` 是该行在原文件里的行号。',
  '你只能依据这些片段回答。没有文档、没有作者说明、没有互联网，也没有完整仓库。',
  '',
  '任务：为一个界面动作生成「可定位的界面动作」说明。用户要能照着在你的机器上找到这个入口，并知道点了以后会发生什么。',
  '',
  '硬性要求：',
  '- trigger：用户从哪里触发（哪个设置页签/哪个按钮/哪个快捷键）。必须给出界面上的定位线索（控件的 id / name / data-* 属性或所在容器），不要只写「点击按钮」。',
  '- handler：实现里由哪段事件处理接管（绑定在哪、监听什么事件）。',
  '- effect：实际效果（改了哪个状态、调用了什么、界面怎么变）。',
  '- sideEffects：是否有外部请求或写入副作用（例如发网络请求、写本地文件、改别的设置）。没有就写「无」。',
  '- 每条断言都要给 evidence：片段里真实出现的行号，写成 `L123` 或 `L123-130`。',
  '- 界面控件片段的行号必须带来源名，写成 `<来源>#L123`。来源名只能照抄片段里标明的那个，不要自造。',
  '- 只能引用下面片段里出现过的行号。你没有看到的行号一律不许写；片段之外的代码你不知道，就放进 unverified，不要凭函数名推测它在别处怎么用。',
  '- 最多给 6 条 evidence，挑最能证明结论的；每条 claim 不超过 30 字。',
  '- trigger / handler / effect 各最多 4 条，每条不超过 40 字；sideEffects 最多 3 条；needsExternal、unverified 各最多 3 条，每条不超过 40 字。',
  '- 宁可少写，也不要为了凑满条数重复同一件事。',
  '- 找不到事件处理就直说「片段中未出现」，不要猜。',
  '- 不要建议用户执行写操作；不要编造界面上不存在的入口。',
  '- 只输出 JSON，不要输出思考过程。',
  '',
  '只输出一个 JSON 对象，不要加任何解释文字，结构如下：',
  '{',
  '  "trigger": ["用户从哪里触发，带界面定位线索"],',
  '  "handler": ["哪段事件处理接管，监听什么事件"],',
  '  "effect": ["实际效果"],',
  '  "sideEffects": ["外部请求或写入副作用；没有就写「无」"],',
  '  "evidence": [{"line": "L123", "claim": "这一行证明了什么"}],',
  '  "needsExternal": ["需要外部经验或现场证据才能确定的事"],',
  '  "unverified": ["你没能在片段里核实、但也不敢断言不存在的事"]',
  '}',
].join('\n');

const CONFIG_IO_SYSTEM_PROMPT = [
  '你是一个只读分析员。下面给你的是某个软件「隔离后的业务实现源码片段」，每行前缀 `L<原始行号>:` 是该行在原文件里的行号。',
  '你只能依据这些片段回答。没有文档、没有作者说明、没有互联网，也没有完整仓库。',
  '',
  '任务：为一个设置项生成「设置的读写入口」说明。必须区分四件事：',
  '- storage：实际存在哪里（本地文件路径 / 浏览器存储 / 服务端接口 / 数据库），以及用的是哪个键名。',
  '- read：哪里读取、默认值是什么、读不到时怎么回退。',
  '- write：哪里写入、写入前做哪些校验约束（类型、范围、枚举、长度）。',
  '- boundary：权限与脱敏边界（谁能读、是否会把值回传给外部、是否有掩码或截断、是否可能泄露凭据）。',
  '',
  '硬性要求：',
  '- 每条断言都要给 evidence：片段里真实出现的行号，写成 `L123` 或 `L123-130`。',
  '- 只能引用下面片段里出现过的行号。你没有看到的行号一律不许写；片段之外的代码你不知道，就放进 unverified，不要凭函数名推测它在别处怎么用。',
  '- 最多给 6 条 evidence，挑最能证明结论的；每条 claim 不超过 30 字。',
  '- storage / read / write / boundary 各最多 4 条，每条不超过 40 字；needsExternal、unverified 各最多 3 条，每条不超过 40 字。',
  '- 宁可少写，也不要为了凑满条数重复同一件事。',
  '- 看不出存储位置、默认值或校验约束就直说「片段中未出现」，不要猜。',
  '- 不要建议用户执行写操作；不要编造路径或键名。',
  '- 只输出 JSON，不要输出思考过程。',
  '',
  '只输出一个 JSON 对象，不要加任何解释文字，结构如下：',
  '{',
  '  "storage": ["实际存储路径与键名"],',
  '  "read": ["读取位置与默认值/回退"],',
  '  "write": ["写入入口与校验约束"],',
  '  "boundary": ["权限与脱敏边界"],',
  '  "evidence": [{"line": "L123", "claim": "这一行证明了什么"}],',
  '  "needsExternal": ["需要外部经验或现场证据才能确定的事"],',
  '  "unverified": ["你没能在片段里核实、但也不敢断言不存在的事"]',
  '}',
].join('\n');

/** 样本类型 → 系统提示词。kind 与 samples.json 里的分组名一一对应。 */
export const SYSTEM_PROMPTS = Object.freeze({
  field: FIELD_SYSTEM_PROMPT,
  troubleshooting: TROUBLE_SYSTEM_PROMPT,
  ui_action: UI_ACTION_SYSTEM_PROMPT,
  config_io: CONFIG_IO_SYSTEM_PROMPT,
});

export const SAMPLE_KINDS = Object.freeze(Object.keys(SYSTEM_PROMPTS));

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null) return [];
  return [value];
}

/**
 * 采集一个样本的证据片段：先按区段取，再按关键词取，去重并按行号排序。
 * samples 可以带 htmlSources（隔离后的 HTML 模板路径）：命中行按 `<来源>#L<行号>` 计入，
 * 同一来源内的行号不与其他来源混用。
 */
export function collectExcerpts(isolated, sample, options = {}) {
  const opts = { ...DEFAULT_RUN_OPTIONS, ...options };
  const budget = opts.maxLinesPerSample;
  const picked = new Map();
  const sources = [];

  for (const name of asArray(sample.sections)) {
    let excerpt;
    try {
      excerpt = sectionExcerpt(isolated, name, {
        terms: [...asArray(sample.terms), ...asArray(sample.sectionTerms?.[name])],
        maxLines: opts.sectionMaxLines,
        context: opts.sectionContext,
      });
    } catch (err) {
      if (err instanceof H05Error && err.code === 'SECTION_NOT_FOUND') continue;
      throw err;
    }
    for (const line of excerpt.lines) picked.set(line.n, line);
    sources.push({ kind: 'section', name, lines: excerpt.lines.length, of: excerpt.total, truncated: excerpt.truncated });
  }

  if (asArray(sample.terms).length > 0) {
    const remaining = Math.max(0, budget - picked.size);
    const sliced = sliceByTerms(isolated, sample.terms, { context: opts.context, maxLines: remaining || 1 });
    // 关键词切片排在区段之后：只剩预算不够时才用得上，避免同一行重复发送。
    for (const line of sliced.lines) picked.set(line.n, line);
    sources.push({ kind: 'terms', terms: asArray(sample.terms), hits: sliced.hits, lines: sliced.lines.length, truncated: sliced.truncated });
  }

  let lines = [...picked.values()].sort((a, b) => a.n - b.n);
  let truncated = false;
  if (lines.length > budget) {
    truncated = true;
    // 超预算时保留关键词命中行及其上下文，丢弃与关键词无关的区段行。
    const terms = asArray(sample.terms).map((term) => String(term).toLowerCase());
    const relevant = sliceByTerms({ lines }, terms, { context: opts.context, maxLines: budget });
    lines = relevant.lines.length > 0 ? relevant.lines : lines.slice(0, budget);
  }

  // 界面控件片段：单独记账，行号不与实现文件混用。
  const htmlBlocks = [];
  for (const html of asArray(sample.htmlSources)) {
    const htmlTerms = [...asArray(sample.htmlTerms), ...asArray(sample.terms)];
    const sliced = sliceByTerms(html, htmlTerms, { context: opts.htmlContext, maxLines: opts.maxHtmlLinesPerSource });
    if (sliced.lines.length === 0) continue;
    // 带上完整隔离对象：核实阶段要靠它的 strippedRanges 分辨「引用了被剥离的作者解释」。
    htmlBlocks.push({ source: html.source, lines: sliced.lines, hits: sliced.hits, truncated: sliced.truncated, isolated: html });
    sources.push({
      kind: 'html',
      name: html.source,
      hits: sliced.hits,
      lines: sliced.lines.length,
      truncated: sliced.truncated,
    });
  }

  return { lines, htmlBlocks, sources, truncated };
}

export function buildFieldMessages(sample, excerpts, options = {}) {
  const body = renderLines(excerpts.lines, { maxLineLength: options.maxLineLength ?? 600 });
  return [
    { role: 'system', content: FIELD_SYSTEM_PROMPT },
    {
      role: 'user',
      content: [
        `字段标识（代码里的键名）：${sample.key}`,
        `用户会这样问：${sample.question}`,
        '',
        '隔离后的实现片段：',
        body,
      ].join('\n'),
    },
  ];
}

/** 把界面控件片段渲染成 `来源#L<行号>: <内容>`，与实现片段的行号空间明确区分。 */
export function renderHtmlBlocks(htmlBlocks, options = {}) {
  return asArray(htmlBlocks)
    .map((block) => {
      // 来源名要在片段里显式写出来：模型猜不出叫什么就会自己编一个（实测出现过 `<main>`），
      // 核实阶段按来源名找不到对应文件，引用就全判为 UNKNOWN_SOURCE。
      const header = `<!-- 来源：${block.source}（引用本段时写成 ${block.source}#L<行号>） -->`;
      const body = renderLines(block.lines, { maxLineLength: options.maxLineLength ?? 600 });
      return `${header}\n${body}`;
    })
    .join('\n\n');
}

/**
 * 证据引用统一成 `<来源>#L<行号>` 形式。
 * 实现文件是默认来源，引用写作 `L123`；界面控件片段写作 `<来源名>#L123`。
 */
export function parseEvidenceRef(ref) {
  if (typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  const match = /^(?:([^#\s]+)#)?L(\d{1,7})(?:\s*-\s*L?(\d{1,7}))?$/.exec(trimmed);
  if (!match) return null;
  const start = Number(match[2]);
  const end = match[3] ? Number(match[3]) : start;
  if (end < start) return null;
  return { source: match[1] ?? null, start, end };
}

export function buildUiActionMessages(sample, excerpts, options = {}) {
  const body = renderLines(excerpts.lines, { maxLineLength: options.maxLineLength ?? 600 });
  const html = renderHtmlBlocks(excerpts.htmlBlocks, options);
  const sourceNames = asArray(excerpts.htmlBlocks).map((block) => block.source);
  return [
    { role: 'system', content: UI_ACTION_SYSTEM_PROMPT },
    {
      role: 'user',
      content: [
        `界面动作：${sample.action}`,
        sample.question ? `用户会这样问：${sample.question}` : null,
        '',
        '隔离后的实现片段：',
        body,
        html
          ? [
            '',
            `隔离后的界面控件片段。引用这些行时必须带上来源名，写成 \`<来源>#L<行号>\`；本次可用的来源名只有：${sourceNames.join('、')}。`,
            '不要自造来源名（例如 <main>、main、#main 都不合法）。',
            html,
          ].join('\n')
          : null,
      ]
        .filter((line) => line !== null)
        .join('\n'),
    },
  ];
}

export function buildConfigIoMessages(sample, excerpts, options = {}) {
  const body = renderLines(excerpts.lines, { maxLineLength: options.maxLineLength ?? 600 });
  return [
    { role: 'system', content: CONFIG_IO_SYSTEM_PROMPT },
    {
      role: 'user',
      content: [
        `设置项标识（代码里的键名）：${sample.key}`,
        `用户会这样问：${sample.question}`,
        '',
        '隔离后的实现片段：',
        body,
      ].join('\n'),
    },
  ];
}

/** 按样本类型选消息构造器；未知类型抛 INVALID_KIND。 */
export function buildMessages(kind, sample, excerpts, options = {}) {
  switch (kind) {
    case 'field':
      return buildFieldMessages(sample, excerpts, options);
    case 'troubleshooting':
      return buildTroubleshootingMessages(sample, excerpts, options);
    case 'ui_action':
      return buildUiActionMessages(sample, excerpts, options);
    case 'config_io':
      return buildConfigIoMessages(sample, excerpts, options);
    default:
      throw new H05Error('INVALID_KIND', `未知样本类型：${kind}`);
  }
}

export function buildTroubleshootingMessages(sample, excerpts, options = {}) {
  const body = renderLines(excerpts.lines, { maxLineLength: options.maxLineLength ?? 600 });
  return [
    { role: 'system', content: TROUBLE_SYSTEM_PROMPT },
    {
      role: 'user',
      content: [
        `用户描述的故障现象：${sample.symptom}`,
        sample.context ? `用户补充的环境信息：${sample.context}` : null,
        '',
        '隔离后的实现片段：',
        body,
      ]
        .filter((line) => line !== null)
        .join('\n'),
    },
  ];
}

/** 从模型回复里取出 JSON 对象；容忍围栏代码块与前后多余文字。解析失败如实返回 null。 */
export function parseModelJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  const candidates = [];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence) candidates.push(fence[1].trim());
  candidates.push(trimmed);
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // 换下一个候选。
    }
  }
  return null;
}

/** 收集一段文本里出现的所有 `<来源>#L<行号>` / `L<行号>` 引用。 */
function refsInText(text, refs) {
  if (typeof text !== 'string') return;
  for (const match of text.matchAll(/(?:[\w.@/-]+#)?\bL(\d{1,7})(?:-\d{1,7})?\b/g)) refs.push(match[0]);
}

/** 收集一段文本里出现的所有 `<来源>#L<行号>` 引用（界面控件片段专用，来源名必填）。 */
function htmlRefsInText(text, refs) {
  if (typeof text !== 'string') return;
  for (const match of text.matchAll(/([\w.@/-]+)#L(\d{1,7})(?:-\d{1,7})?\b/g)) refs.push(match[0]);
}

/**
 * 从解析后的 JSON 里取出证据引用。
 * 各类型的断言字段名不同，但都遵循「evidence 数组 + 若干断言字符串数组」的形状，
 * 这里按类型逐一展开，避免用正则扫全文把无关数字当成行号。
 */
function collectEvidenceRefs(kind, data) {
  const refs = [];
  if (!data || typeof data !== 'object') return refs;

  if (kind === 'field') {
    for (const item of asArray(data.evidence)) {
      if (typeof item === 'string') refs.push(item);
      else if (item && typeof item.line === 'string') refs.push(item.line);
    }
    for (const key of ['defaultValue', 'meaning']) refsInText(data[key], refs);
    for (const item of [...asArray(data.constraints), ...asArray(data.effect)]) refsInText(item, refs);
  } else if (kind === 'troubleshooting') {
    for (const item of asArray(data.provableCauses)) {
      if (typeof item === 'string') refsInText(item, refs);
      else if (item) {
        if (typeof item.evidence === 'string') refs.push(item.evidence);
        refsInText(item.why, refs);
      }
    }
  } else if (kind === 'ui_action') {
    for (const item of asArray(data.evidence)) {
      if (typeof item === 'string') refs.push(item);
      else if (item && typeof item.line === 'string') refs.push(item.line);
    }
    // trigger / handler / effect 是实现侧断言；sideEffects 可能指向控件片段。
    for (const key of ['trigger', 'handler', 'effect']) {
      for (const item of asArray(data[key])) {
        refsInText(item, refs);
        htmlRefsInText(item, refs);
      }
    }
    for (const item of asArray(data.sideEffects)) {
      refsInText(item, refs);
      htmlRefsInText(item, refs);
    }
  } else if (kind === 'config_io') {
    for (const item of asArray(data.evidence)) {
      if (typeof item === 'string') refs.push(item);
      else if (item && typeof item.line === 'string') refs.push(item.line);
    }
    for (const key of ['storage', 'read', 'write', 'boundary']) {
      for (const item of asArray(data[key])) refsInText(item, refs);
    }
  }
  return [...new Set(refs)];
}

/**
 * 按来源核实证据引用。实现文件用 verifyEvidence（隔离输入 + shown）；
 * 界面控件片段各自用对应来源的隔离对象核实，来源名不认识或格式不对都判为不通过。
 *
 * 裸 `L<行号>` 在同时给了控件片段时是有歧义的：它既可能指实现文件，也可能指某个 HTML 模板。
 * 早期实现一律按实现文件核实，于是「模型想引 image-cache.html 的第 5 行」被静默判成
 * 「实现文件第 5 行（被剥离的注释）」——错误原因报成 STRIPPED，掩盖了真实的来源遗漏。
 * 这里如实处理：裸引用在多个来源里都存在时，先按实现文件核实；不通过再逐个控件来源试，
 * 并在结果里标 `resolvedSource`，让统计能区分「真错」与「来源没写」。
 *
 * @returns {{valid: object[], invalid: object[]}}
 */
export function verifyEvidenceRefs({ refs, isolated = null, htmlBlocks = [], shown = null }) {
  const valid = [];
  const invalid = [];
  const blocks = asArray(htmlBlocks);
  const htmlByName = new Map(blocks.map((block) => [block.source, block]));

  const checkHtml = (block, parsed, ref) => {
    const htmlIsolated = block.isolated ?? {
      lines: block.lines,
      totalLines: block.totalLines ?? Infinity,
      manifest: { excludedRanges: [], strippedRanges: [] },
    };
    const shownLines = block.lines.map((line) => line.n);
    const single = `L${parsed.start}${parsed.end === parsed.start ? '' : `-${parsed.end}`}`;
    return verifyEvidence(htmlIsolated, [single], { shown: shownLines });
  };

  for (const ref of asArray(refs)) {
    const parsed = parseEvidenceRef(ref);
    if (!parsed) {
      invalid.push({ ref, reason: 'FORMAT' });
      continue;
    }

    if (parsed.source !== null) {
      const block = htmlByName.get(parsed.source);
      if (!block) {
        invalid.push({ ref, reason: 'UNKNOWN_SOURCE' });
        continue;
      }
      const one = checkHtml(block, parsed, ref);
      for (const item of one.valid) valid.push({ ...item, ref, source: parsed.source });
      for (const item of one.invalid) invalid.push({ ...item, ref, source: parsed.source });
      continue;
    }

    // 裸引用：先按实现文件核实。
    if (isolated) {
      const one = verifyEvidence(isolated, [ref], { shown });
      if (one.valid.length > 0) {
        valid.push(...one.valid);
        continue;
      }
      // 实现文件里不通过：有控件片段时再逐个来源试，避免把「来源没写」误报成「引用了作者解释」。
      let rescued = null;
      for (const block of blocks) {
        const candidate = checkHtml(block, parsed, ref);
        if (candidate.valid.length > 0) {
          rescued = { block, check: candidate };
          break;
        }
      }
      if (rescued) {
        for (const item of rescued.check.valid) {
          valid.push({ ...item, ref, source: rescued.block.source, resolvedSource: true });
        }
        continue;
      }
      // 都不通过：保留实现文件给出的真实原因，并注明已在其他来源里找过。
      // 没有控件来源时保持原样返回，不给调用方多塞一个空字段。
      for (const item of one.invalid) {
        invalid.push(blocks.length > 0 ? { ...item, triedSources: blocks.map((block) => block.source) } : item);
      }
      continue;
    }

    // 没有隔离输入时，裸引用不能算通过。
    invalid.push({ ref, reason: 'NO_SOURCE' });
  }
  return { valid, invalid };
}

/**
 * 发起一次无工具的 Chat Completions 请求。真实错误一律抛出，不伪造成功。
 * @param {object} [options.isolated] 隔离输入；给出时顺带核实模型引用的行号
 * @returns 记录里的 answer 是模型原文，data 是解析后的 JSON（可能为 null）。
 */
export async function generate({
  config,
  kind,
  sample,
  excerpts,
  isolated = null,
  options = {},
  fetchImpl = globalThis.fetch,
}) {
  const opts = { ...DEFAULT_RUN_OPTIONS, ...options };
  if (!SAMPLE_KINDS.includes(kind)) {
    throw new H05Error('INVALID_KIND', `未知样本类型：${kind}`);
  }
  const messages = buildMessages(kind, sample, excerpts, opts);
  const url = chatCompletionsUrl(config.apiBase);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('REQUEST_TIMEOUT')), opts.timeoutMs);
  const body = {
    model: config.model,
    messages,
    temperature: opts.temperature,
    max_tokens: opts.maxOutputTokens,
  };
  const startedAt = Date.now();
  let response;
  let text;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    text = await response.text();
  } catch (err) {
    if (controller.signal.aborted) throw new H05Error('TIMEOUT', `模型请求超过 ${opts.timeoutMs} ms 未完成`, { url });
    throw new H05Error('NETWORK_ERROR', `模型请求失败：${redactSecrets(err.message)}`, { url });
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new H05Error('HTTP_ERROR', `模型接口返回 ${response.status}：${redactSecrets(text.slice(0, 600))}`, { status: response.status, url });
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new H05Error('INVALID_RESPONSE', `模型接口返回的不是 JSON：${redactSecrets(text.slice(0, 300))}`, { url });
  }
  const message = payload?.choices?.[0]?.message;
  if (!message) throw new H05Error('INVALID_RESPONSE', '模型接口返回缺少 choices[0].message', { url });
  const answer = typeof message.content === 'string' ? message.content : '';
  const data = parseModelJson(answer);
  const refs = collectEvidenceRefs(kind, data);
  const shownLines = excerpts.lines.map((line) => line.n);
  const shownHtmlLines = Object.fromEntries(
    asArray(excerpts.htmlBlocks).map((block) => [block.source, block.lines.map((line) => line.n)]),
  );
  const evidenceCheck = isolated
    ? verifyEvidenceRefs({ refs, isolated, htmlBlocks: excerpts.htmlBlocks, shown: shownLines })
    : null;
  return {
    kind,
    id: sample.id,
    model: config.model,
    answer,
    data,
    parsed: data !== null,
    // 输出被 max_tokens 截断：如实记录，供人工判断这条记录是否可用。
    finishReason: payload?.choices?.[0]?.finish_reason ?? null,
    truncated: payload?.choices?.[0]?.finish_reason === 'length',
    evidenceRefs: refs,
    evidenceCheck,
    usage: payload.usage ?? null,
    elapsedMs: Date.now() - startedAt,
    promptChars: messages.reduce((sum, m) => sum + m.content.length, 0),
    excerptLines: excerpts.lines.length,
    // 本次实际发给模型的行号清单：证据核实靠它判断「模型是否真的看到了这一行」。
    shownLines,
    shownHtmlLines,
    excerptSources: excerpts.sources,
    excerptTruncated: excerpts.truncated,
    excerptRange: excerpts.lines.length
      ? { start: excerpts.lines[0].n, end: excerpts.lines[excerpts.lines.length - 1].n }
      : null,
  };
}

/**
 * 跑一批样本。已存在的记录默认跳过（便于中断后续跑、控制调用成本）。
 * @param {object} args
 * @param {object} args.samples 样本清单（fields / troubleshooting / uiActions / configIo）
 * @param {object} args.isolated 隔离输入
 * @param {object} [args.htmlIsolated] 来源名 → 隔离后的 HTML 对象；样本用 htmlSources 引用
 * @param {object} [args.config] readConfig 的结果；缺省时从环境与 .env 读取
 * @param {string} args.outDir 原始输出目录
 */
export async function runSamples({
  samples,
  isolated,
  htmlIsolated = {},
  config = null,
  outDir,
  options = {},
  only = null,
  force = false,
  onEvent = null,
  fetchImpl = globalThis.fetch,
}) {
  if (!samples || typeof samples !== 'object') throw new H05Error('INVALID_SAMPLES', '样本清单必须是对象');
  const cfg = config ?? readConfig(process.env);
  if (!cfg.apiKey || !cfg.model) {
    throw new H05Error('CONFIG_MISSING', '缺少模型配置：AI_HELPER_API_KEY / AI_HELPER_MODEL（参考 .env.example）');
  }
  // 接口地址不合法是配置问题：整批直接失败，不逐个样本去撞同一个错误。
  if (typeof cfg.apiBase !== 'string' || !cfg.apiBase.trim()) {
    throw new H05Error('CONFIG_MISSING', '缺少模型接口地址：AI_HELPER_API_BASE（参考 .env.example）');
  }
  chatCompletionsUrl(cfg.apiBase);
  const opts = { ...DEFAULT_RUN_OPTIONS, ...options };
  fs.mkdirSync(outDir, { recursive: true });

  // 样本分组名 → 类型名。分组名用复数，类型名用单数，与 stats.mjs 的 audit 分组保持一致。
  const GROUPS = [
    ['fields', 'field'],
    ['troubleshooting', 'troubleshooting'],
    ['uiActions', 'ui_action'],
    ['configIo', 'config_io'],
  ];
  const plan = GROUPS.flatMap(([group, kind]) => asArray(samples[group]).map((sample) => ({ kind, sample })))
    .filter((item) => !only || only.includes(item.sample.id));

  const results = [];
  for (const { kind, sample } of plan) {
    const file = path.join(outDir, `${sample.id}.json`);
    if (!force && fs.existsSync(file)) {
      results.push({ id: sample.id, kind, skipped: true });
      if (onEvent) onEvent({ type: 'skipped', id: sample.id });
      continue;
    }
    // 样本引用的界面控件来源：按名字从 htmlIsolated 里取，缺失直接报错（不静默降级成没有控件）。
    const sampleWithHtml = { ...sample };
    if (asArray(sample.htmlSources).length > 0) {
      const blocks = [];
      for (const name of asArray(sample.htmlSources)) {
        const html = htmlIsolated?.[name];
        if (!html || !Array.isArray(html.lines)) {
          throw new H05Error('HTML_SOURCE_NOT_FOUND', `样本 ${sample.id} 引用的界面来源不存在：${name}`, { sample: sample.id, source: name });
        }
        blocks.push(html);
      }
      sampleWithHtml.htmlSources = blocks;
    }
    const excerpts = collectExcerpts(isolated, sampleWithHtml, opts);
    if (excerpts.lines.length === 0 && excerpts.htmlBlocks.length === 0) {
      throw new H05Error('EMPTY_EXCERPT', `样本 ${sample.id} 在隔离输入里没有命中任何片段`, { sample: sample.id });
    }
    let record;
    try {
      record = await generate({ config: cfg, kind, sample, excerpts, isolated, options: opts, fetchImpl });
    } catch (err) {
      record = {
        kind,
        id: sample.id,
        model: cfg.model,
        error: { code: err.code ?? 'UNKNOWN', message: err.message },
        excerptLines: excerpts.lines.length,
        excerptSources: excerpts.sources,
      };
    }
    record.sample = sampleSummary(kind, sample);
    record.evidenceCheck = record.evidenceCheck ?? verifyEvidenceRefs({
      refs: record.evidenceRefs ?? [],
      isolated,
      htmlBlocks: excerpts.htmlBlocks,
      shown: excerpts.lines.map((line) => line.n),
    });
    fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
    results.push({ id: sample.id, kind, error: record.error?.code ?? null, parsed: record.parsed ?? false, truncated: record.truncated ?? false });
    if (onEvent) onEvent({ type: 'done', id: sample.id, error: record.error?.code ?? null, parsed: record.parsed ?? false, truncated: record.truncated ?? false });
  }
  return results;
}

/** 记录里保存的样本摘要：只留问题本身，不留切片关键词等实验参数。 */
function sampleSummary(kind, sample) {
  switch (kind) {
    case 'field':
    case 'config_io':
      return { key: sample.key, question: sample.question };
    case 'troubleshooting':
      return { symptom: sample.symptom, context: sample.context ?? null };
    case 'ui_action':
      return { action: sample.action, question: sample.question ?? null };
    default:
      return {};
  }
}

export { loadDotEnv };
