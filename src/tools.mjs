// 严格受限的只读源码/文档检索工具。
// 所有工具只做「列目录、读文件、在仓库内搜文本」，不写文件、不执行仓库里的任何代码。
// 路径是否合法由程序判定，不依赖模型提示词。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const MODES = ['docs-only', 'docs-and-source'];
export const DEFAULT_MODE = 'docs-and-source';

export class ToolError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.details = details;
  }
}

export const TOOL_LIMITS = {
  maxToolCalls: 30,
  listMaxEntries: 200,
  listMaxDepth: 4,
  searchMaxMatches: 40,
  searchMaxLineLength: 240,
  searchMaxPatternLength: 200,
  readMaxLines: 400,
  readMaxLineLength: 400,
  // 分层体积上限：
  // - <= fileMaxBytes：整文件读进内存（原行为）。
  // - fileMaxBytes ~ streamMaxBytes：纯文本文件走流式逐行处理，只缓存目标区间，
  //   不把整个文件塞进内存或返回内容。
  // - > streamMaxBytes：一律拒绝（FILE_TOO_LARGE），防止巨型打包文件撑爆内存。
  fileMaxBytes: 1_000_000,
  streamMaxBytes: 8_000_000,
  // 单次 read_file 返回内容的总字符上限（按已截断后的行计）。
  readMaxTotalChars: 60_000,
  findDocsMaxEntries: 40,
  // find_docs 要能看见埋在多层目录里的手册（docs/user-manual/zh/4-proxy/*.md）：
  // 深度 3 的遍历只能看到目录占位，手册文件根本进不了候选。
  findDocsMaxDepth: 8,
  findDocsWalkMaxEntries: 20_000,
  findDocsMaxNodes: 60_000,
  // 目录分布摘要最多列多少个目录。
  directorySummaryMaxDirs: 20,
  // hitsByDir 最多列多少个目录。
  hitsByDirMaxDirs: 8,
  rgTimeoutMs: 20_000,
  walkMaxNodes: 20_000,
};

// 工具调用预算按模式分层：qa-pilot-followup §5.1 记录轮数放宽到 20 之后，
// 瓶颈从「轮数」转移到固定 30 次的工具调用上限（6 次 docs-and-source 运行里 4 次触发 BUDGET_EXCEEDED）。
// docs-only 反复检索的只是一个文档集，保持 30 次即可。
export const DEFAULT_MAX_TOOL_CALLS_BY_MODE = {
  'docs-and-source': 60,
  'docs-only': 30,
};
export const MAX_TOOL_CALLS_CEILING = 200;

/** 解析工具调用上限；非法值（空、0、负数、非整数、超出上限）一律返回 null，表示「未显式指定」。 */
export function parseMaxToolCalls(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(text) || text < 1 || text > MAX_TOOL_CALLS_CEILING) return null;
  return text;
}

// 始终跳过的目录名（版本管理元数据与依赖缓存）。
const HARD_IGNORE_DIRS = new Set(['.git', 'node_modules', '.svn', '.hg']);
// 版本管理元数据目录即使被显式点名也不读取：其中的 config 可能带凭据，对问答也没有价值。
const VCS_METADATA_DIRS = new Set(['.git', '.svn', '.hg']);
// 未列入 .gitignore 时也跳过的常见构建/依赖目录。
const DEFAULT_IGNORE_DIRS = new Set([
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  'coverage',
  '__pycache__',
  '.next',
  '.nuxt',
  '.cache',
  '.venv',
  'venv',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
  '.gradle',
  '.idea',
  '.vscode',
]);

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tiff', '.avif',
  '.pdf', '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.jar', '.war',
  '.mp3', '.mp4', '.mov', '.avi', '.mkv', '.wav', '.flac', '.ogg', '.webm',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.so', '.dylib', '.dll', '.exe', '.bin', '.o', '.a', '.class', '.wasm',
  '.pyc', '.pyo', '.node', '.keystore', '.jks', '.db', '.sqlite', '.sqlite3',
]);

const DOC_BASENAMES = new Set([
  'readme', 'readme.md', 'readme.rst', 'readme.txt',
  'contributing', 'contributing.md',
  'changelog', 'changelog.md', 'changes', 'changes.md', 'history.md',
  'license', 'license.md', 'licence',
  'security.md', 'code_of_conduct.md',
  'install.md', 'installation.md', 'usage.md', 'faq.md', 'troubleshooting.md',
  'quickstart.md', 'getting-started.md',
]);

const DOC_DIR_NAMES = new Set([
  'docs', 'doc', 'documentation', 'wiki', 'guide', 'guides', 'manual', 'examples', 'example',
]);

const DOC_EXTENSIONS = new Set(['.md', '.markdown', '.mdx', '.rst', '.adoc', '.asciidoc', '.txt']);

// 文档站里常见的「页面源码」格式：只有在文档路径下、且不在站点代码/资源目录里才算文档。
// 否则 docs/src/components/Widget.astro 这类组件代码会在 docs-only 里被放行。
const DOC_SITE_EXTENSIONS = new Set(['.astro']);

// 文档站内部的代码与资源目录名：即使在 docs/ 下，这些目录里的 .astro 也不是文档页面。
// docs/src/pages/** 是文档页，docs/src/components/**、docs/src/layouts/** 是站点代码。
const DOC_SITE_CODE_DIR_NAMES = new Set([
  'components', 'component', 'layouts', 'layout', 'styles', 'style', 'scripts', 'script',
  'lib', 'libs', 'utils', 'util', 'helpers', 'hooks', 'i18n', 'locales', 'assets', 'public',
  'static', 'plugins', 'plugin', 'middleware', 'api', 'server', 'client', 'vendor',
]);

// 路径里出现这些目录名之一，就认为处在文档路径下。
// `src` / `pages` / `content` 不是文档目录名：它们本身是源码目录，
// 但 `content/docs`、`src/content/docs`、`docs/src/pages` 这些组合都在文档站点里，
// 所以用「文档目录名 + 任意层级」判定，而不是写死站点骨架。
const DOC_PATH_DIR_NAMES = new Set([
  ...DOC_DIR_NAMES,
  'user-manual', 'usermanual', 'handbook', 'tutorials', 'tutorial', 'faq', 'reference', 'howto', 'how-to',
]);

/**
 * 判断相对路径是否处在文档路径下（任意一层目录名是文档目录名）。
 * 仓库根下的单文件（`README.md`、`CHANGELOG.md`）不算，由 isDocFile 的文件名规则处理。
 */
export function isDocPath(relPath) {
  const normalized = String(relPath).split(path.sep).join('/');
  const segments = normalized.split('/');
  // 最后一段是文件名，不参与判定。
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (DOC_PATH_DIR_NAMES.has(segments[i].toLowerCase())) return true;
  }
  return false;
}

/**
 * 判断一个文档站页面文件（.astro 等）是否真的是文档页：
 * 必须处在文档路径下，且路径上任何一层都不是站点代码/资源目录。
 */
function isDocSitePage(relPath) {
  if (!isDocPath(relPath)) return false;
  const segments = String(relPath).split(path.sep).join('/').split('/');
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (DOC_SITE_CODE_DIR_NAMES.has(segments[i].toLowerCase())) return false;
  }
  return true;
}

// 凭据形状的文件名：即使被 git 跟踪也不读，避免把密钥送进模型上下文。
const CREDENTIAL_BASENAMES = new Set([
  '.env',
  '.netrc',
  '_netrc',
  '.npmrc',
  '.pypirc',
  '.dockercfg',
  '.git-credentials',
  'credentials',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'secrets.yaml',
  'secrets.yml',
  'secrets.json',
]);

const CREDENTIAL_PATTERNS = [
  /^\.env(\.[a-z0-9_-]+)?$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/i,
  /^\.?(npmrc|netrc|pypirc|dockercfg)$/i,
];

export function isCredentialFile(relPath) {
  const base = path.basename(relPath);
  const lower = base.toLowerCase();
  if (CREDENTIAL_BASENAMES.has(lower)) return true;
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(base));
}

export function hasBinaryExtension(relPath) {
  return BINARY_EXTENSIONS.has(path.extname(relPath).toLowerCase());
}

/** 文档类文件判定：docs-only 模式的唯一放行依据。 */
export function isDocFile(relPath) {
  const lower = path.basename(relPath).toLowerCase();
  if (DOC_BASENAMES.has(lower)) return true;
  const ext = path.extname(lower);
  if (DOC_EXTENSIONS.has(ext)) return true;
  // 文档站页面（.astro 等）只有在文档路径下、且不在站点代码/资源目录里才放行：
  // docs/src/pages/*.astro 是文档页，docs/src/components/*.astro 与 src/pages/*.astro 仍是代码。
  if (DOC_SITE_EXTENSIONS.has(ext) && isDocSitePage(relPath)) return true;
  if (lower.startsWith('readme.') || lower.startsWith('changelog.')) return true;
  return false;
}

function isDocDir(name) {
  return DOC_DIR_NAMES.has(name.toLowerCase());
}

function clipLine(line, limit) {
  if (line.length <= limit) return line;
  return `${line.slice(0, limit)}…[已截断，原长 ${line.length}]`;
}

function isProbablyText(buffer) {
  const sampleLength = Math.min(buffer.length, 8000);
  for (let i = 0; i < sampleLength; i += 1) {
    if (buffer[i] === 0) return false;
  }
  return true;
}

/**
 * 流式扫描整个文件找 NUL 字节（二进制判定）。
 * rg 在目录遍历时对含 NUL 的文件整体跳过（连 NUL 之前的匹配都不报），
 * 所以 JS 引擎必须扫全文而不是只看开头 8KB，两个引擎的命中集合才一致。
 * 分块读取，不把整个文件放进内存。
 * @returns {Promise<boolean>} true 表示是文本（全文没有 NUL）
 */
async function streamHasNoNul(absPath) {
  const stream = fs.createReadStream(absPath, { highWaterMark: 64 * 1024 });
  for await (const chunk of stream) {
    if (chunk.includes(0)) {
      stream.destroy();
      return false;
    }
  }
  return true;
}

/**
 * 流式逐行读取文本文件，只保留目标行区间。
 * 用于 1MB～8MB 的大文本文件：不整文件读入内存，也不把整文件塞进返回内容。
 *
 * @param {string} absPath
 * @param {object} options
 * @param {number} options.from 起始行（1 起）
 * @param {number|null} options.to 结束行（含）；null 表示读到文件末尾
 * @param {number} options.maxLines 单次最多保留的行数
 * @param {number} options.maxLineLength 单行输出截断长度
 * @returns {Promise<{totalLines:number, lines:{n:number,text:string}[], capped:boolean}>}
 */
