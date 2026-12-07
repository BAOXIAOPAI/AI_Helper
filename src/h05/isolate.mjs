// H05 输入隔离（通用，不含任何项目专属内容）：
// 从一份实现源码里剔除「作者手写答案」区段，得到只含业务实现的隔离输入。
// 隔离结果保留原始行号映射，并记录三类信息：被剔除的区段、被剥离的注释、
// 以及可能内嵌作者解释的字符串字面量（存疑，供人工判定是否受污染）。
// 剔除范围全部来自外部配置文件，本文件不写死任何行号或区段名。
//
// 同一套思路也用于可选的 HTML 模板（isolateHtml）：设置面板里的 `title="…"` 悬浮解释与
// HTML 注释是作者写给用户看的说明，不是控件结构；`id` / `name` / `data-*` 是把界面元素
// 和实现里的事件处理对上的定位线索，必须保留。
import fs from 'node:fs';
import path from 'node:path';
import { H05Error } from './errors.mjs';

export const ISOLATE_DEFAULTS = Object.freeze({
  source: null,
  // 显式行范围：[{ start, end, reason }]，闭区间，1 起算。
  exclude: [],
  // 按区段名（打包文件里的 `// 路径` 注释）匹配剔除：名称包含任一子串即整段剔除。
  excludeSectionPatterns: [],
  // 整行注释默认剥离：默认设置块里的注释常常就是作者对字段的解释。
  stripComments: true,
  // 标记含中文指引的字符串字面量（运行时提示、告警、title 等）。
  flagGuidanceLiterals: true,
  guidanceMinCjk: 12,
  maxLineLength: 600,
});

export const ISOLATE_HTML_DEFAULTS = Object.freeze({
  source: null,
  // 剥离 `<!-- … -->`（可跨行）：模板里的注释常常是作者对控件的解释。
  stripComments: true,
  // 剥离悬浮解释属性：这些属性值是作者写给用户看的说明，不是控件结构。
  stripAttributes: ['title'],
  // 定位属性永远保留（即使同时出现在 stripAttributes 里）。
  keepAttributePatterns: ['^id$', '^name$', '^data-'],
  // 剥离整块「帮助文本」元素：按 class 里的关键词识别（任意 class 含关键词即整块剥离）。
  // 这是为了补上「作者把解释写在正文里而不是悬浮提示里」的情况；留空则不剥离任何元素。
  stripClassPatterns: [],
  // 标记剥离后仍含中文指引措辞的属性值与文本节点（存疑，供人工判定是否受污染）。
  flagGuidanceText: true,
  guidanceMinCjk: 12,
  maxLineLength: 600,
});

const SECTION_RE = /^\/\/ (\S+\.(?:js|mjs|cjs|ts|tsx|jsx))$/;
const COMMENT_RE = /^\s*(?:\/\/|\/\*|\*|\*\/)/;
const CJK_RE = /[㐀-鿿]/g;
const LITERAL_RE = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
// 指引性措辞：出现这些词的较长中文字面量，多半是作者写给用户看的解释或建议。
const GUIDANCE_CUES = [
  '请', '应该', '需要', '建议', '注意', '不要', '不能', '必须', '可以', '检查', '确保', '尝试', '先', '⚠', '❌',
];

