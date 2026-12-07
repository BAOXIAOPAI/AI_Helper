// 纯前端自动脱敏：用户粘贴的报错、日志、配置片段里常混进密钥。
// 这里在浏览器里就地替换，敏感内容既不落盘、也不发给服务端。
//
// 只用正则与字符串操作，不碰 DOM、不发网络请求，因此 Node 单元测试可以直接 import。
// 规则取向是「宁可多遮一处，也不要漏掉一个真密钥」：命中即替换为 [已脱敏]。
// 同时对明显的非密钥内容（提交哈希、UUID、长标识符、max_tokens 这类字段名）做了排除，
// 避免把用户贴的正常报错改得面目全非。

export const REDACTED = '[已脱敏]';

/** key=value 里这些值不是密钥：占位符、类型名、空值、文档里的示例词。 */
const PLACEHOLDER_VALUE =
  /^(?:undefined|null|nil|none|true|false|empty|string|number|boolean|object|array|function|\{\{.*\}\}|<[^>]*>|\*+|x{3,}|y{3,}|z{3,}|your[-_]?[\w-]*|my[-_]?[\w-]*|some[-_]?[\w-]*|example[-_]?[\w-]*|dummy[-_]?[\w-]*|placeholder|change[-_]?me|replace[-_]?me|todo|xxx+|\d+)$/i;

/** 判断一处 key=value 命中是否值得遮掉。 */
function keyValueReplacement(groups) {
  const [whole, prefix, value] = groups;
  if (PLACEHOLDER_VALUE.test(value)) return null;
  return `${prefix}${REDACTED}`;
}

/**
 * 长串兜底：32 位以上的连续字母数字串。到底是不是密钥看形状：
 * - 十六进制串（git 提交哈希、SHA 摘要）不遮：本产品的固定提交链接正依赖提交哈希；
 * - 带连字符的 UUID 不遮：正则本身就不匹配连字符；
 * - 没有任何数字的串不遮：base64 图片、指纹、长单词都不是密钥；
 * - 其余 32 位以上、至少 6 个不同字符的串按疑似密钥遮掉
 *   （Anthropic 风格的小写+数字密钥、base32 令牌等）。
 */
function longKeyReplacement(groups) {
  const [whole] = groups;
  if (/^[0-9a-fA-F]+$/.test(whole)) return null;
  if (!/[0-9]/.test(whole)) return null;
  if (new Set(whole).size < 6) return null;
  return REDACTED;
}

/**
 * 脱敏规则表。
 * - type：给界面看的类别名；
 * - pattern：匹配用的正则（每次使用都新建实例，避免 /g 的 lastIndex 串扰）；
 * - replace(groups) → string | null：返回替换文本，返回 null 表示这一处不脱敏。
 *
 * 顺序有意义：先遮带上下文的（Authorization 头、Bearer、key=value），再遮独立出现的密钥串。
 */
const RULES = [
  {
    type: 'authorization',
    // Authorization: Bearer xxx / authorization: token xxx / Authorization: Basic xxx
    pattern: /\b(authorization\s*[:=]\s*)(?:bearer|token|basic)?\s*[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: ([, prefix]) => `${prefix}${REDACTED}`,
  },
  {
    type: 'bearer',
    // 单独出现的 Bearer <token>
    pattern: /\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: ([, prefix]) => `${prefix}${REDACTED}`,
  },
  {
    type: 'github',
    // GitHub 令牌：ghp_ / gho_ / ghu_ / ghs_ / ghr_ / github_pat_
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g,
    replace: () => REDACTED,
  },
  {
    type: 'openai',
    // OpenAI 风格密钥：sk-...、sk-proj-...
    pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g,
    replace: () => REDACTED,
  },
  {
    type: 'aws',
    // AWS Access Key ID：固定 4 位前缀 + 16 位大写字母数字
    pattern: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ABIA|ACCA)[A-Z0-9]{16}\b/g,
    replace: () => REDACTED,
  },
  {
    type: 'google',
    // Google API Key
    pattern: /\bAIza[A-Za-z0-9_-]{20,}\b/g,
    replace: () => REDACTED,
  },
  {
    type: 'service-token',
    // Slack / Stripe / npm / Telegram Bot 等带固定前缀的令牌
    pattern:
      /\b(?:xox[abposr]-[A-Za-z0-9-]{10,}|sk_live_[A-Za-z0-9]{10,}|sk_test_[A-Za-z0-9]{10,}|npm_[A-Za-z0-9]{20,}|[0-9]{6,12}:AA[A-Za-z0-9_-]{20,})\b/g,
    replace: () => REDACTED,
  },
  {
    type: 'jwt',
    // JWT：header.payload.signature（header 以 eyJ 开头）
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => REDACTED,
  },
  {
    type: 'key-value',
    // key=value / "key": "value" 形式的凭据；字段名不含 max_tokens 这类复合词（\b 不在 _ 后成立）
    pattern:
      /(["']?\b(?:api[_-]?key|apikey|secret|secret[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|refresh[_-]?token|private[_-]?key|token|password|passwd|pwd)\b["']?\s*[:=]\s*["']?)([^"'\s,;]{8,})/gi,
    replace: keyValueReplacement,
  },
  {
    type: 'long-key',
    // 兜底：32 位以上的连续字母数字串（细节见 longKeyReplacement）。
    // 紧挨着路径 / URL 字符的串不遮：那是被路径或链接包住的片段，不是密钥。
    pattern: /(?<![A-Za-z0-9_./:-])[A-Za-z0-9+/=]{32,}(?![A-Za-z0-9_./:-])/g,
    replace: longKeyReplacement,
  },
];

/**
 * 对用户输入做密钥脱敏。
 * @param {string} text 原始输入
 * @returns {{text: string, count: number, types: string[]}} 脱敏后的文本、命中处数与类别
 */
export function redactUserInput(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { text: typeof text === 'string' ? text : '', count: 0, types: [] };
  }
  let out = text;
  const types = [];
  let count = 0;
  for (const rule of RULES) {
    // 每次调用用新的正则实例：模块级 /g 正则的 lastIndex 会在多次调用之间互相干扰。
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
    let hits = 0;
    out = out.replace(regex, (...args) => {
      // replace 的回调参数是 (匹配, 捕获组..., offset, 原始串)。
      const groups = args.slice(0, -2);
      const replacement = rule.replace(groups);
      if (replacement === null) return groups[0];
      hits += 1;
      return replacement;
    });
    if (hits > 0) {
      count += hits;
      types.push(rule.type);
    }
  }
  return { text: out, count, types };
}

/** 是否检出疑似密钥（不改动文本）。 */
export function hasSuspectedSecret(text) {
  return redactUserInput(text).count > 0;
}