async function streamReadLines(absPath, { from, to = null, maxLines, maxLineLength }) {
  const stream = fs.createReadStream(absPath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const lines = [];
  let lineNo = 0;
  let capped = false;
  try {
    for await (const line of rl) {
      lineNo += 1;
      if (lineNo < from) continue;
      if (to !== null && lineNo > to) {
        // 已经越过目标区间：还需数完总行数，交给 readline 继续读完。
        continue;
      }
      if (lines.length >= maxLines) {
        capped = true;
        continue;
      }
      lines.push({ n: lineNo, text: clipLine(line, maxLineLength) });
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return { totalLines: lineNo, lines, capped };
}

/**
 * 流式统计文本文件的总行数（verifyCitation 用：只需确认行号在范围内）。
 */
async function streamCountLines(absPath) {
  const stream = fs.createReadStream(absPath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let count = 0;
  try {
    for await (const line of rl) {
      count += 1;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return count;
}

/**
 * 流式在文本文件里搜索匹配行。
 * 与 read_file 的流式路径共用同一套逐行读取，不整文件进内存。
 * @returns {Promise<{total:number, lines:{line:number,text:string}[], truncated:boolean}>}
 */
async function streamSearchLines(absPath, matcher, { maxMatches, maxLineLength }) {
  const stream = fs.createReadStream(absPath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const lines = [];
  let total = 0;
  let truncated = false;
  let lineNo = 0;
  try {
    for await (const line of rl) {
      lineNo += 1;
      if (!matcher.test(line)) continue;
      total += 1;
      if (lines.length < maxMatches) {
        lines.push({ line: lineNo, text: clipLine(line.trimEnd(), maxLineLength) });
      } else {
        truncated = true;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return { total, lines, truncated };
}

function countTextLines(text) {
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.length;
}

/** 把用户/模型给的相对路径规范化；任何越界写法直接拒绝。 */
export function normalizeRelPath(relPath) {
  if (typeof relPath !== 'string') {
    throw new ToolError('INVALID_PATH', '路径必须是字符串');
  }
  const raw = relPath.trim();
  if (raw === '' || raw === '.') return '.';
  if (raw.includes('\u0000')) throw new ToolError('INVALID_PATH', '路径包含 NUL 字符');
  if (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) {
    throw new ToolError('PATH_OUTSIDE_REPO', `不允许绝对路径：${relPath}`);
  }
  // 结尾斜杠先去掉：否则 "docs/" 会拼出 "docs//x"，在两个引擎里表现不一致。
  const normalized = path.posix.normalize(raw.split(path.sep).join('/')).replace(/\/+$/, '');
  if (normalized === '' || normalized === '.') return '.';
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new ToolError('PATH_OUTSIDE_REPO', `路径超出仓库根目录：${relPath}`);
  }
  return normalized;
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function lstatOrNull(absPath) {
  try {
    return fs.lstatSync(absPath);
  } catch {
    return null;
  }
}

/** 逐段解析路径；任何一段是指向仓库外的符号链接都拒绝。 */
export function resolveInsideRepo(root, relPath, { allowMissingLeaf = false } = {}) {
  const rel = normalizeRelPath(relPath);
  if (rel === '.') return { rel, abs: root };
  const segments = rel.split('/');
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    if (VCS_METADATA_DIRS.has(segments[i].toLowerCase())) {
      throw new ToolError('VCS_METADATA', `不提供版本管理元数据：${rel}`);
    }
    current = path.join(current, segments[i]);
    const stat = lstatOrNull(current);
    const isLeaf = i === segments.length - 1;
    if (!stat) {
      if (isLeaf && allowMissingLeaf) return { rel, abs: current, missing: true };
      throw new ToolError('NOT_FOUND', `仓库内没有这个路径：${rel}`);
    }
    if (stat.isSymbolicLink()) {
      let target;
      try {
        target = fs.realpathSync(current);
      } catch {
        throw new ToolError('BROKEN_SYMLINK', `符号链接无法解析：${rel}`);
      }
      if (!isInside(root, target)) {
        throw new ToolError('SYMLINK_ESCAPE', `符号链接指向仓库外：${rel}`);
      }
      // 链接目标同样要过元数据检查：docs/x.md -> ../.git/config 不能读。
      assertNotVcsMetadata(root, target, rel);
      if (isLeaf) return { rel, abs: target, linked: true };
      current = target;
    }
  }
  return { rel, abs: current };
}

function assertNotVcsMetadata(root, absPath, relForMessage) {
  const targetRel = path.relative(root, absPath);
  if (!targetRel || targetRel.startsWith('..') || path.isAbsolute(targetRel)) return;
  const firstSegment = targetRel.split(path.sep)[0].toLowerCase();
  if (VCS_METADATA_DIRS.has(firstSegment)) {
    throw new ToolError('VCS_METADATA', `不提供版本管理元数据：${relForMessage}`);
  }
}

async function readIgnoreDirs(root) {
  const names = new Set(DEFAULT_IGNORE_DIRS);
  try {
    const content = await fsp.readFile(path.join(root, '.gitignore'), 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
      const cleaned = trimmed.replace(/^\/+/, '').replace(/\/+$/, '');
      if (cleaned && !/[*?[\]\s]/.test(cleaned)) names.add(cleaned);
    }
  } catch {
    // 没有 .gitignore 时使用默认值。
  }
  return names;
}

// 与 repo.mjs 相同的 git 加固：只读命令不加锁、不执行仓库配置里的 fsmonitor 与钩子。
const GIT_HARDENING = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];
const GIT_ENV_DENY =
  /^GIT_(CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|EXEC_PATH|TEMPLATE_DIR|COMMON_DIR|NAMESPACE|REPLACE_REF_BASE)$/;

function gitEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!GIT_ENV_DENY.test(key)) env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

/**
 * 读取 git 跟踪的文件清单。
 * 失败时返回 null，但调用方按「没有清单」处理（不过滤），并在结果里注明，
 * 这样模型知道列表可能包含未跟踪文件，而不是被悄悄放行。
 */
async function readGitTracked(root) {
  try {
    const { stdout } = await execFileAsync('git', [...GIT_HARDENING, '-c', `safe.directory=${root}`, 'ls-files', '-z'], {
      cwd: root,
      timeout: TOOL_LIMITS.rgTimeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      env: gitEnv(),
    });
    return new Set(stdout.split('\u0000').filter((entry) => entry.length > 0));
  } catch {
    return null;
  }
}

// ---- glob：只实现 JS 引擎与 rg 都验证过一致的那一部分语义 ----
//
// 设计取舍：glob 先在程序内解析成「展开后的分支表」，只有通过校验的 glob 才会交给 rg。
// 这样两个引擎看到的输入完全相同，不需要逐条对齐 rg 对畸形写法的处理。
//
// 通过校验的写法（均已用 ripgrep 15.2.0 实测一致）：
// 1. 不含花括号：`*.js`、`src/**/*.js`、`**/deep/*.js`。
// 2. 一层、无嵌套、且至少含一个逗号的花括号展开：`*.{md,txt}`、`src/*.{js,ts}`、`{src,docs}/*`。
//    空分支（`*.{js,ts,}`、`*.{,ts}`、`src/{deep,}`）按空串参与展开。
//
// 被拒绝的写法（抛 INVALID_GLOB，rg 也不会收到它们）：
// - 嵌套花括号 `*.{js,{ts,md}}`：rg 支持两层，但会让分支数失控，语义也不直观。
// - 畸形花括号（`*.{js`、`*.js}`、`{{`、`}}`）：rg 直接 parse error。
// - 不含逗号的花括号（`{src}`、`*.{}`）：rg 对它的处理既不是字面量也不是稳定展开
//   （实测 `{docs}/*` 匹配 `docs/*`，而 `*{docs}*` 什么都不匹配），无法保证两个引擎一致。
// 展开后的每个分支各自编译成正则：量词只可能是编译期插入的 `[^/]*` 与 `.*`，
// 分支数有上限，因此不存在回溯爆炸的可能，不需要再跑 ReDoS 检测。

const GLOB_MAX_LENGTH = 200;
const GLOB_MAX_ALTERNATIVES = 16;

export class GlobError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GlobError';
    this.code = code;
  }
}

/**
 * 解析 glob 的花括号结构并展开成若干个字面 glob 片段。
 * 不合法时抛 GlobError。
 * @returns {string[]} 展开后的 glob 片段；不含花括号时是单元素数组
 */
export function expandGlobBraces(glob) {
  if (typeof glob !== 'string' || glob.length === 0) {
    throw new GlobError('INVALID_GLOB', 'glob 必须是非空字符串');
  }
  if (glob.length > GLOB_MAX_LENGTH) {
    throw new GlobError('INVALID_GLOB', `glob 超过 ${GLOB_MAX_LENGTH} 字符上限`);
  }

  const segments = [];
  const alternatives = [];
  let buffer = '';
  let depth = 0;
  let hasComma = false;
  let inner = '';

  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '{') {
      if (depth > 0) {
        throw new GlobError(
          'INVALID_GLOB',
          'glob 只支持一层花括号展开，不支持嵌套（例如 `*.{js,{ts,md}}`）。请把它拆成多次搜索，或改用 `*.{js,ts,md}`。',
        );
      }
      if (buffer) segments.push(buffer);
      buffer = '';
      depth = 1;
      hasComma = false;
      inner = '';
      continue;
    }
    if (ch === '}') {
      if (depth === 0) {
        throw new GlobError(
          'INVALID_GLOB',
          `glob 里有未配对的 }：${glob}。请写成 {a,b} 这样的逗号分隔展开。`,
        );
      }
      depth = 0;
      if (!hasComma) {
        throw new GlobError(
          'INVALID_GLOB',
          `glob 里的花括号必须至少有两个分支：${glob}。` +
            '不含逗号的写法（如 `{src}`、`*.{}`）在 rg 与本工具之间语义不一致，因此直接拒绝；' +
            '只想要一个分支时去掉花括号即可。',
        );
      }
      segments.push('\u0000');
      alternatives.push(inner.split(','));
      inner = '';
      continue;
    }
    if (depth > 0) {
      if (ch === ',') hasComma = true;
      inner += ch;
      continue;
    }
    buffer += ch;
  }
  if (depth > 0) {
    throw new GlobError(
      'INVALID_GLOB',
      `glob 里有未闭合的 {：${glob}。请写成 {a,b} 这样的逗号分隔展开。`,
    );
  }
  if (buffer) segments.push(buffer);
  if (alternatives.length === 0) return [glob];

  const total = alternatives.reduce((product, item) => product * item.length, 1);
  if (total > GLOB_MAX_ALTERNATIVES) {
    throw new GlobError(
      'INVALID_GLOB',
      `glob 展开后超过 ${GLOB_MAX_ALTERNATIVES} 个分支，请减少分支或分多次搜索。`,
    );
  }

  let expanded = [''];
  for (const segment of segments) {
    const branches = segment === '\u0000' ? alternatives.shift() : [segment];
    const next = [];
    for (const prefix of expanded) {
      for (const branch of branches) next.push(prefix + branch);
    }
    expanded = next;
  }
  // 空分支会产生 `src//*.js` 这类写法：实测 rg 认为它不匹配任何路径（`src/{deep,}/*.js` 却会
  // 匹配 src/deep 下的文件）。为了让两个引擎完全一致，这里把 `//` 规整成 `/`，`*/` 结尾同理。
  return expanded.map((item) => item.replace(/\/{2,}/g, '/'));
}

/** 把不含花括号的 glob 片段编译成正则片段。`*` 不跨目录，`**` 跨目录且吃掉紧随的一个 `/`。 */
function compileGlobSegment(segment) {
  let out = '';
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === '*') {
      if (segment[i + 1] === '*') {
        out += '.*';
        i += 1;
        if (segment[i + 1] === '/') i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * 编译 glob：返回一组正则与一个匹配函数。
 * rg 的口径是「完整相对路径匹配，或 basename 匹配」，这里保持一致。
 */
export function compileGlob(glob) {
  const expanded = expandGlobBraces(glob);
  const patterns = expanded.map((item) => new RegExp(`^${compileGlobSegment(item)}$`));
  return {
    glob,
    expanded,
    matches(relPath) {
      const base = path.posix.basename(relPath);
      return patterns.some((re) => re.test(relPath) || re.test(base));
    },
  };
}

/**
 * 粗粒度的灾难性回溯检测：找出「被量词修饰的分组里又含有量词」的位置。
 * 宁可多拒一些合法写法，也不让一个模型构造的模式卡住进程。
 */
function isReDoSProne(pattern) {
  // 去掉转义字符和字符类，避免把 `\+`、`[+]` 误判成量词。
  const simplified = pattern
    .replace(/\\./g, 'x')
    .replace(/\[[^\]]*\]/g, 'x');
  const groupWithQuantifier = /\((?:\?[:=!<][a-z]*)?([^()]*)\)[*+{]/i;
  let match;
  const re = new RegExp(groupWithQuantifier.source, 'g');
  while ((match = re.exec(simplified)) !== null) {
    const inner = match[1];
    // 分组内含有量词（或量词前有重复量词）即视为危险。
    if (/[*+{]/.test(inner)) return true;
  }
  // 连续量词，如 a**、a+?+、a{2}{3}
  if (/[*+?}]\s*[*+{]/.test(simplified)) return true;
  return false;
}

/**
 * 判断 pattern 是否明显带正则结构，用于「字面量搜到 0 条时自动按正则重跑一次」。
 * 只认不会误伤普通标识符的结构：
 * - 未转义的顶层 `|`；
 * - 配对闭合的分组 `(...)`（括号内不能为空），或配对的转义括号 `\(...\)`；
 * - 配对闭合且非空的字符类 `[...]`；
 * - 转义类 `\s` `\d` `\w` `\b`（含大写形式）；
 * - 转义的 ASCII 标点（`\.` `\/` `\(` `\)` `\[` `\]` `\{` `\}` `\+` `\*` `\?` `\|` `\^` `\$` `\\` 等）。
 *   模型写文件名时习惯把点号转义（`config\.json`、`settings\.sqlite`），这类 pattern 按字面量
 *   一定搜不到，按正则才有命中；旧实现只认成对的转义括号，`config\.json` 这类全部漏掉，
 *   实测在 claude-code-router 上造成 3 次零结果假阴性（`config\.json` 字面量 0 条、正则 69 条）。
 * 刻意不把 `^` `$` `*` `+` `?` `{n}` 单独当作触发条件：它们按正则重跑可能匹配到大量无关行；
 * `defaults.apiUrl`、`foo.bar`、`node.js`、`src/pages/EditMonitor.vue` 这类未转义的标识符与路径同样不算正则结构。
 */
export function looksLikeRegexPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) return false;
  let i = 0;
  const peek = (offset = 1) => pattern[i + offset];
  const skipEscaped = () => {
    i += 2;
  };

  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = peek();
      if (next === undefined) return false;
      if (/[sSdDwWbB]/.test(next)) return true;
      // 转义括号：只有成对出现才像正则分组（`sendNotification\(` 这种落单写法多半是字面量）。
      if (next === '(') {
        const closing = pattern.indexOf('\\)', i + 2);
        if (closing !== -1 && closing > i + 2) return true;
        skipEscaped();
        continue;
      }
      // 其余被转义的 ASCII 标点：转义本身只在正则里有意义，按字面量搜必然落空。
      // 不含字母数字与下划线，避免把 `C:\Users` 这类 Windows 路径误判成正则。
      if (/[^\w\s]/.test(next) && next.charCodeAt(0) < 0x80) return true;
      skipEscaped();
      continue;
    }
    if (ch === '|') return true;
    if (ch === '(') {
      // 分组必须闭合才认：落单的 ( 多半是字面量（如 `path.join(`）。
      // 空括号 `()` 不像分组。
      if (peek() === ')') {
        i += 2;
        continue;
      }
      if (pattern.indexOf(')', i + 1) !== -1) return true;
      i += 1;
      continue;
    }
    if (ch === '[') {
      // 字符类必须闭合才认：落单的 [ 多半是字面量。
      let j = i + 1;
      if (pattern[j] === '^') j += 1;
      if (pattern[j] === ']') j += 1;
      while (j < pattern.length && pattern[j] !== ']') j += pattern[j] === '\\' ? 2 : 1;
      if (j < pattern.length && j > i + 1) {
        // 至少要有两个字符（`[]` / `[^]` 这种空类不算）。
        const inner = pattern.slice(i + 1, j);
        if (inner.replace(/^\^/, '').length > 0) return true;
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return false;
}

function buildMatcher(pattern, { regex = false, caseSensitive = false }, maxLength) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new ToolError('INVALID_PATTERN', 'pattern 必须是非空字符串');
  }
  if (pattern.length > maxLength) {
    throw new ToolError('INVALID_PATTERN', `pattern 超过 ${maxLength} 字符上限`);
  }
  if (!regex) {
    const needle = caseSensitive ? pattern : pattern.toLowerCase();
    return {
      regex: false,
      caseSensitive,
      needle,
      test(line) {
        return caseSensitive ? line.includes(pattern) : line.toLowerCase().includes(needle);
      },
    };
  }
  let compiled;
  try {
    compiled = new RegExp(pattern, caseSensitive ? '' : 'i');
  } catch (err) {
    throw new ToolError('INVALID_PATTERN', `正则表达式无效：${err.message}`);
  }
  // 拒绝明显的灾难性回溯结构：嵌套量词、量词修饰量词、量词内含量词。
  // 这类模式在一行文本上就能卡住整个事件循环，模型可以随手构造出来。
  if (isReDoSProne(pattern)) {
    throw new ToolError(
      'INVALID_PATTERN',
      '正则表达式含嵌套量词（如 (a+)+），可能造成灾难性回溯，请改写后再试。',
    );
  }
  return {
    regex: true,
    caseSensitive,
    compiled,
    test(line) {
      compiled.lastIndex = 0;
      return compiled.test(line);
    },
  };
}

/** 按 JSON Schema 的最小子集校验工具参数；不合法直接抛 ToolError。 */
export function validateToolArgs(name, args, schema) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new ToolError('INVALID_ARGS', `工具 ${name} 的参数必须是对象`);
  }
  const properties = schema.properties ?? {};
  const required = schema.required ?? [];
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(properties, key)) {
      throw new ToolError('INVALID_ARGS', `工具 ${name} 不接受参数 ${key}`);
    }
  }
  for (const key of required) {
    if (args[key] === undefined || args[key] === null) {
      throw new ToolError('INVALID_ARGS', `工具 ${name} 缺少必填参数 ${key}`);
    }
  }
  const out = {};
  for (const [key, spec] of Object.entries(properties)) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (spec.type === 'string') {
      if (typeof value !== 'string') {
        throw new ToolError('INVALID_ARGS', `工具 ${name} 的参数 ${key} 必须是字符串`);
      }
      if (value.length > 500) {
        throw new ToolError('INVALID_ARGS', `工具 ${name} 的参数 ${key} 超过 500 字符`);
      }
    } else if (spec.type === 'integer') {
      if (!Number.isInteger(value)) {
        throw new ToolError('INVALID_ARGS', `工具 ${name} 的参数 ${key} 必须是整数`);
      }
      if (spec.minimum !== undefined && value < spec.minimum) {
        throw new ToolError('INVALID_ARGS', `工具 ${name} 的参数 ${key} 不能小于 ${spec.minimum}`);
      }
      if (spec.maximum !== undefined && value > spec.maximum) {
        throw new ToolError('INVALID_ARGS', `工具 ${name} 的参数 ${key} 不能大于 ${spec.maximum}`);
      }
    } else if (spec.type === 'boolean') {
      if (typeof value !== 'boolean') {
        throw new ToolError('INVALID_ARGS', `工具 ${name} 的参数 ${key} 必须是布尔值`);
      }
    }
    out[key] = value;
  }
  return out;
}