/** 校验并补全隔离配置；不合法直接抛 H05Error。 */
export function normalizeConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new H05Error('INVALID_CONFIG', '隔离配置必须是对象');
  }
  const config = { ...ISOLATE_DEFAULTS, ...raw };
  if (typeof config.source !== 'string' || !config.source.trim()) {
    throw new H05Error('INVALID_CONFIG', 'source 必须是非空字符串');
  }
  if (!Array.isArray(config.exclude) || !Array.isArray(config.excludeSectionPatterns)) {
    throw new H05Error('INVALID_CONFIG', 'exclude 与 excludeSectionPatterns 必须是数组');
  }
  for (const rule of config.exclude) {
    if (
      !rule ||
      !Number.isInteger(rule.start) ||
      !Number.isInteger(rule.end) ||
      rule.start < 1 ||
      rule.end < rule.start ||
      typeof rule.reason !== 'string' ||
      !rule.reason
    ) {
      throw new H05Error('INVALID_CONFIG', `exclude 规则不合法：${JSON.stringify(rule)}`);
    }
  }
  for (const pattern of config.excludeSectionPatterns) {
    if (typeof pattern !== 'string' || !pattern) {
      throw new H05Error('INVALID_CONFIG', `excludeSectionPatterns 含非法项：${JSON.stringify(pattern)}`);
    }
  }
  for (const key of ['stripComments', 'flagGuidanceLiterals']) {
    if (typeof config[key] !== 'boolean') {
      throw new H05Error('INVALID_CONFIG', `${key} 必须是布尔值`);
    }
  }
  for (const key of ['guidanceMinCjk', 'maxLineLength']) {
    if (!Number.isInteger(config[key]) || config[key] < 1) {
      throw new H05Error('INVALID_CONFIG', `${key} 必须是正整数`);
    }
  }
  return config;
}

/**
 * 识别打包文件里的区段注释（形如 `// utils/x.js`，顶格）。
 * 返回全部行与区段表；首个区段之前的内容归入「（文件头）」。
 */
export function parseSections(text) {
  if (typeof text !== 'string') throw new H05Error('INVALID_SOURCE', '源码必须是字符串');
  const lines = text.split('\n');
  const sections = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = SECTION_RE.exec(lines[i].trim());
    if (match) sections.push({ name: match[1], start: i + 1, end: lines.length });
  }
  for (let i = 0; i < sections.length - 1; i += 1) {
    sections[i].end = sections[i + 1].start - 1;
  }
  if (sections.length === 0 || sections[0].start > 1) {
    sections.unshift({ name: '（文件头）', start: 1, end: sections.length ? sections[0].start - 1 : lines.length });
  }
  return { lines, sections };
}

/** 把 \uXXXX / \u{XXXXX} 转成字符，只用于判断是否为中文，不改动输出文本。 */
function decodeUnicodeEscapes(text) {
  return text
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (m, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function countCjk(text) {
  const matched = text.match(CJK_RE);
  return matched ? matched.length : 0;
}

/** 找出该行里含中文指引的字符串字面量；没有则返回 null。 */
export function findGuidanceLiterals(line, { minCjk = 12 } = {}) {
  const literals = line.match(LITERAL_RE);
  if (!literals) return null;
  let best = null;
  for (const literal of literals) {
    const decoded = decodeUnicodeEscapes(literal);
    const cjk = countCjk(decoded);
    if (cjk < minCjk) continue;
    const cues = GUIDANCE_CUES.filter((cue) => decoded.includes(cue));
    if (cues.length === 0) continue;
    if (!best || cjk > best.cjk) best = { cjk, cues };
  }
  return best;
}

/**
 * 生成隔离输入。
 * @returns {{source: string, totalLines: number, lines: {n: number, text: string}[],
 *   sections: {name: string, start: number, end: number, kept: number, excluded: boolean}[],
 *   manifest: object}}
 */
export function isolateText(text, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  const { lines: all, sections } = parseSections(text);
  const totalLines = all.length;

  // 每行的剔除原因（null 表示未剔除）。
  const excluded = new Array(totalLines + 1).fill(null);
  const mark = (start, end, reason, rule) => {
    for (let n = Math.max(1, start); n <= Math.min(totalLines, end); n += 1) {
      if (!excluded[n]) excluded[n] = { reason, rule };
    }
  };
  for (const rule of config.exclude) mark(rule.start, rule.end, rule.reason, `range:${rule.start}-${rule.end}`);
  for (const section of sections) {
    for (const pattern of config.excludeSectionPatterns) {
      if (section.name.includes(pattern)) {
        mark(section.start, section.end, `section:${pattern}`, `section:${section.name}`);
        break;
      }
    }
  }

  const kept = [];
  let strippedComments = 0;
  const flagged = [];
  for (let n = 1; n <= totalLines; n += 1) {
    if (excluded[n]) continue;
    const text_ = all[n - 1];
    // 区段标记行（`// utils/x.js`）是打包器生成的路径信息，属于行号映射的一部分，不算作者解释。
    const isSectionMarker = SECTION_RE.test(text_.trim());
    if (config.stripComments && !isSectionMarker && COMMENT_RE.test(text_)) {
      strippedComments += 1;
      continue;
    }
    if (config.flagGuidanceLiterals) {
      const hit = findGuidanceLiterals(text_, { minCjk: config.guidanceMinCjk });
      if (hit) flagged.push({ n, cjk: hit.cjk, cues: hit.cues });
    }
    kept.push({ n, text: text_ });
  }

  const keptSet = new Set(kept.map((line) => line.n));
  const index = sections.map((section) => {
    let keptCount = 0;
    for (let n = section.start; n <= section.end; n += 1) if (keptSet.has(n)) keptCount += 1;
    return {
      name: section.name,
      start: section.start,
      end: section.end,
      kept: keptCount,
      excluded: keptCount === 0 && section.end >= section.start,
    };
  });

  // 被剔除的行范围合并成区间，便于报告引用。
  const excludedRanges = [];
  for (let n = 1; n <= totalLines; n += 1) {
    const info = excluded[n];
    if (!info) continue;
    const last = excludedRanges[excludedRanges.length - 1];
    if (last && last.end === n - 1 && last.reason === info.reason) last.end = n;
    else excludedRanges.push({ start: n, end: n, reason: info.reason });
  }

  return {
    source: config.source,
    totalLines,
    lines: kept,
    sections: index,
    manifest: {
      source: config.source,
      totalLines,
      keptLines: kept.length,
      excludedLines: totalLines - kept.length - strippedComments,
      strippedComments,
      excludedRanges,
      flaggedGuidanceLines: flagged.length,
      flagged,
      config: {
        exclude: config.exclude,
        excludeSectionPatterns: config.excludeSectionPatterns,
        stripComments: config.stripComments,
        flagGuidanceLiterals: config.flagGuidanceLiterals,
        guidanceMinCjk: config.guidanceMinCjk,
      },
    },
  };
}

/**
 * 校验并补全 HTML 隔离配置；不合法直接抛 H05Error。
 * 定位属性（id / name / data-*）永远保留：它们是把界面元素和实现里的事件处理对上的唯一线索。
 */
export function normalizeHtmlConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new H05Error('INVALID_CONFIG', 'HTML 隔离配置必须是对象');
  }
  const config = { ...ISOLATE_HTML_DEFAULTS, ...raw };
  if (typeof config.source !== 'string' || !config.source.trim()) {
    throw new H05Error('INVALID_CONFIG', 'source 必须是非空字符串');
  }
  for (const key of ['stripComments', 'flagGuidanceText']) {
    if (typeof config[key] !== 'boolean') {
      throw new H05Error('INVALID_CONFIG', `${key} 必须是布尔值`);
    }
  }
  for (const key of ['stripAttributes', 'keepAttributePatterns', 'stripClassPatterns']) {
    if (!Array.isArray(config[key]) || config[key].some((item) => typeof item !== 'string' || !item)) {
      throw new H05Error('INVALID_CONFIG', `${key} 必须是非空字符串数组`);
    }
  }
  for (const key of ['guidanceMinCjk', 'maxLineLength']) {
    if (!Number.isInteger(config[key]) || config[key] < 1) {
      throw new H05Error('INVALID_CONFIG', `${key} 必须是正整数`);
    }
  }
  return config;
}