/**
 * 各工具参数的默认值：重复调用检测用它把「省略」与「显式传默认值」归一。
 * 必须与各 handler 的解构默认值保持一致，改默认值时同步这里。
 */
const TOOL_ARG_DEFAULTS = {
  find_docs: { maxResults: TOOL_LIMITS.findDocsMaxEntries },
  list_files: { path: '.', depth: 2, maxEntries: TOOL_LIMITS.listMaxEntries },
  search_text: {
    path: '.',
    glob: null,
    regex: false,
    caseSensitive: false,
    maxMatches: TOOL_LIMITS.searchMaxMatches,
  },
  read_file: { startLine: 1, endLine: null },
};

// ---- find_docs 优先级排序（通用启发式，不含任何软件专属路径） ----
//
// 排序目标：新手最先要看的入口（README、用户手册、指南、快速开始、FAQ、配置说明）
// 排在前面；更新日志、发布说明、归档、提案这类「按时间堆积」的文件降权，
// 避免它们占满 maxEntries 配额，把真正的手册挤出去。

// 高优先级路径片段：命中即加权重。
const DOC_HIGH_PRIORITY_TOKENS = [
  'user-manual', 'usermanual', 'manual', 'guide', 'guides', 'getting-started', 'getting_started',
  'quickstart', 'quick-start', 'faq', 'config', 'configuration', 'usage', 'tutorial', 'tutorials',
  'reference', 'subsystems', 'howto', 'how-to', 'install', 'setup', 'troubleshooting',
  // 文档站首页：docs/index.md、docs/src/pages/index.astro 这类入口。
  'docs/index', 'docs\\index', '/index.md', '/index.astro', '/index.mdx',
];

// 低优先级路径片段：命中即降权（更新日志与归档类）。
const DOC_LOW_PRIORITY_TOKENS = [
  'changelog', 'release-notes', 'releasenotes', 'releases', 'migrations', 'migration',
  'archive', 'archived', 'deprecated', 'blog', 'proposals', 'proposal', 'rfcs', 'rfc', 'adr',
  'history', 'news',
];

// 根目录 README 权重最高：它永远是新手的第一入口。
const ROOT_README_PRIORITY = 1000;
// 文档目录本身（如 docs/）略高于目录里的单个文件，先让模型看到结构。
const DOC_DIR_PRIORITY = 60;

/**
 * 给一条文档条目打优先级分；分数高的排在前面。
 * 只看路径形状与文件名，不打开文件内容。
 */
export function docPriority(relPath, type) {
  const normalized = String(relPath).split(path.sep).join('/');
  const segments = normalized.split('/');
  const base = segments[segments.length - 1].toLowerCase();
  const lowerPath = normalized.toLowerCase();
  const depth = segments.length;

  let score = 0;
  // 根目录 README（含 README_ZH、README_JA 等多语言版本）优先。
  if (type === 'file' && depth === 1 && base.startsWith('readme')) score += ROOT_README_PRIORITY;
  // 文档目录占位条目：让模型先看到目录结构。
  if (type === 'dir' && isDocDir(base)) score += DOC_DIR_PRIORITY;

  // 高优先级片段：按路径命中。
  for (const token of DOC_HIGH_PRIORITY_TOKENS) {
    if (lowerPath.includes(token)) {
      score += 100;
      break;
    }
  }
  // 低优先级片段：按路径命中，降权幅度大于高优加分，确保更新日志排在手册之后。
  for (const token of DOC_LOW_PRIORITY_TOKENS) {
    if (lowerPath.includes(token)) {
      score -= 200;
      break;
    }
  }
  // 越靠近仓库根越可能是入口：轻微加分，保证同级内浅层优先。
  score -= depth * 2;
  // 目录排在同深度的文件之前。
  if (type === 'dir') score += 5;
  return score;
}

/** 稳定排序：分数降序，同分按路径字典序，保证两个引擎/两次调用结果一致。 */
function sortDocEntries(entries) {
  return [...entries].sort((a, b) => {
    const diff = docPriority(b.path, b.type) - docPriority(a.path, a.type);
    if (diff !== 0) return diff;
    // 根目录 README 内部：不带语言后缀的 README.md 排在 README_ZH.md 之前，
    // 不依赖 locale 的排序结果。
    const aBase = path.basename(a.path);
    const bBase = path.basename(b.path);
    const aPlain = /^readme(\.[a-z0-9]+)?$/i.test(aBase);
    const bPlain = /^readme(\.[a-z0-9]+)?$/i.test(bBase);
    if (aPlain !== bPlain) return aPlain ? -1 : 1;
    return a.path.localeCompare(b.path);
  });
}

/**
 * 按前两级目录统计文档分布，供 find_docs 在截断时如实说明「全仓文档都在哪里」。
 * @param {{path:string}[]} paths
 * @returns {{dir:string, total:number, listed:number}[]} 按 total 降序，最多 directorySummaryMaxDirs 条
 */
function buildDirectorySummary(paths, listedPaths, maxDirs) {
  const totals = new Map();
  const listed = new Map();
  for (const rel of paths) {
    const key = directoryKey(rel);
    totals.set(key, (totals.get(key) ?? 0) + 1);
  }
  for (const rel of listedPaths) {
    const key = directoryKey(rel);
    listed.set(key, (listed.get(key) ?? 0) + 1);
  }
  return [...totals.entries()]
    .map(([dir, total]) => ({ dir, total, listed: listed.get(dir) ?? 0 }))
    .sort((a, b) => (b.total - a.total) || a.dir.localeCompare(b.dir))
    .slice(0, maxDirs);
}

/** 取前两级目录作为统计键；根目录下的文件记为 `.`。 */
function directoryKey(relPath) {
  const segments = String(relPath).split('/');
  // 最后一段是文件名，不计入目录层级：`docs/b.md` 的目录是 `docs`（一级），
  // `docs/user-manual/zh/4-proxy.md` 的目录取前两级 `docs/user-manual`。
  const dirSegments = segments.slice(0, -1);
  if (dirSegments.length === 0) return '.';
  return dirSegments.slice(0, 2).join('/');
}

function describeDocRole(relPath) {
  const base = path.basename(relPath).toLowerCase();
  if (base.startsWith('readme')) return '项目入口说明';
  if (base.startsWith('contributing')) return '贡献与开发说明';
  if (base.startsWith('changelog') || base.startsWith('changes') || base.startsWith('history')) {
    return '版本变更记录';
  }
  if (base.startsWith('license') || base.startsWith('licence')) return '许可';
  if (base.startsWith('security')) return '安全说明';
  if (base.startsWith('install')) return '安装说明';
  if (base.startsWith('faq')) return '常见问题';
  if (base.startsWith('troubleshoot')) return '排障说明';
  if (isDocDir(base)) return '文档目录';
  return '文档';
}

/**
 * 创建只读工具箱。
 * @param {object} options
 * @param {string} options.root 仓库根目录（绝对路径）
 * @param {'docs-only'|'docs-and-source'} [options.mode]
 * @param {object} [options.limits] 覆盖 TOOL_LIMITS（maxToolCalls 也在其中）
 * @param {number|string|null} [options.maxToolCalls] 工具调用上限；优先级高于 limits.maxToolCalls
 * @param {boolean} [options.useRipgrep] 是否尝试调用只读 rg
 * @param {Set<string>|null} [options.ignoreDirs] 测试用：覆盖忽略目录集合
 * @param {Set<string>|null|undefined} [options.trackedFiles] 测试用：覆盖 git 跟踪文件集合
 */