/** 找出文本里含中文指引措辞的字面量；没有则返回 null。与 JS 侧同一套判定，便于横向比较。 */
export function findGuidanceText(text, { minCjk = 12 } = {}) {
  if (typeof text !== 'string') return null;
  const decoded = decodeUnicodeEscapes(text);
  const cjk = countCjk(decoded);
  if (cjk < minCjk) return null;
  const cues = GUIDANCE_CUES.filter((cue) => decoded.includes(cue));
  if (cues.length === 0) return null;
  return { cjk, cues };
}

// 标签名后的属性区：逐个属性匹配 name="value" / name='value' / name=value / 裸 name。
const HTML_TAG_RE = /<(\/?)([A-Za-z][A-Za-z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)(\/?)>/g;
const HTML_ATTR_RE = /([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const HTML_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;

/** 逐个属性的定位信息：{ name, value, start, end }（在整份文本里的偏移）。 */
function parseAttributes(attrText, baseOffset) {
  const attrs = [];
  HTML_ATTR_RE.lastIndex = 0;
  let match;
  while ((match = HTML_ATTR_RE.exec(attrText)) !== null) {
    const [, name, dq, sq, bare] = match;
    const value = dq ?? sq ?? bare ?? null;
    attrs.push({
      name,
      value,
      start: baseOffset + match.index,
      end: baseOffset + match.index + match[0].length,
    });
  }
  return attrs;
}

function lineOfOffset(offsets, offset) {
  // offsets 是每行起点的升序数组；返回 1 起的行号。
  let low = 0;
  let high = offsets.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (offsets[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

/**
 * 从开标签处向后找出配对闭标签，返回元素块的结束偏移（不含闭标签之后的空白）。
 * 自闭合标签（`<br/>`）直接返回开标签结束处。找不到闭标签时返回 null，调用方放弃整块剥离。
 */
function findElementEnd(text, openTagOffset, tagName) {
  const openMatch = /<([A-Za-z][A-Za-z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)(\/?)>/.exec(text.slice(openTagOffset));
  if (!openMatch) return null;
  const afterOpen = openTagOffset + openMatch[0].length;
  if (openMatch[3] === '/') return afterOpen;
  const name = tagName.toLowerCase();
  // 逐个标签扫描并按深度计数；同名开/闭标签配对。
  const scan = new RegExp(`<(/?)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b((?:[^>"']|"[^"]*"|'[^']*')*)>`, 'gi');
  scan.lastIndex = afterOpen;
  let depth = 1;
  let match;
  while ((match = scan.exec(text)) !== null) {
    const selfClosing = /\/\s*$/.test(match[2]);
    if (match[1] === '/') {
      depth -= 1;
      if (depth === 0) return match.index + match[0].length;
    } else if (!selfClosing) {
      depth += 1;
    }
  }
  return null;
}

function makeRangeTracker(totalLines) {
  const ranges = [];
  const add = (start, end, reason) => {
    if (end < start) return;
    const last = ranges[ranges.length - 1];
    if (last && last.end === start - 1 && last.reason === reason) last.end = end;
    else ranges.push({ start, end, reason });
  };
  return { ranges, add, totalLines };
}

/**
 * 隔离一份 HTML 模板。
 *
 * 剥离内容（按配置）：HTML 注释、悬浮解释属性（默认 `title`）。
 * 保留内容：控件结构、文本节点、以及全部定位属性（`id` / `name` / `data-*`）。
 * 存疑：剥离后仍含中文指引措辞的属性值与文本节点，记入 manifest.flagged，供人工判定是否受污染。
 *
 * 与 isolateText 的口径差异如实说明：HTML 里没有「区段」概念，所以 sections 恒为空数组，
 * 也没有 exclude / excludeSectionPatterns；其余字段（lines / totalLines / manifest）语义一致，
 * 因此同一套 renderLines / sliceByTerms / verifyEvidence 可以直接复用。
 *
 * @returns 与 isolateText 同构的对象。
 */
export function isolateHtml(text, rawConfig = {}) {
  if (typeof text !== 'string') throw new H05Error('INVALID_SOURCE', 'HTML 必须是字符串');
  const config = normalizeHtmlConfig(rawConfig);
  const all = text.split('\n');
  const totalLines = all.length;

  // 每行起点偏移：用于把「被剥离的字符区间」换算回原始行号。
  const offsets = [0];
  for (let i = 0; i < all.length; i += 1) offsets.push(offsets[i] + all[i].length + 1);

  const keep = new RegExp(`(?:${config.keepAttributePatterns.join('|')})`, 'i');
  const stripNames = new Set(config.stripAttributes.map((name) => name.toLowerCase()));
  const tracker = makeRangeTracker(totalLines);
  /** 待删除的字符区间 [start, end)。 */
  const cuts = [];
  const strippedAttributes = [];

  if (config.stripComments) {
    HTML_COMMENT_RE.lastIndex = 0;
    let match;
    while ((match = HTML_COMMENT_RE.exec(text)) !== null) {
      cuts.push([match.index, match.index + match[0].length]);
      tracker.add(lineOfOffset(offsets, match.index), lineOfOffset(offsets, match.index + match[0].length - 1), 'comment');
    }
  }

  HTML_TAG_RE.lastIndex = 0;
  let tag;
  const strippedElements = [];
  while ((tag = HTML_TAG_RE.exec(text)) !== null) {
    const [, closing, tagName, attrText] = tag;
    if (closing || !attrText || !attrText.trim()) continue;
    // 属性区紧跟在 `<` + 标签名之后。偏移差一个字符就会把属性名首字母留在输出里。
    const attrBase = tag.index + 1 + tagName.length;
    const attrs = parseAttributes(attrText, attrBase);

    // 整块剥离「帮助文本」元素：按 class 关键词识别，含嵌套内容。
    // 与属性剥离互斥：命中元素剥离时不再逐个剥离它的属性，避免重复记账。
    const classAttr = attrs.find((attr) => attr.name.toLowerCase() === 'class');
    const classValue = classAttr?.value ?? '';
    const matchedPattern = config.stripClassPatterns.find((pattern) => classValue.toLowerCase().includes(pattern.toLowerCase()));
    if (matchedPattern) {
      const openTag = tag.index;
      const blockEnd = findElementEnd(text, openTag, tagName);
      // 找不到配对闭标签就放弃整块剥离：宁可留下存疑行，也不误删后续控件。
      if (blockEnd !== null) {
        cuts.push([openTag, blockEnd]);
        strippedElements.push({
          n: lineOfOffset(offsets, openTag),
          tag: tagName.toLowerCase(),
          pattern: matchedPattern,
          endLine: lineOfOffset(offsets, Math.max(openTag, blockEnd - 1)),
        });
        tracker.add(lineOfOffset(offsets, openTag), lineOfOffset(offsets, Math.max(openTag, blockEnd - 1)), `element:${matchedPattern}`);
        continue;
      }
    }

    for (const attr of attrs) {
      const name = attr.name.toLowerCase();
      // 定位属性优先：即使配置里也列了它，也一律保留。
      if (keep.test(name)) continue;
      if (!stripNames.has(name)) continue;
      cuts.push([attr.start, attr.end]);
      strippedAttributes.push({ n: lineOfOffset(offsets, attr.start), name: attr.name, tag: tagName.toLowerCase() });
      tracker.add(lineOfOffset(offsets, attr.start), lineOfOffset(offsets, attr.end - 1), `attribute:${name}`);
    }
  }

  // 逐字符标记被剥离的位置。剥离时保留换行符：这样输出与原文行数严格一致，
  // 原始行号映射不需要任何补偿，多行注释也不会让后面的行号错位。
  const masked = new Uint8Array(text.length);
  for (const [start, end] of cuts) {
    for (let i = Math.max(0, start); i < Math.min(text.length, end); i += 1) masked[i] = 1;
  }
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (masked[i] && text[i] !== '\n') continue;
    out += text[i];
  }
  const outLines = out.split('\n');

  const lines = [];
  const flagged = [];
  for (let n = 1; n <= totalLines; n += 1) {
    const original = all[n - 1];
    const strippedLine = outLines[n - 1];
    // 原文有内容、剥离后只剩空白的行：整行都是作者解释，不进隔离输入。
    if (strippedLine.trim() === '' && original.trim() !== '') continue;
    lines.push({ n, text: strippedLine });
    if (config.flagGuidanceText) {
      const hit = findGuidanceText(strippedLine, { minCjk: config.guidanceMinCjk });
      if (hit) flagged.push({ n, cjk: hit.cjk, cues: hit.cues });
    }
  }

  const strippedRanges = tracker.ranges.map((range) => ({ ...range }));
  return {
    source: config.source,
    totalLines,
    lines,
    sections: [],
    manifest: {
      source: config.source,
      kind: 'html',
      totalLines,
      keptLines: lines.length,
      // HTML 侧没有「剔除区段」的概念：剔除数恒为 0，剥离数按区间统计。
      excludedLines: 0,
      strippedComments: strippedRanges.filter((range) => range.reason === 'comment').length,
      strippedAttributeCount: strippedAttributes.length,
      strippedAttributes,
      strippedElementCount: strippedElements.length,
      strippedElements,
      excludedRanges: [],
      strippedRanges,
      flaggedGuidanceLines: flagged.length,
      flagged,
      config: {
        stripComments: config.stripComments,
        stripAttributes: config.stripAttributes,
        keepAttributePatterns: config.keepAttributePatterns,
        stripClassPatterns: config.stripClassPatterns,
        flagGuidanceText: config.flagGuidanceText,
        guidanceMinCjk: config.guidanceMinCjk,
      },
    },
  };
}

/** 把一行渲染成带原始行号的形式；过长时截断并注明原长度。 */
export function renderLine(line, { maxLineLength = 600 } = {}) {
  const text = line.text.length > maxLineLength
    ? `${line.text.slice(0, maxLineLength)} …[截断，原行 ${line.text.length} 字符]`
    : line.text;
  return `L${line.n}: ${text}`;
}

export function renderLines(lines, options = {}) {
  return lines.map((line) => renderLine(line, options)).join('\n');
}

/**
 * 按关键词在隔离输入里定位片段：命中的行向两侧各扩 context 行，窗口相邻则合并。
 * 超出 maxLines 时按「窗口内命中关键词种数」优先保留，再按行号输出。
 */
export function sliceByTerms(isolated, terms, { context = 6, maxLines = 400 } = {}) {
  const kept = isolated?.lines;
  if (!Array.isArray(kept)) throw new H05Error('INVALID_ISOLATED', 'isolated.lines 必须是数组');
  const cleanTerms = (Array.isArray(terms) ? terms : [])
    .filter((term) => typeof term === 'string' && term.trim())
    .map((term) => term.trim().toLowerCase());
  if (cleanTerms.length === 0) return { lines: [], windows: [], hits: 0, truncated: false };

  const hits = [];
  for (let i = 0; i < kept.length; i += 1) {
    const lower = kept[i].text.toLowerCase();
    const matched = cleanTerms.filter((term) => lower.includes(term));
    if (matched.length > 0) hits.push({ i, matched });
  }
  if (hits.length === 0) return { lines: [], windows: [], hits: 0, truncated: false };

  const windows = [];
  for (const hit of hits) {
    const start = Math.max(0, hit.i - context);
    const end = Math.min(kept.length - 1, hit.i + context);
    const last = windows[windows.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
      for (const term of hit.matched) last.terms.add(term);
    } else {
      windows.push({ start, end, terms: new Set(hit.matched) });
    }
  }
  for (const window of windows) {
    window.score = window.terms.size;
    delete window.terms;
  }

  const ranked = [...windows].sort((a, b) => b.score - a.score || a.start - b.start);
  const chosen = [];
  let budget = maxLines;
  let truncated = false;
  for (const window of ranked) {
    const size = window.end - window.start + 1;
    if (size > budget) {
      truncated = true;
      continue;
    }
    chosen.push(window);
    budget -= size;
  }
  if (chosen.length < ranked.length) truncated = true;
  if (chosen.length === 0) {
    // 没有任何窗口放得进预算：退回到只给命中行本身，保证有命中就有片段可读。
    const seen = new Set();
    for (const hit of hits) {
      if (seen.size >= maxLines) break;
      if (seen.has(hit.i)) continue;
      seen.add(hit.i);
      chosen.push({ start: hit.i, end: hit.i, score: hit.matched.length });
    }
  }
  chosen.sort((a, b) => a.start - b.start);

  const lines = [];
  for (const window of chosen) {
    for (let i = window.start; i <= window.end; i += 1) lines.push(kept[i]);
  }
  return {
    lines,
    windows: chosen.map((w) => ({ startLine: kept[w.start].n, endLine: kept[w.end].n, score: w.score })),
    hits: hits.length,
    truncated,
  };
}

/** 按名称定位区段：精确匹配优先；否则接受唯一的 `…/name` 后缀或唯一包含匹配。 */
export function findSection(isolated, name) {
  const sections = isolated?.sections ?? [];
  const wanted = String(name ?? '').trim();
  if (!wanted) throw new H05Error('SECTION_NOT_FOUND', '区段名不能为空');
  const exact = sections.filter((section) => section.name === wanted);
  if (exact.length === 1) return exact[0];
  const suffix = sections.filter((section) => section.name.endsWith(`/${wanted}`));
  if (suffix.length === 1) return suffix[0];
  const partial = sections.filter((section) => section.name.includes(wanted));
  if (partial.length === 1) return partial[0];
  if (partial.length === 0) throw new H05Error('SECTION_NOT_FOUND', `隔离输入里没有区段：${wanted}`);
  throw new H05Error('SECTION_AMBIGUOUS', `区段名不唯一：${wanted}`, { candidates: partial.map((s) => s.name) });
}

/**
 * 取某个区段的隔离内容。区段超过 maxLines 时，只保留关键词命中处附近的窗口。
 */
export function sectionExcerpt(isolated, name, { terms = [], maxLines = 400, context = 20 } = {}) {
  const section = findSection(isolated, name);
  const inSection = isolated.lines.filter((line) => line.n >= section.start && line.n <= section.end);
  if (inSection.length <= maxLines) {
    return { section, lines: inSection, total: inSection.length, truncated: false };
  }
  const sliced = sliceByTerms({ lines: inSection }, terms, { context, maxLines });
  if (sliced.lines.length > 0) {
    return { section, lines: sliced.lines, total: inSection.length, truncated: true };
  }
  return { section, lines: inSection.slice(0, maxLines), total: inSection.length, truncated: true };
}

/** 解析 `L123` 或 `L123-130` 形式的证据引用。 */
export function parseLineRef(ref) {
  if (typeof ref !== 'string') return null;
  const match = /^L(\d{1,7})(?:\s*-\s*L?(\d{1,7}))?$/.exec(ref.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : start;
  if (end < start) return null;
  return { start, end };
}

/**
 * 核实证据行号是否落在隔离输入的保留行上。
 * 引用被剔除区段、越界或格式不合法都算不通过；区间跨过被剔除行时标为 crossesExcluded。
 * 区间两端都必须在保留行上，否则无法判定区间内其余行是否真的有实现可证。
 * 传入 shown（本次实际发给模型的行号集合）时，还要核实引用确实在模型看到的片段里：
 * 端点没给模型看过记为 NOT_SHOWN（模型无法从片段证明该行），区间内部有缺口记为 notFullyShown。
 */
export function verifyEvidence(isolated, refs, { shown = null } = {}) {
  const keptSet = new Set((isolated?.lines ?? []).map((line) => line.n));
  const excludedSet = new Set();
  for (const range of isolated?.manifest?.excludedRanges ?? []) {
    for (let n = range.start; n <= range.end; n += 1) excludedSet.add(n);
  }
  // HTML 隔离没有剔除区段，只有剥离区间；并入同一个集合，让「引用了作者解释」判为 EXCLUDED。
  for (const range of isolated?.manifest?.strippedRanges ?? []) {
    for (let n = range.start; n <= range.end; n += 1) excludedSet.add(n);
  }
  const shownSet = shown === null ? null : new Set(shown instanceof Set ? shown : Array.isArray(shown) ? shown : []);
  const valid = [];
  const invalid = [];
  for (const ref of Array.isArray(refs) ? refs : []) {
    const parsed = parseLineRef(ref);
    if (!parsed) {
      invalid.push({ ref, reason: 'FORMAT' });
      continue;
    }
    if (parsed.start > (isolated?.totalLines ?? 0) || parsed.end > (isolated?.totalLines ?? 0)) {
      invalid.push({ ref, reason: 'OUT_OF_RANGE' });
      continue;
    }
    if (!keptSet.has(parsed.start) || !keptSet.has(parsed.end)) {
      invalid.push({ ref, reason: excludedSet.has(parsed.start) || excludedSet.has(parsed.end) ? 'EXCLUDED' : 'STRIPPED' });
      continue;
    }
    if (shownSet && (!shownSet.has(parsed.start) || !shownSet.has(parsed.end))) {
      invalid.push({ ref, reason: 'NOT_SHOWN' });
      continue;
    }
    let crosses = false;
    let notFullyShown = false;
    if (parsed.end - parsed.start <= 400) {
      for (let n = parsed.start; n <= parsed.end; n += 1) {
        if (!keptSet.has(n)) crosses = true;
        else if (shownSet && !shownSet.has(n)) notFullyShown = true;
      }
    }
    valid.push({ ref, start: parsed.start, end: parsed.end, crossesExcluded: crosses, notFullyShown });
  }
  return { valid, invalid };
}

/** 落盘：一份便于人工阅读的文本、一份供程序复用的 JSON。 */
export function writeIsolated(isolated, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const base = path.basename(isolated.source);
  const textPath = path.join(outDir, `${base}.isolated.txt`);
  const jsonPath = path.join(outDir, `${base}.isolated.json`);
  const manifest = isolated.manifest ?? {};
  const header = [
    `# H05 隔离输入：${isolated.source}`,
    `# 总行数 ${isolated.totalLines}，保留 ${isolated.lines.length} 行，剥离整行注释 ${manifest.strippedComments ?? 0} 行，剔除 ${manifest.excludedLines ?? 0} 行`,
    '# 每行前缀 L<原始行号>: ',
    '',
  ].join('\n');
  fs.writeFileSync(textPath, `${header}${renderLines(isolated.lines, { maxLineLength: 100_000 })}\n`);
  fs.writeFileSync(jsonPath, `${JSON.stringify(isolated)}\n`);
  return { textPath, jsonPath };
}

export function readIsolated(dir, source) {
  const jsonPath = path.join(dir, `${path.basename(source)}.isolated.json`);
  let raw;
  try {
    raw = fs.readFileSync(jsonPath, 'utf8');
  } catch {
    throw new H05Error('ISOLATED_NOT_FOUND', `找不到隔离输入：${jsonPath}（先运行 isolate）`);
  }
  let isolated;
  try {
    isolated = JSON.parse(raw);
  } catch (err) {
    throw new H05Error('ISOLATED_INVALID', `隔离输入不是合法 JSON：${jsonPath}（${err.message}）`);
  }
  if (!Array.isArray(isolated?.lines)) throw new H05Error('ISOLATED_INVALID', `隔离输入格式不对：${jsonPath}`);
  return isolated;
}