export function createToolbox({
  root,
  mode = DEFAULT_MODE,
  limits = {},
  maxToolCalls = null,
  useRipgrep = true,
  ignoreDirs = null,
  trackedFiles = undefined,
} = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) {
    throw new ToolError('INVALID_ROOT', '仓库根目录必须是绝对路径');
  }
  if (!MODES.includes(mode)) {
    throw new ToolError('INVALID_MODE', `未知模式：${mode}（可选 ${MODES.join(' / ')}）`);
  }
  const realRoot = fs.realpathSync(root);
  // 工具调用上限：显式 maxToolCalls > limits.maxToolCalls > 按模式分层默认值。
  const explicitMaxToolCalls = parseMaxToolCalls(maxToolCalls ?? limits.maxToolCalls);
  const cfg = {
    ...TOOL_LIMITS,
    ...limits,
    maxToolCalls: explicitMaxToolCalls ?? DEFAULT_MAX_TOOL_CALLS_BY_MODE[mode] ?? TOOL_LIMITS.maxToolCalls,
  };
  const stats = { toolCalls: 0, filesRead: new Set(), searches: 0, pathsSeen: new Set() };
  let ignoreDirCache = ignoreDirs;
  let trackedCache = trackedFiles;

  async function getIgnoreDirs() {
    if (!ignoreDirCache) ignoreDirCache = await readIgnoreDirs(realRoot);
    return ignoreDirCache;
  }

  async function getTracked() {
    if (trackedCache === undefined) trackedCache = await readGitTracked(realRoot);
    return trackedCache;
  }

  function isIgnoredDir(name, ignore) {
    return HARD_IGNORE_DIRS.has(name) || ignore.has(name);
  }

  function isDirSync(abs) {
    try {
      return fs.statSync(abs).isDirectory();
    } catch {
      return false;
    }
  }

  function budgetGuard() {
    if (stats.toolCalls >= cfg.maxToolCalls) {
      throw new ToolError(
        'BUDGET_EXCEEDED',
        `本轮只读工具调用已达上限（${cfg.maxToolCalls} 次）。请用已有信息作答，并说明尚未核实的部分。`,
      );
    }
    stats.toolCalls += 1;
  }

  /** 广度优先遍历仓库内目录；不跟随指向仓库外的符号链接。 */
  async function walk(startRel, { maxDepth, maxEntries, maxNodes = cfg.walkMaxNodes }) {
    const ignore = await getIgnoreDirs();
    const tracked = await getTracked();
    const results = [];
    const truncated = { entries: false, depth: false, nodes: false };
    let nodes = 0;
    const queue = [{ rel: startRel, depth: 0 }];

    while (queue.length > 0) {
      const current = queue.shift();
      let entries;
      try {
        entries = await fsp.readdir(path.join(realRoot, current.rel), { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        nodes += 1;
        if (nodes > maxNodes) {
          truncated.nodes = true;
          queue.length = 0;
          break;
        }
        const rel = current.rel === '.' ? entry.name : `${current.rel}/${entry.name}`;
        const abs = path.join(realRoot, rel);
        const depth = current.depth + 1;
        const isSymlink = entry.isSymbolicLink();
        if (isSymlink) {
          let target;
          try {
            target = fs.realpathSync(abs);
          } catch {
            continue;
          }
          if (!isInside(realRoot, target)) {
            results.push({ path: rel, type: 'symlink-outside', depth });
            continue;
          }
        }
        const dirLike = entry.isDirectory() || (isSymlink && isDirSync(abs));
        if (dirLike) {
          if (isIgnoredDir(entry.name, ignore)) continue;
          if (results.length >= maxEntries) {
            truncated.entries = true;
            queue.length = 0;
            break;
          }
          // 到达深度上限的目录只登记名字，不再展开；只要存在这样的目录就标记截断。
          if (depth >= maxDepth) {
            results.push({ path: rel, type: 'dir', depth, more: true });
            truncated.depth = true;
            continue;
          }
          results.push({ path: rel, type: 'dir', depth });
          queue.push({ rel, depth });
          continue;
        }
        if (!entry.isFile() && !isSymlink) continue;
        if (hasBinaryExtension(rel)) continue;
        if (tracked && !tracked.has(rel)) continue;
        if (results.length >= maxEntries) {
          truncated.entries = true;
          queue.length = 0;
          break;
        }
        results.push({ path: rel, type: 'file', depth });
      }
    }
    return { results, truncated, tracked: Boolean(tracked) };
  }

  async function assertReadableFile(relPath, { requireDoc = false } = {}) {
    const resolved = resolveInsideRepo(realRoot, relPath);
    let stat;
    try {
      stat = await fsp.stat(resolved.abs);
    } catch {
      throw new ToolError('NOT_FOUND', `仓库内没有这个路径：${resolved.rel}`);
    }
    if (stat.isDirectory()) {
      throw new ToolError('IS_A_DIRECTORY', `这是目录，不是文件：${resolved.rel}`);
    }
    if (!stat.isFile()) {
      throw new ToolError('NOT_A_FILE', `不是普通文件：${resolved.rel}`);
    }
    // 凭据形状的文件名一律不读，不管是否被 git 跟踪。
    if (isCredentialFile(resolved.rel)) {
      throw new ToolError(
        'CREDENTIAL_FILE',
        `不提供凭据类文件：${resolved.rel}。这类文件可能含密钥，不进入模型上下文。`,
      );
    }
    // 未被 git 跟踪的文件（.env、id_rsa 等本地残留）不读，也不进入搜索结果。
    // 符号链接按真实路径核对，避免用 docs/x.md 指向源码或 .git。
    const tracked = await getTracked();
    const trackedRel = resolved.linked
      ? path.relative(realRoot, resolved.abs).split(path.sep).join('/')
      : resolved.rel;
    if (tracked && !tracked.has(trackedRel)) {
      throw new ToolError(
        'UNTRACKED_FILE',
        `该文件未被 git 跟踪，不在本次版本范围内：${resolved.rel}`,
      );
    }
    if (requireDoc && !isDocFile(trackedRel)) {
      throw new ToolError(
        'DOCS_ONLY_VIOLATION',
        `当前为 docs-only 模式，只允许读取文档类文件（README、docs/、*.md、*.rst、*.txt 等）：${resolved.rel}`,
      );
    }
    if (hasBinaryExtension(resolved.rel)) {
      throw new ToolError('BINARY_FILE', `二进制文件不提供读取：${resolved.rel}`);
    }
    // 分层体积上限：<= fileMaxBytes 整读；<= streamMaxBytes 走流式；再大一律拒绝。
    const streamMax = Math.max(cfg.fileMaxBytes, cfg.streamMaxBytes);
    if (stat.size > streamMax) {
      throw new ToolError(
        'FILE_TOO_LARGE',
        `文件超过 ${streamMax} 字节上限：${resolved.rel}（${stat.size} 字节）`,
      );
    }
    return {
      rel: resolved.rel,
      abs: resolved.abs,
      size: stat.size,
      trackedRel,
      // 超过常规上限但仍在流式上限内：调用方据此走流式逐行路径。
      needsStreaming: stat.size > cfg.fileMaxBytes,
    };
  }

  async function readFileText(relPath, { requireDoc = false } = {}) {
    const info = await assertReadableFile(relPath, { requireDoc });
    if (info.needsStreaming) {
      throw new ToolError(
        'FILE_TOO_LARGE',
        `文件超过 ${cfg.fileMaxBytes} 字节上限，需要走流式读取：${info.rel}`,
      );
    }
    const buffer = await fsp.readFile(info.abs);
    if (!isProbablyText(buffer)) {
      throw new ToolError('BINARY_FILE', `文件内容不是文本：${info.rel}`);
    }
    return { rel: info.rel, size: info.size, text: buffer.toString('utf8') };
  }

  /**
   * 判定一个已通过路径/跟踪/凭据检查的文件是否可作为文本搜索候选。
   * 流式上限内的纯文本一律允许；超过 streamMaxBytes 或含 NUL 的二进制文件被拒绝。
   * 两个引擎共用这一口径，rg 与 JS 因此看到完全相同的候选集合。
   * @returns {Promise<{allowed:boolean, oversized:boolean}>}
   */
  async function classifySearchCandidate(relPath, absPath, size) {
    const streamMax = Math.max(cfg.fileMaxBytes, cfg.streamMaxBytes);
    if (size > streamMax) return { allowed: false, oversized: true };
    // 小文件按开头 8KB 快速判定；大文件扫全文，与 rg 的目录遍历口径一致。
    const isText =
      size > cfg.fileMaxBytes ? await streamHasNoNul(absPath) : await isTextHead(absPath);
    return { allowed: isText, oversized: false };
  }

  /** 只读文件开头一小段做 NUL 判定（小文件用，避免为搜索多读一遍全文）。 */
  async function isTextHead(absPath) {
    let handle;
    try {
      handle = await fsp.open(absPath, 'r');
      const buffer = Buffer.alloc(8000);
      const { bytesRead } = await handle.read(buffer, 0, 8000, 0);
      return isProbablyText(buffer.subarray(0, bytesRead));
    } catch {
      return false;
    } finally {
      await handle?.close();
    }
  }

  async function toolFindDocs({ maxResults = cfg.findDocsMaxEntries } = {}) {
    const limit = Math.min(Math.max(1, maxResults), cfg.findDocsMaxEntries);
    const { results, truncated } = await walk('.', {
      maxDepth: cfg.findDocsMaxDepth,
      maxEntries: cfg.findDocsWalkMaxEntries,
      maxNodes: cfg.findDocsMaxNodes,
    });
    const docs = [];
    for (const entry of results) {
      let isDoc = false;
      if (entry.type === 'dir') {
        isDoc = isDocDir(path.basename(entry.path));
      } else if (entry.type === 'file') {
        const segments = entry.path.split('/');
        // 文档判定放宽到「文档类文件」，不再要求前两层必须是文档目录：
        // docs/user-manual/zh/4-proxy/*.md 与 docs/src/pages/**/*.astro 因此能进候选。
        isDoc = isDocFile(entry.path) && (segments.length <= 2 || isDocPath(entry.path) || isDocDir(segments[0]));
      }
      if (!isDoc) continue;
      docs.push({ path: entry.path, type: entry.type, role: describeDocRole(entry.path) });
    }

    // 按通用启发式排序：README / 手册 / 指南在前，更新日志与归档在后。
    const sorted = sortDocEntries(docs);
    const entries = sorted.slice(0, limit);
    const dropped = Math.max(0, sorted.length - entries.length);
    for (const entry of entries) stats.pathsSeen.add(entry.path);

    const response = {
      ok: true,
      mode,
      entries,
      count: entries.length,
      // 只有真的丢了条目才算截断：正好填满上限但没有剩余不算。
      truncated: truncated.entries || truncated.nodes || truncated.depth || dropped > 0,
      droppedCount: dropped,
      totalDocs: sorted.length,
      hint:
        entries.length === 0
          ? '没有找到 README 或 docs 目录，请用 list_files 找入口，或直接 search_text。'
          : '先读这些入口文件确认用户可见的入口，再按需要查源码实现。',
    };

    // 密集文档目录汇总：发生截断时把全仓文档分布如实列出，
    // 让模型直接看到「哪一层目录有多少文档」，不再盲猜目录名。
    if (dropped > 0) {
      const fileDocs = docs.filter((entry) => entry.type === 'file').map((entry) => entry.path);
      const listedFiles = entries.filter((entry) => entry.type === 'file').map((entry) => entry.path);
      response.directorySummary = buildDirectorySummary(fileDocs, listedFiles, cfg.directorySummaryMaxDirs);
      response.directorySummaryNote =
        `本次只返回 ${entries.length} 条（上限 ${limit}），另有 ${dropped} 条文档未列出。` +
        'directorySummary 按前两级目录给出全仓文档分布（total 为该目录文档总数，listed 为本次已返回数）；' +
        '需要某个子目录里的文档时，用 list_files 或 search_text 指定该 path。';
    }
    return response;
  }

  async function toolListFiles({ path: dirPath = '.', depth = 2, maxEntries = cfg.listMaxEntries } = {}) {
    const rel = normalizeRelPath(dirPath);
    const resolved = resolveInsideRepo(realRoot, rel);
    let stat;
    try {
      stat = await fsp.stat(resolved.abs);
    } catch {
      throw new ToolError('NOT_FOUND', `仓库内没有这个路径：${rel}`);
    }
    if (!stat.isDirectory()) {
      throw new ToolError('NOT_A_DIRECTORY', `不是目录：${rel}`);
    }
    const maxDepth = Math.min(Math.max(1, depth), cfg.listMaxDepth);
    const limit = Math.min(Math.max(1, maxEntries), cfg.listMaxEntries);
    const { results, truncated, tracked } = await walk(rel, { maxDepth, maxEntries: limit });
    const entries = [];
    let skippedNonDoc = 0;
    for (const entry of results) {
      if (mode === 'docs-only' && entry.type === 'file' && !isDocFile(entry.path)) {
        skippedNonDoc += 1;
        continue;
      }
      entries.push({
        path: entry.path,
        type: entry.type,
        depth: entry.depth,
        // 到达深度上限、尚未展开的目录：告诉模型里面还有内容。
        ...(entry.more ? { more: true } : {}),
      });
      stats.pathsSeen.add(entry.path);
    }
    const response = {
      ok: true,
      mode,
      path: rel,
      depth: maxDepth,
      entries,
      count: entries.length,
      truncated: truncated.entries || truncated.depth || truncated.nodes,
      trackedOnly: tracked,
      hint:
        mode === 'docs-only'
          ? 'docs-only 模式只列出文档类文件（README、docs/、*.md、*.rst、*.txt 等）。'
          : undefined,
    };
    // docs-only 假象说明：目标目录里的非文档文件被整体跳过，空列表不代表目录里没有内容。
    if (mode === 'docs-only' && skippedNonDoc > 0) {
      response.skippedNonDocScope = true;
      response.skippedNonDocFiles = skippedNonDoc;
      response.scopeNote =
        `docs-only 模式已跳过 ${rel} 下 ${skippedNonDoc} 个非文档文件（源码、语言包、配置等）。` +
        '列表里看不到它们不代表仓库中不存在；需要看这些文件时请改用 docs-and-source 模式。';
    }
    return response;
  }

  async function toolReadFile({ path: relPath, startLine = 1, endLine = null } = {}) {
    const from = Math.max(1, startLine);
    const requestedTo = endLine === null || endLine === undefined ? null : endLine;
    if (requestedTo !== null && requestedTo < from) {
      throw new ToolError('INVALID_RANGE', `endLine（${endLine}）必须不小于 startLine（${from}）`);
    }
    const info = await assertReadableFile(relPath, { requireDoc: mode === 'docs-only' });

    let total;
    let collected;
    let cappedByMaxLines = false;
    const cap = from + cfg.readMaxLines - 1;
    if (info.needsStreaming) {
      // 1MB～8MB 的文本文件：流式逐行读取，只缓存目标区间。
      if (!(await streamHasNoNul(info.abs))) {
        throw new ToolError('BINARY_FILE', `文件内容不是文本：${info.rel}`);
      }
      const effectiveTo = requestedTo === null ? null : Math.min(requestedTo, cap);
      const streamed = await streamReadLines(info.abs, {
        from,
        to: effectiveTo,
        maxLines: cfg.readMaxLines,
        maxLineLength: cfg.readMaxLineLength,
      });
      total = streamed.totalLines;
      collected = streamed.lines;
      if (from > total) {
        throw new ToolError('RANGE_OUT_OF_RANGE', `起始行 ${from} 超过文件总行数 ${total}：${info.rel}`);
      }
      // 与整读路径同一口径：文件后面还有内容、且调用方本来想读到那里才算截断。
      cappedByMaxLines =
        requestedTo === null ? streamed.capped : effectiveTo < total && requestedTo > effectiveTo;
    } else {
      const buffer = await fsp.readFile(info.abs);
      if (!isProbablyText(buffer)) {
        throw new ToolError('BINARY_FILE', `文件内容不是文本：${info.rel}`);
      }
      const allLines = buffer.toString('utf8').split('\n');
      if (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop();
      total = allLines.length;
      if (from > total) {
        throw new ToolError('RANGE_OUT_OF_RANGE', `起始行 ${from} 超过文件总行数 ${total}：${info.rel}`);
      }
      // 未指定 endLine 表示「读到文件末尾」；两者都受单次行数上限约束。
      const wantedTo = requestedTo === null ? total : requestedTo;
      const cappedTo = Math.min(wantedTo, cap, total);
      collected = allLines.slice(from - 1, cappedTo).map((line, index) => ({
        n: from + index,
        text: clipLine(line, cfg.readMaxLineLength),
      }));
      cappedByMaxLines = cappedTo < total && wantedTo > cappedTo;
    }

    // 总字符上限：逐行累加，超出后停止输出，如实标记截断。
    const lines = [];
    let charCount = 0;
    let cappedByChars = false;
    for (const line of collected) {
      const cost = line.text.length + 1;
      if (lines.length > 0 && charCount + cost > cfg.readMaxTotalChars) {
        cappedByChars = true;
        break;
      }
      lines.push(line);
      charCount += cost;
    }

    const startLineOut = lines.length > 0 ? lines[0].n : from;
    const endLineOut = lines.length > 0 ? lines[lines.length - 1].n : from;
    stats.filesRead.add(info.rel);
    stats.pathsSeen.add(info.rel);
    return {
      ok: true,
      mode,
      path: info.rel,
      startLine: startLineOut,
      endLine: endLineOut,
      totalLines: total,
      bytes: info.size,
      // 只有「文件后面还有内容、且调用方本来想读到那里」才算截断：
      // 明确只要 1-4 行时不算，读完整文件也不算。
      truncated: cappedByMaxLines || cappedByChars,
      ...(info.needsStreaming ? { streamed: true } : {}),
      lines,
    };
  }

  /**
   * 收集待搜索的文件（JS 引擎用）。
   * 范围可以是目录，也可以是单个文件。
   * docs-only 下同时统计「因不是文档而被跳过」的文件数，供返回结果如实说明扫描范围。
   */
  async function collectCandidates(scopeRel, scopeIsFile, globMatcher) {
    const ignore = await getIgnoreDirs();
    const tracked = await getTracked();
    const files = [];
    const stack = [scopeRel];
    let skippedNonDoc = 0;
    let skippedOversized = 0;
    let skippedBinary = 0;
    let nodes = 0;
    let truncated = false;
    while (stack.length > 0) {
      const rel = stack.pop();
      if (scopeIsFile && rel === scopeRel) {
        if (await candidateAllowed(scopeRel)) files.push(scopeRel);
        continue;
      }
      let entries;
      try {
        entries = await fsp.readdir(path.join(realRoot, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        nodes += 1;
        if (nodes > cfg.walkMaxNodes) {
          truncated = true;
          stack.length = 0;
          break;
        }
        const childRel = rel === '.' ? entry.name : `${rel}/${entry.name}`;
        const abs = path.join(realRoot, childRel);
        const isSymlink = entry.isSymbolicLink();
        if (isSymlink) {
          let target;
          try {
            target = fs.realpathSync(abs);
          } catch {
            continue;
          }
          if (!isInside(realRoot, target)) continue;
          try {
            assertNotVcsMetadata(realRoot, target, childRel);
          } catch {
            continue;
          }
        }
        if (entry.isDirectory() || (isSymlink && isDirSync(abs))) {
          if (isIgnoredDir(entry.name, ignore)) continue;
          stack.push(childRel);
          continue;
        }
        if (!entry.isFile() && !isSymlink) continue;
        if (await candidateAllowed(childRel)) files.push(childRel);
      }
    }
    return { files, truncated, skippedNonDoc, skippedOversized, skippedBinary };

    async function candidateAllowed(relPath) {
      if (hasBinaryExtension(relPath)) return false;
      if (isCredentialFile(relPath)) return false;
      if (tracked && !tracked.has(relPath)) return false;
      if (globMatcher && !globMatcher.matches(relPath)) return false;
      const abs = path.join(realRoot, relPath);
      let size;
      try {
        size = fs.statSync(abs).size;
      } catch {
        return false;
      }
      // 体积与二进制判定在候选阶段统一完成：两个引擎看到的是同一批文件。
      // rg 的 --max-filesize 与二进制检测都只在目录遍历时生效，path 直接点名文件时会被忽略，
      // 所以这里自己判一遍，rg 输出再逐条兜底。
      const { allowed, oversized } = await classifySearchCandidate(relPath, abs, size);
      if (oversized) skippedOversized += 1;
      if (!allowed) {
        if (!oversized) skippedBinary += 1;
        return false;
      }
      if (mode !== 'docs-only') return true;
      // docs-only 按真实路径判定：docs/x.md -> ../src/settings.js 这样的链接不能把源码带进来。
      const realRel = realRelativePath(relPath);
      const docAllowed = realRel !== null && isDocFile(realRel);
      if (!docAllowed) skippedNonDoc += 1;
      return docAllowed;
    }

    function realRelativePath(relPath) {
      try {
        const abs = path.join(realRoot, relPath);
        if (!fs.lstatSync(abs).isSymbolicLink()) return relPath;
        const real = fs.realpathSync(abs);
        if (!isInside(realRoot, real)) return null;
        const rel = path.relative(realRoot, real);
        if (VCS_METADATA_DIRS.has(rel.split(path.sep)[0].toLowerCase())) return null;
        return rel.split(path.sep).join('/');
      } catch {
        return null;
      }
    }
  }

  function toRelFromRgPath(text) {
    const abs = path.resolve(realRoot, text);
    if (!isInside(realRoot, abs)) return null;
    const rel = path.relative(realRoot, abs);
    return rel.split(path.sep).join('/');
  }

  async function searchWithRipgrep({
    pattern,
    scopeRel,
    glob,
    globExpanded,
    regex,
    caseSensitive,
    maxMatches,
    ignoreDirs,
    candidatesSkippedOversized = 0,
    candidatesSkippedBinary = 0,
  }) {
    /** docs-only 下，链接到源码或元数据的「文档」不能进入结果。 */
    function symlinkedDocToSource(rel) {
      if (mode !== 'docs-only') return false;
      try {
        const abs = path.join(realRoot, rel);
        if (!fs.lstatSync(abs).isSymbolicLink()) return false;
        const real = fs.realpathSync(abs);
        if (!isInside(realRoot, real)) return true;
        const realRel = path.relative(realRoot, real);
        if (VCS_METADATA_DIRS.has(realRel.split(path.sep)[0].toLowerCase())) return true;
        return !isDocFile(realRel);
      } catch {
        return true;
      }
    }

    const args = ['--json', '--no-heading', '--no-messages', '--hidden', '--max-count', String(maxMatches)];
    // 与 JS 引擎同一套体积上限：流式上限内的文本文件两个引擎都搜，超过的一律跳过。
    // rg 的 --max-filesize 只接受「数字 + 可选 K/M/G」，不带 B 后缀；
    // 它只在目录遍历时生效，path 点名文件时会被忽略，所以候选阶段与下面的逐条兜底都不能省。
    const streamMax = Math.max(cfg.fileMaxBytes, cfg.streamMaxBytes);
    args.push('--max-filesize', String(streamMax));
    if (!regex) args.push('--fixed-strings');
    if (!caseSensitive) args.push('--ignore-case');
    // 与 JS 引擎使用同一套忽略目录，保证两个引擎结果一致。
    for (const name of ignoreDirs) {
      args.push('--glob', `!${name}/**`, '--glob', `!${name}`);
    }
    // glob 已经过 expandGlobBraces 校验与展开：rg 收到的是不含花括号的分支列表，
    // 两个引擎因此看到完全相同的匹配规则。
    if (glob) {
      for (const branch of globExpanded) args.push('--glob', branch);
    }
    args.push('--regexp', pattern, '--', scopeRel === '.' ? '.' : `./${scopeRel}`);
    let stdout;
    try {
      ({ stdout } = await execFileAsync('rg', args, {
        cwd: realRoot,
        timeout: cfg.rgTimeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      }));
    } catch (err) {
      // rg 无匹配时退出码为 1，属于正常结果。
      if (err.code === 1 && !err.stderr) {
        stdout = typeof err.stdout === 'string' ? err.stdout : '';
      } else {
        throw err;
      }
    }
    const matches = [];
    let total = 0;
    let truncated = false;
    // rg 的 --max-count 是「每文件」上限，所以这里只把输出当作候选，
    // 过滤（未跟踪、凭据、docs-only）后再统一计数，避免两个引擎口径不同。
    const allowed = await getTracked();
    const perFile = new Map();
    const oversizedSeen = new Set();
    // 候选阶段已经判过「是否含 NUL」；这里按需复核，避免对同一文件重复扫全文。
    const binaryChecked = new Map();
    const binarySeen = new Set();
    for (const rawLine of stdout.split('\n')) {
      if (!rawLine) continue;
      let event;
      try {
        event = JSON.parse(rawLine);
      } catch {
        continue;
      }
      if (event.type !== 'match') continue;
      const rel = toRelFromRgPath(event.data?.path?.text ?? '');
      if (!rel) continue;
      if (hasBinaryExtension(rel)) continue;
      if (isCredentialFile(rel)) continue;
      if (allowed && !allowed.has(rel)) continue;
      if (mode === 'docs-only' && !isDocFile(rel)) continue;
      if (symlinkedDocToSource(rel)) continue;
      // 与 JS 引擎同口径：read_file 读不了的文件，搜索结果里也不出现。
      // rg 的 --max-filesize 与二进制检测在 path 直接点名文件时都会被忽略，所以这里逐条兜住。
      if (isOversizedFile(rel)) {
        oversizedSeen.add(rel);
        continue;
      }
      let isText = binaryChecked.get(rel);
      if (isText === undefined) {
        const abs = path.join(realRoot, rel);
        let size = 0;
        try {
          size = fs.statSync(abs).size;
        } catch {
          size = 0;
        }
        isText = (await classifySearchCandidate(rel, abs, size)).allowed;
        binaryChecked.set(rel, isText);
      }
      if (!isText) {
        binarySeen.add(rel);
        continue;
      }
      total += 1;
      perFile.set(rel, (perFile.get(rel) ?? 0) + 1);
      const text = String(event.data?.lines?.text ?? '').replace(/\n$/, '');
      if (matches.length < maxMatches) {
        matches.push({
          path: rel,
          line: event.data.line_number,
          text: clipLine(text.trimEnd(), cfg.searchMaxLineLength),
        });
      } else {
        truncated = true;
      }
    }
    // 某个文件正好打满每文件上限时，它后面可能还有匹配没被 rg 返回，如实标记。
    for (const count of perFile.values()) {
      if (count >= maxMatches) truncated = true;
    }
    // rg 在目录遍历时会跳过超限与二进制文件，这些文件不会出现在它的输出里；
    // 用共享候选的计数覆盖，避免漏报。
    return {
      matches,
      total,
      truncated,
      skippedOversized: Math.max(oversizedSeen.size, candidatesSkippedOversized),
      skippedBinary: Math.max(binarySeen.size, candidatesSkippedBinary),
    };
  }

  /** 该文件是否超过流式上限（read_file 同样读不了它）。 */
  function isOversizedFile(rel) {
    try {
      return fs.statSync(path.join(realRoot, rel)).size > Math.max(cfg.fileMaxBytes, cfg.streamMaxBytes);
    } catch {
      return false;
    }
  }

  /**
   * 统计每个候选文件的命中行数（精确值，不受 maxMatches 截断影响）。
   * 两个引擎口径一致：rg 用 `--count`（每文件匹配行数），JS 逐行计数；
   * 都只在共享候选集合里取数，因此 tracked / 凭据 / docs-only / 二进制 / 超限过滤完全相同。
   * @returns {Promise<Map<string, number>>} 相对路径 → 命中行数（只含 > 0 的文件）
   */
  async function countHitsPerFile({ pattern, scopeRel, scopeIsFile, globExpanded, regex, caseSensitive, candidates }) {
    const candidateSet = new Set(candidates);
    const counts = new Map();

    if (useRipgrep && !scopeIsFile && mode !== 'docs-only') {
      try {
        const ignoreDirs = new Set([...HARD_IGNORE_DIRS, ...(await getIgnoreDirs())]);
        const args = ['--count', '--null', '--no-heading', '--no-messages', '--hidden'];
        args.push('--max-filesize', String(Math.max(cfg.fileMaxBytes, cfg.streamMaxBytes)));
        if (!regex) args.push('--fixed-strings');
        if (!caseSensitive) args.push('--ignore-case');
        for (const name of ignoreDirs) {
          args.push('--glob', `!${name}/**`, '--glob', `!${name}`);
        }
        if (globExpanded) {
          for (const branch of globExpanded) args.push('--glob', branch);
        }
        args.push('--regexp', pattern, '--', scopeRel === '.' ? '.' : `./${scopeRel}`);
        let stdout;
        try {
          ({ stdout } = await execFileAsync('rg', args, {
            cwd: realRoot,
            timeout: cfg.rgTimeoutMs,
            maxBuffer: 16 * 1024 * 1024,
          }));
        } catch (err) {
          if (err.code === 1 && !err.stderr) {
            stdout = typeof err.stdout === 'string' ? err.stdout : '';
          } else {
            throw err;
          }
        }
        for (const rawLine of stdout.split('\n')) {
          if (!rawLine) continue;
          // 形如 `path\0count`；path 里可能含冒号与空格，所以按 NUL 切分而不是冒号。
          const sep = rawLine.lastIndexOf('\u0000');
          if (sep === -1) continue;
          const rel = toRelFromRgPath(rawLine.slice(0, sep));
          const count = Number(rawLine.slice(sep + 1));
          if (!rel || !candidateSet.has(rel) || !Number.isFinite(count) || count <= 0) continue;
          counts.set(rel, count);
        }
        return counts;
      } catch {
        // rg 不可用或调用失败：回落到 JS 计数，保持口径一致。
      }
    }

    const matcher = buildMatcher(pattern, { regex, caseSensitive }, cfg.searchMaxPatternLength);
    const streamMax = Math.max(cfg.fileMaxBytes, cfg.streamMaxBytes);
    for (const rel of candidates) {
      const abs = path.join(realRoot, rel);
      let size = 0;
      try {
        size = fs.statSync(abs).size;
      } catch {
        continue;
      }
      let count = 0;
      try {
        if (size > cfg.fileMaxBytes && size <= streamMax) {
          const stream = fs.createReadStream(abs, { encoding: 'utf8', highWaterMark: 64 * 1024 });
          const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
          try {
            for await (const line of rl) {
              if (matcher.test(line)) count += 1;
            }
          } finally {
            rl.close();
            stream.destroy();
          }
        } else {
          const buffer = await fsp.readFile(abs);
          if (!isProbablyText(buffer)) continue;
          for (const line of buffer.toString('utf8').split('\n')) {
            if (matcher.test(line)) count += 1;
          }
        }
      } catch {
        continue;
      }
      if (count > 0) counts.set(rel, count);
    }
    return counts;
  }

  async function searchWithJs({ pattern, scopeRel, scopeIsFile, globMatcher, regex, caseSensitive, maxMatches, candidates }) {
    const matcher = buildMatcher(pattern, { regex, caseSensitive }, cfg.searchMaxPatternLength);
    const { files, truncated: walkTruncated, skippedNonDoc, skippedOversized, skippedBinary } =
      candidates ?? (await collectCandidates(scopeRel, scopeIsFile, globMatcher));
    const matches = [];
    let total = 0;
    let truncated = walkTruncated;
    const streamMax = Math.max(cfg.fileMaxBytes, cfg.streamMaxBytes);
    for (const rel of files) {
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }
      const abs = path.join(realRoot, rel);
      let size = 0;
      try {
        size = fs.statSync(abs).size;
      } catch {
        continue;
      }
      // 大文本文件流式逐行搜索：与 rg 同一批候选、同一套上限，不整文件进内存。
      if (size > cfg.fileMaxBytes && size <= streamMax) {
        const remaining = maxMatches - matches.length;
        const streamed = await streamSearchLines(abs, matcher, {
          maxMatches: remaining,
          maxLineLength: cfg.searchMaxLineLength,
        });
        total += streamed.total;
        for (const hit of streamed.lines) matches.push({ path: rel, line: hit.line, text: hit.text });
        if (streamed.truncated) truncated = true;
        continue;
      }
      let text;
      try {
        const buffer = await fsp.readFile(abs);
        if (!isProbablyText(buffer)) continue;
        text = buffer.toString('utf8');
      } catch {
        continue;
      }
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (!matcher.test(lines[i])) continue;
        total += 1;
        if (matches.length < maxMatches) {
          matches.push({ path: rel, line: i + 1, text: clipLine(lines[i].trimEnd(), cfg.searchMaxLineLength) });
        } else {
          truncated = true;
          break;
        }
      }
    }
    return { matches, total, truncated, scannedFiles: files.length, skippedNonDoc, skippedOversized, skippedBinary };
  }

  async function toolSearchText(args = {}) {
    // regex 是否被调用方显式传入：省略时允许自动正则回退，显式 false 时保持纯字面量语义。
    const regexRequested = args.regex;
    const {
      pattern,
      path: scopePath = '.',
      glob = null,
      regex = false,
      caseSensitive = false,
      maxMatches = cfg.searchMaxMatches,
    } = args;
    const scopeRel = normalizeRelPath(scopePath);
    const resolved = resolveInsideRepo(realRoot, scopeRel);
    let stat;
    try {
      stat = await fsp.stat(resolved.abs);
    } catch {
      throw new ToolError('NOT_FOUND', `仓库内没有这个路径：${scopeRel}`);
    }
    if (!stat.isDirectory() && !stat.isFile()) {
      throw new ToolError('NOT_A_FILE', `不是目录或文件：${scopeRel}`);
    }
    const scopeIsFile = stat.isFile();
    const limit = Math.min(Math.max(1, maxMatches), cfg.searchMaxMatches);
    // 先在程序内校验 pattern，避免把非法输入直接交给 rg。
    buildMatcher(pattern, { regex, caseSensitive }, cfg.searchMaxPatternLength);
    // glob 只接受正向匹配：取反写法在两个引擎里语义不同，直接拒绝。
    if (glob !== null && glob !== undefined && (String(glob).startsWith('!') || String(glob).includes('\n'))) {
      throw new ToolError('INVALID_GLOB', 'glob 只支持正向匹配，不支持以 ! 开头的排除写法');
    }
    // 花括号展开与畸形写法都在这里判定：非法 glob 抛 INVALID_GLOB，
    // rg 与 JS 引擎拿到的是同一份展开后的分支。
    let globMatcher = null;
    let globExpanded = null;
    if (glob !== null && glob !== undefined) {
      try {
        const compiled = compileGlob(String(glob));
        globMatcher = compiled;
        globExpanded = compiled.expanded;
      } catch (err) {
        if (err instanceof GlobError) throw new ToolError('INVALID_GLOB', err.message);
        throw err;
      }
    }

    const options = {
      pattern,
      scopeRel,
      scopeIsFile,
      glob,
      globMatcher,
      globExpanded,
      regex,
      caseSensitive,
      maxMatches: limit,
    };
    // 候选集合只遍历一次，两个引擎共用：超限文件的计数与名单因此完全一致，
    // 不会因为 rg 的 --max-filesize 在「path 点名文件」时失效而出现口径分叉。
    const candidates = await collectCandidates(scopeRel, scopeIsFile, globMatcher);
    const runSearch = async (searchOptions) => {
      // docs-only 需要与 JS 遍历一致的文档判定，直接走 JS 引擎。
      if (useRipgrep && !scopeIsFile && mode !== 'docs-only') {
        try {
          const ignoreDirs = new Set([...HARD_IGNORE_DIRS, ...(await getIgnoreDirs())]);
          const rgResult = await searchWithRipgrep({
            ...searchOptions,
            ignoreDirs,
            candidatesSkippedOversized: candidates.skippedOversized ?? 0,
            candidatesSkippedBinary: candidates.skippedBinary ?? 0,
          });
          return { result: rgResult, engine: 'ripgrep', fallbackReason: null };
        } catch (err) {
          const reason = err.code === 'ENOENT' ? '未安装 rg' : `rg 调用失败（${err.code ?? err.message}）`;
          return { result: await searchWithJs({ ...searchOptions, candidates }), engine: 'js', fallbackReason: reason };
        }
      }
      return { result: await searchWithJs({ ...searchOptions, candidates }), engine: 'js', fallbackReason: null };
    };

    let { result, engine, fallbackReason } = await runSearch(options);
    stats.searches += 1;
    // 搜索命中的文件也算「模型见过」：它据此写出的尾部路径引用可以消歧。
    for (const m of result.matches) {
      if (m && typeof m.path === 'string') stats.pathsSeen.add(m.path);
    }

    const response = {
      ok: true,
      mode,
      engine,
      fallbackReason,
      pattern,
      path: scopeRel,
      glob,
      regex,
      caseSensitive,
      matches: result.matches,
      count: result.matches.length,
      totalMatches: result.total,
      truncated: result.truncated,
      limits: { maxMatches: limit, maxLineLength: cfg.searchMaxLineLength },
      hint:
        mode === 'docs-only'
          ? 'docs-only 模式只搜索文档类文件（README、docs/、*.md、*.rst、*.txt 等）。'
          : '用 read_file 打开关键行号，确认上下文后再下结论。',
    };

    // 字面量搜到 0 条、pattern 又明显带正则结构时，自动按安全正则重跑一次。
    // 只有调用方没有显式传 regex:false 时才回退；显式传 false 保持纯字面量语义。
    if (!regex && regexRequested === undefined && result.total === 0 && looksLikeRegexPattern(pattern)) {
      let retry;
      try {
        // 无论走哪个引擎，先用同一套护栏校验正则语法与 ReDoS 风险。
        buildMatcher(pattern, { regex: true, caseSensitive }, cfg.searchMaxPatternLength);
        retry = await runSearch({ ...options, regex: true });
      } catch (err) {
        // 非法正则或被 ReDoS 护栏拒绝：如实保持 0 条，不让整次工具调用失败。
        response.fallbackUsed = 'regex-rejected';
        response.fallbackNote =
          `pattern 含正则结构，但按正则重跑被拒绝（${err.message ?? '未知原因'}）。` +
          '本次结果仍是字面量搜索的 0 条；0 条不代表仓库里没有该内容，请改写 pattern 后重试。';
      }
      if (retry && retry.result.total > 0) {
        result = retry.result;
        engine = retry.engine;
        fallbackReason = retry.fallbackReason;
        response.engine = engine;
        response.fallbackReason = fallbackReason;
        response.regex = true;
        response.fallbackUsed = 'regex';
        response.fallbackNote =
          `未传 regex 参数且字面量搜索为 0 条，已按正则表达式自动重跑并命中 ${result.total} 条。` +
          '返回的是正则匹配结果；含 | ( ) [ ] \\s \\d \\w \\b 等元字符时建议直接传 regex: true。';
        response.matches = result.matches;
        response.count = result.matches.length;
        response.totalMatches = result.total;
        response.truncated = result.truncated;
        // 回退后新命中的文件同样要记入「见过」，否则模型引用它们时无法消歧。
        for (const m of result.matches) {
          if (m && typeof m.path === 'string') stats.pathsSeen.add(m.path);
        }
      } else if (retry) {
        response.fallbackUsed = 'regex-no-match';
        response.fallbackNote =
          '未传 regex 参数；字面量搜索为 0 条，按正则重跑同样没有命中。' +
          '这只能说明本范围内没有匹配，不能单独当作「仓库里不存在」的证据。';
      }
    }

    // 命中被截断时给出目录分布：按前两级目录统计「全部命中」，最多前 8 个目录。
    // 模型据此下一轮直接锁定子目录，不必再盲搜整个仓库。
    if (response.truncated) {
      try {
        const perFileCounts = await countHitsPerFile({
          pattern,
          scopeRel,
          scopeIsFile,
          globExpanded,
          regex: response.regex === true,
          caseSensitive,
          candidates: candidates.files,
        });
        const byDir = new Map();
        let counted = 0;
        for (const [rel, count] of perFileCounts) {
          const key = directoryKey(rel);
          byDir.set(key, (byDir.get(key) ?? 0) + count);
          counted += count;
        }
        const top = [...byDir.entries()]
          .map(([dir, hits]) => ({ dir, hits }))
          .sort((a, b) => (b.hits - a.hits) || a.dir.localeCompare(b.dir))
          .slice(0, cfg.hitsByDirMaxDirs);
        if (top.length > 0) {
          response.hitsByDir = top;
          // hitsByDir 是精确统计（不受 rg --max-count 每文件上限影响），
          // 而 totalMatches 在 rg 下会被每文件上限压低。两者不一致时以精确值为准并说明，
          // 否则模型会看到「共 839 条」与 totalMatches 539 并存而无法判断。
          response.hitsByDirTotal = counted;
          response.hitsByDirNote =
            `命中超过 maxMatches（${limit}），本次只返回前 ${response.count} 条具体命中。` +
            `hitsByDir 按前两级目录统计全范围内的命中分布（精确值，共 ${counted} 条），` +
            (counted !== response.totalMatches
              ? `比 totalMatches（${response.totalMatches}）更完整：后者受每文件匹配上限影响。`
              : '') +
            '下一轮请把 path 限定到命中最多的子目录再搜。';
        }
      } catch {
        // 目录分布只是辅助信息：统计失败不影响已得到的命中结果。
      }
    }

    // docs-only 假象说明：目标范围里的非文档文件被整体跳过，0 条不代表仓库里没有该内容。
    if (mode === 'docs-only' && result.skippedNonDoc > 0) {
      response.skippedNonDocScope = true;
      response.scannedDocFiles = result.scannedFiles;
      response.skippedNonDocFiles = result.skippedNonDoc;
      response.scopeNote =
        `docs-only 模式已跳过目标范围内 ${result.skippedNonDoc} 个非文档文件，` +
        `实际只扫描了 ${result.scannedFiles} 个文档类文件。` +
        '0 条结果不代表仓库中不存在该内容；需要查源码或语言包时请改用 docs-and-source 模式。';
    }

    // 体积上限假象说明：范围内的文件超过流式上限时，两个引擎都跳过它，
    // 但 read_file 同样读不了它。必须明说，否则「0 条」会被当成「仓库里没有」。
    if (result.skippedOversized > 0) {
      response.skippedOversizedFiles = result.skippedOversized;
      const streamMax = Math.max(cfg.fileMaxBytes, cfg.streamMaxBytes);
      const sizeNote =
        `目标范围内有 ${result.skippedOversized} 个文件超过 ${streamMax} 字节上限，本次没有搜索它们，` +
        'read_file 也读不了这些文件。' +
        '0 条结果不代表这些文件里没有该内容；请改用更具体的 path 缩小范围，或直接引用文档中明确写出的行号并说明未能核实。';
      response.scopeNote = response.scopeNote ? `${response.scopeNote}${sizeNote}` : sizeNote;
    }

    // 空 glob 假象说明：qa-pilot-followup §5.4 记录过 `*.{md,txt}` 按字面量匹配、
    // 实际扫了 0 个文件却没有任何提示的独立缺陷。glob 本身合法时，只要它在这个范围里
    // 一个候选文件都没匹配到，就明确告诉调用方「0 条不等于仓库里没有」。
    if (globMatcher) {
      let scanned = typeof result.scannedFiles === 'number' ? result.scannedFiles : null;
      if (scanned === null && result.total === 0) {
        // rg 不报告自己扫描了多少文件；只在「0 结果」这条路径上补一次只读目录遍历，
        // 拿到与 JS 引擎同口径的确切候选文件数。
        const { files } = await collectCandidates(scopeRel, scopeIsFile, globMatcher);
        scanned = files.length;
      }
      if (scanned === 0) {
        response.emptyGlobScope = true;
        response.scannedFiles = 0;
        const globNote =
          `glob「${glob}」在目标范围（${scopeRel}）内没有匹配到任何候选文件，本次实际扫描了 0 个文件。` +
          '0 条结果不代表仓库中无此内容：' +
          (globExpanded && globExpanded.length > 1
            ? `该 glob 已展开为 ${globExpanded.length} 个分支（${globExpanded.join('、')}），都没有匹配到文件。`
            : '请检查扩展名与路径写法（例如用 `**/*.md` 匹配子目录，或确认范围内确实有这类文件）。');
        // docs-only 下「glob 命中了文件但全是源码」会同时触发上一条说明：两条都要保留。
        response.scopeNote = response.scopeNote ? `${response.scopeNote}${globNote}` : globNote;
      }
    }

    return response;
  }

  /**
   * 核实一条引用：路径必须存在且是文本文件，行号必须在文件范围内。
   * 不消耗工具预算；docs-only 下同样不允许核实源码文件。
   */
  async function verifyCitation(relPath, startLine = null, endLine = null) {
    let resolved;
    try {
      resolved = resolveInsideRepo(realRoot, relPath);
    } catch (err) {
      return { ok: false, reason: err.code ?? 'INVALID_PATH', message: err.message };
    }
    let totalLines;
    try {
      const info = await assertReadableFile(resolved.rel, { requireDoc: mode === 'docs-only' });
      if (info.needsStreaming) {
        // 大文本文件：只流式数行数，不把内容读进内存。
        if (!(await streamHasNoNul(info.abs))) {
          return { ok: false, rel: resolved.rel, reason: 'BINARY_FILE', message: `文件内容不是文本：${resolved.rel}` };
        }
        totalLines = await streamCountLines(info.abs);
      } else {
        const buffer = await fsp.readFile(info.abs);
        if (!isProbablyText(buffer)) {
          return { ok: false, rel: resolved.rel, reason: 'BINARY_FILE', message: `文件内容不是文本：${resolved.rel}` };
        }
        totalLines = countTextLines(buffer.toString('utf8'));
      }
    } catch (err) {
      return { ok: false, reason: err.code ?? 'UNREADABLE', message: err.message };
    }
    if (startLine !== null) {
      if (startLine < 1 || startLine > totalLines) {
        return {
          ok: false,
          rel: resolved.rel,
          reason: 'LINE_OUT_OF_RANGE',
          message: `行号 ${startLine} 超出文件范围（共 ${totalLines} 行）`,
        };
      }
      if (endLine !== null && (endLine < startLine || endLine > totalLines)) {
        return {
          ok: false,
          rel: resolved.rel,
          reason: 'LINE_OUT_OF_RANGE',
          message: `结束行 ${endLine} 超出范围（共 ${totalLines} 行）`,
        };
      }
    }
    return { ok: true, rel: resolved.rel, totalLines };
  }

  /**
   * 找出仓库内 basename 相同的可读文件，供「回答里只写了文件名」的引用消歧。
   * 与搜索/读取走同一套过滤：忽略目录、凭据类文件、二进制扩展名、未跟踪文件，
   * docs-only 下只保留文档类文件。不消耗工具预算。
   * @returns {Promise<string[]>} 相对仓库根的路径，按字典序排列
   */
  async function findFilesByBasename(basename) {
    if (typeof basename !== 'string' || basename === '' || basename.includes('/')) return [];
    const ignore = await getIgnoreDirs();
    const tracked = await getTracked();
    const matches = [];
    const stack = ['.'];
    let nodes = 0;
    while (stack.length > 0) {
      const rel = stack.pop();
      let entries;
      try {
        entries = await fsp.readdir(path.join(realRoot, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        nodes += 1;
        if (nodes > cfg.walkMaxNodes) {
          stack.length = 0;
          break;
        }
        const childRel = rel === '.' ? entry.name : `${rel}/${entry.name}`;
        if (entry.isDirectory()) {
          if (!isIgnoredDir(entry.name, ignore)) stack.push(childRel);
          continue;
        }
        if (!entry.isFile()) continue;
        if (entry.name !== basename) continue;
        if (hasBinaryExtension(childRel)) continue;
        if (isCredentialFile(childRel)) continue;
        if (tracked && !tracked.has(childRel)) continue;
        if (mode === 'docs-only' && !isDocFile(childRel)) continue;
        matches.push(childRel);
      }
    }
    return matches.sort();
  }

  /**
   * 找出仓库内「路径以给定后缀结尾」的可读文件，供「回答里只写了尾部路径」的引用消歧。
   * 例如模型写 `core-runtime/router-plugin.ts:1068`，仓库里的完整路径是
   * `packages/core/src/gateway/core-runtime/router-plugin.ts`。
   * 后缀必须按 `/` 分段匹配，避免 `bar.ts` 匹配到 `foobar.ts`。
   * 过滤口径与 findFilesByBasename 相同。不消耗工具预算。
   * @returns {Promise<string[]>} 相对仓库根的路径，按字典序排列
   */
  async function findFilesByPathSuffix(suffix) {
    if (typeof suffix !== 'string' || suffix === '' || suffix.startsWith('/') || suffix.endsWith('/')) return [];
    const segments = suffix.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return [];
    const ignore = await getIgnoreDirs();
    const tracked = await getTracked();
    const matches = [];
    const stack = ['.'];
    let nodes = 0;
    while (stack.length > 0) {
      const rel = stack.pop();
      let entries;
      try {
        entries = await fsp.readdir(path.join(realRoot, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        nodes += 1;
        if (nodes > cfg.walkMaxNodes) {
          stack.length = 0;
          break;
        }
        const childRel = rel === '.' ? entry.name : `${rel}/${entry.name}`;
        if (entry.isDirectory()) {
          if (!isIgnoredDir(entry.name, ignore)) stack.push(childRel);
          continue;
        }
        if (!entry.isFile()) continue;
        const parts = childRel.split('/');
        if (parts.length < segments.length) continue;
        if (!segments.every((segment, index) => parts[parts.length - segments.length + index] === segment)) continue;
        if (hasBinaryExtension(childRel)) continue;
        if (isCredentialFile(childRel)) continue;
        if (tracked && !tracked.has(childRel)) continue;
        if (mode === 'docs-only' && !isDocFile(childRel)) continue;
        matches.push(childRel);
      }
    }
    return matches.sort();
  }

  const tools = {
    find_docs: {
      description:
        '查找仓库里的 README 与文档入口（docs/、用户手册、指南、CHANGELOG、安装与排障说明等），用于先确认用户可见的入口。' +
        '结果按「新手入口优先」排序：根目录 README（含多语言版本）、用户手册/指南/快速开始/FAQ/配置文档在前，' +
        '更新日志、发布说明、归档、提案类在后。' +
        '文档数超过上限时返回值带 directorySummary（按前两级目录统计文档分布），可据此再用 list_files 或 search_text 定位子目录。' +
        '文档类文件包括 .md/.mdx/.rst/.adoc/.txt 以及文档目录下的 .astro 等文档站页面。',
      parameters: {
        type: 'object',
        properties: {
          maxResults: {
            type: 'integer',
            minimum: 1,
            maximum: TOOL_LIMITS.findDocsMaxEntries,
            description: '最多返回多少条，默认 40',
          },
        },
        additionalProperties: false,
      },
      handler: toolFindDocs,
    },
    list_files: {
      description: '列出仓库内某个目录的文件与子目录（已过滤 .git、node_modules 等噪音）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '仓库内相对目录，默认 "." 表示仓库根' },
          depth: { type: 'integer', minimum: 1, maximum: TOOL_LIMITS.listMaxDepth, description: '递归深度，默认 2' },
          maxEntries: {
            type: 'integer',
            minimum: 1,
            maximum: TOOL_LIMITS.listMaxEntries,
            description: '最多返回多少条，默认 200',
          },
        },
        additionalProperties: false,
      },
      handler: toolListFiles,
    },
    search_text: {
      description:
        '在仓库内按关键字或正则搜索文本，返回文件路径、行号与该行内容。' +
        'pattern 含 | ( ) [ ] \\s \\d \\w \\b 等正则元字符时必须传 regex: true，否则默认按字面量搜索会得到 0 条。' +
        '省略 regex 且字面量搜到 0 条时会自动按正则重跑一次，并在结果里标注 fallbackUsed。' +
        'docs-only 模式只搜索文档类文件。' +
        '命中被 maxMatches 截断时返回值带 hitsByDir（按前两级目录统计全部命中的分布），下一轮可据此把 path 限定到命中最多的子目录。' +
        '两个引擎口径一致：1MB～8MB 的纯文本文件照常搜索，超过 8MB 或含 NUL 字节的二进制文件一律跳过并计入 skippedOversizedFiles。' +
        '同一会话内完全相同的调用不会重复扫描，直接返回上次结果并标注 duplicateCall。',
      parameters: {
        type: 'object',
        properties: {
          pattern: {
            type: 'string',
            description:
              '要搜索的关键字（默认按字面量）或正则表达式。含 | ( ) [ ] \\s \\d \\w \\b 等元字符时请同时传 regex: true',
          },
          path: { type: 'string', description: '限定搜索范围到某个目录或文件，默认整个仓库' },
          glob: {
            type: 'string',
            description:
              '限定文件名，例如 "*.js"、"src/**/*.js" 或 "*.{md,txt}"。支持一层无嵌套的花括号展开（逗号分隔）；' +
              '不支持嵌套花括号、不含逗号的花括号（如 "{src}"）与取反写法（"!src/**"）。' +
              '若 glob 在范围内没有匹配到任何文件，返回值会带 emptyGlobScope 与 scopeNote。',
          },
          regex: {
            type: 'boolean',
            description:
              'pattern 是否按正则表达式解释，默认 false（字面量）。省略时若字面量搜到 0 条且 pattern 含正则元字符，会自动按正则重跑一次；显式传 false 则只按字面量搜索',
          },
          caseSensitive: { type: 'boolean', description: '是否区分大小写，默认 false' },
          maxMatches: {
            type: 'integer',
            minimum: 1,
            maximum: TOOL_LIMITS.searchMaxMatches,
            description: '最多返回多少条匹配，默认 40',
          },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
      handler: toolSearchText,
    },
    read_file: {
      description:
        '读取仓库内文本文件的指定行范围，输出带行号的内容。docs-only 模式只允许读取文档类文件。' +
        '1MB～8MB 的大文本文件按流式逐行读取，只返回目标区间（返回值带 streamed: true）；' +
        '超过 8MB 的文件与含 NUL 字节的二进制文件一律拒绝（FILE_TOO_LARGE / BINARY_FILE）。' +
        '单次受行数上限（400 行）与总字符上限约束，被截断时 truncated 为 true。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '仓库内相对文件路径' },
          startLine: { type: 'integer', minimum: 1, description: '起始行，默认 1' },
          endLine: { type: 'integer', minimum: 1, description: '结束行，默认读取到上限' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      handler: toolReadFile,
    },
  };

  // 同一会话内完全相同的只读调用（工具名 + 规范化参数）只真正执行一次：
  // 重复调用直接返回上次结果并标注 duplicateCall，不重复做磁盘扫描。
  // 仍然计入轮次预算（budgetGuard 先行），防止模型靠重复调用死循环。
  const callCache = new Map();
  const DUPLICATE_CALL_HINT =
    '本次调用与此前完全相同，请基于已有结果换关键词、缩小目录或直接总结作答。';

  /**
   * 规范化参数为稳定键：键排序，并把「省略」与「显式传默认值」视为同一次调用。
   * 省略 maxMatches 与显式传 40 是同一个请求，不能因为写法不同就重新扫盘。
   */
  function callCacheKey(name, args) {
    const defaults = TOOL_ARG_DEFAULTS[name] ?? {};
    const keys = new Set([...Object.keys(args ?? {}), ...Object.keys(defaults)]);
    const pairs = [...keys].sort().map((key) => [key, args?.[key] ?? defaults[key] ?? null]);
    return JSON.stringify([name, pairs]);
  }

  async function call(name, args = {}) {
    // 用 hasOwn 判断，避免 __proto__ / constructor / toString 之类名字绕过「未知工具」检查。
    if (typeof name !== 'string' || !Object.hasOwn(tools, name)) {
      throw new ToolError('UNKNOWN_TOOL', `未知工具：${name}`);
    }
    budgetGuard();
    const tool = tools[name];
    const validated = validateToolArgs(name, args, tool.parameters);
    const key = callCacheKey(name, validated);
    if (callCache.has(key)) {
      const previous = callCache.get(key);
      return {
        ...previous,
        duplicateCall: true,
        duplicateCallNote: DUPLICATE_CALL_HINT,
      };
    }
    const result = await tool.handler(validated);
    callCache.set(key, result);
    return result;
  }

  function toolSchemas() {
    return Object.entries(tools).map(([name, tool]) => ({
      type: 'function',
      function: { name, description: tool.description, parameters: tool.parameters },
    }));
  }

  function usageSummary() {
    return {
      toolCalls: stats.toolCalls,
      maxToolCalls: cfg.maxToolCalls,
      filesRead: [...stats.filesRead],
      searches: stats.searches,
    };
  }

  /**
   * 本轮工具输出里出现过的仓库路径（find_docs / list_files 条目、search_text 命中文件、read_file 目标）。
   * 引用消歧只能落到这些路径上：模型没见过的文件不应被当成它引用的对象。
   */
  function observedPaths() {
    return [...stats.pathsSeen];
  }

  return {
    mode,
    root: realRoot,
    limits: cfg,
    tools,
    toolNames: Object.keys(tools),
    call,
    toolSchemas,
    usageSummary,
    verifyCitation,
    findFilesByBasename,
    findFilesByPathSuffix,
    observedPaths,
    isDocFile,
  };
}
