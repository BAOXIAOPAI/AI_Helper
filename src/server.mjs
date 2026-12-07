// 本地极简 Web 服务：只监听 127.0.0.1，提供静态页面、/api/health、/api/ask、
// /api/ask/stream（SSE 实时进度）、/api/config（本机 BYOK 配置），
// 以及只读的 /api/repos（本机已缓存仓库快捷列表）与 /api/runs（本地问答归档浏览）。
// 参数由服务端严格校验；问答本身复用 qa.mjs 的只读工具循环。
import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  loadDotEnv,
  readConfig,
  describeConfig,
  askQuestion,
  redactSecrets,
  MAX_HISTORY_TURNS,
  MAX_HISTORY_QUESTION_LENGTH,
  MAX_HISTORY_ANSWER_LENGTH,
} from './qa.mjs';
import { DEFAULT_MODE, MODES } from './tools.mjs';
import { parseGithubUrl, probeRepoHead } from './repo.mjs';
import { createConfigStore, validateConfigInput, ConfigStoreError } from './config-store.mjs';

const WEB_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web');
const MAX_BODY_BYTES = 16 * 1024;
const MAX_QUESTION_LENGTH = 4000;
const MAX_REPO_LENGTH = 300;
// 历史归档列表最多返回条数；文件读取上限防止一个巨大的 .json 撑爆响应。
const MAX_RUN_LIST = 30;
const MAX_RUN_FILE_BYTES = 4 * 1024 * 1024;
// 归档文件名白名单：与 saveRun 的 timestampForFile() 输出同形（`<ISO>.json`，冒号与点换成 -）。
// 不含 `/`、不含 `..` 之外的可组合字符，因此不可能越出 .local/qa-runs/。
const RUN_ID_PATTERN = /^[A-Za-z0-9._-]+\.json$/;

const STATIC_FILES = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
  ['/i18n.js', { file: 'i18n.js', type: 'text/javascript; charset=utf-8' }],
  ['/redact.js', { file: 'redact.js', type: 'text/javascript; charset=utf-8' }],
  ['/markdown.js', { file: 'markdown.js', type: 'text/javascript; charset=utf-8' }],
  ['/styles.css', { file: 'styles.css', type: 'text/css; charset=utf-8' }],
]);

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, 'BODY_TOO_LARGE', `请求体超过 ${MAX_BODY_BYTES} 字节`);
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'INVALID_BODY', '请求体必须是 JSON 对象');
    }
    return parsed;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'INVALID_JSON', '请求体不是合法 JSON');
  }
}

/**
 * 校验追问上下文。严格模式：任何不合法输入都报 400，不做截断 ——
 * 界面上每轮只提交它实际展示的条数，收到非法 history 说明请求不是本页面发的。
 */
function validateHistory(history) {
  if (history === undefined || history === null) return [];
  if (!Array.isArray(history)) {
    throw new HttpError(400, 'INVALID_HISTORY', 'history 必须是数组');
  }
  if (history.length > MAX_HISTORY_TURNS) {
    throw new HttpError(400, 'INVALID_HISTORY', `history 最多 ${MAX_HISTORY_TURNS} 轮`);
  }
  return history.map((item, index) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpError(400, 'INVALID_HISTORY', `history[${index}] 必须是对象`);
    }
    const unknown = Object.keys(item).filter((key) => key !== 'question' && key !== 'answer');
    if (unknown.length > 0) {
      throw new HttpError(400, 'INVALID_HISTORY', `history[${index}] 含不接受字段：${unknown.join('、')}`);
    }
    if (typeof item.question !== 'string' || typeof item.answer !== 'string') {
      throw new HttpError(400, 'INVALID_HISTORY', `history[${index}] 的 question 与 answer 必须是字符串`);
    }
    const question = item.question.trim();
    const answer = item.answer.trim();
    if (!question || !answer) {
      throw new HttpError(400, 'INVALID_HISTORY', `history[${index}] 的 question 与 answer 不能为空`);
    }
    if (question.length > MAX_HISTORY_QUESTION_LENGTH) {
      throw new HttpError(400, 'INVALID_HISTORY', `history[${index}] 的 question 超过 ${MAX_HISTORY_QUESTION_LENGTH} 字符`);
    }
    if (answer.length > MAX_HISTORY_ANSWER_LENGTH) {
      throw new HttpError(400, 'INVALID_HISTORY', `history[${index}] 的 answer 超过 ${MAX_HISTORY_ANSWER_LENGTH} 字符`);
    }
    return { question, answer };
  });
}

/** 校验 /api/ask 的参数；任何不合法输入都抛 400。 */
export function validateAskRequest(body) {
  const allowed = new Set(['repo', 'ref', 'mode', 'question', 'save', 'history']);
  const unknown = Object.keys(body).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new HttpError(400, 'UNKNOWN_FIELD', `不接受这些字段：${unknown.join('、')}`);
  }

  const repo = typeof body.repo === 'string' ? body.repo.trim() : '';
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  const ref = body.ref === undefined || body.ref === null || body.ref === '' ? null : body.ref;
  const mode = body.mode === undefined || body.mode === null || body.mode === '' ? DEFAULT_MODE : body.mode;
  const save = body.save === true;
  const history = validateHistory(body.history);

  if (!repo) throw new HttpError(400, 'MISSING_REPO', '请填写 GitHub 仓库链接或本地仓库目录');
  if (repo.length > MAX_REPO_LENGTH) {
    throw new HttpError(400, 'REPO_TOO_LONG', `仓库参数超过 ${MAX_REPO_LENGTH} 字符`);
  }
  if (ref !== null && typeof ref !== 'string') {
    throw new HttpError(400, 'INVALID_REF', 'ref 必须是字符串');
  }
  if (ref !== null && ref.length > 120) {
    throw new HttpError(400, 'INVALID_REF', 'ref 超过 120 字符');
  }
  if (typeof mode !== 'string' || !MODES.includes(mode)) {
    throw new HttpError(400, 'INVALID_MODE', `mode 只能是 ${MODES.join(' 或 ')}`);
  }
  if (!question) throw new HttpError(400, 'MISSING_QUESTION', '请填写问题');
  if (question.length > MAX_QUESTION_LENGTH) {
    throw new HttpError(400, 'QUESTION_TOO_LONG', `问题超过 ${MAX_QUESTION_LENGTH} 字符`);
  }
  if (body.save !== undefined && typeof body.save !== 'boolean') {
    throw new HttpError(400, 'INVALID_SAVE', 'save 必须是布尔值');
  }
  return { repo, ref, mode, question, save, history };
}

function mapError(err) {
  const code = err.code ?? 'ERROR';
  const statusByCode = {
    CONFIG_MISSING: 503,
    CONFIG_INVALID: 400,
    TIMEOUT: 504,
    NETWORK_ERROR: 502,
    HTTP_ERROR: 502,
    INVALID_RESPONSE: 502,
    MAX_ROUNDS: 504,
    CANCELLED: 499,
    INVALID_QUESTION: 400,
    INVALID_MODE: 400,
    INVALID_REF: 400,
    UNSUPPORTED_URL: 400,
    PATH_NOT_FOUND: 400,
    NOT_A_DIRECTORY: 400,
    EMPTY_REPO: 400,
    INVALID_REPO: 400,
    REPO_TOO_LONG: 400,
    REF_NOT_FOUND: 404,
    LOCAL_REF_MISMATCH: 409,
  };
  const status = statusByCode[code] ?? 500;
  const payload = { ok: false, error: { code, message: err.message } };
  if (err.details?.trace) {
    payload.error.trace = err.details.trace;
    payload.error.rounds = err.details.maxRounds ?? null;
  }
  return { status, payload };
}

/**
 * 只接受来自本机页面的请求。
 * - Host 必须是本机回环地址：否则攻击者可以把域名解析到 127.0.0.1 来访问这个接口（DNS 重绑定）。
 * - 浏览器页面发请求时 Origin 必须与 Host 一致；没有 Origin 的请求（curl、测试）放行。
 */
function isLoopbackHost(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader) return false;
  let hostname;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname;
  } catch {
    return false;
  }
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
}

function isAllowedOrigin(req) {
  const host = req.headers.host;
  if (!isLoopbackHost(host)) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    const parsed = new URL(origin);
    return parsed.host === host && isLoopbackHost(parsed.host);
  } catch {
    return false;
  }
}

/** 打开一条 SSE 流；已写过的连接不会重复写响应头。 */
function openEventStream(res) {
  if (res.headersSent) return;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    connection: 'keep-alive',
    // 本机回环上的 SSE 不需要代理缓冲；显式关掉以免某些本地代理把事件攒到结束才发。
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();
}

/** 写一个 SSE 事件；连接已结束或已断开时静默忽略。 */
function writeSseEvent(res, eventName, data) {
  if (res.writableEnded || res.destroyed) return false;
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

/** SSE 心跳：长时间无事件时保持连接，避免本地代理或浏览器判定超时。 */
function startSseHeartbeat(res, intervalMs = 15_000) {
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(': keep-alive\n\n');
    } catch {
      // 写失败由 close 事件处理。
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

const CONFIG_ERROR_STATUS = {
  INVALID_BODY: 400,
  UNKNOWN_FIELD: 400,
  INVALID_API_BASE: 400,
  INVALID_MODEL: 400,
  INVALID_API_KEY: 400,
  EMPTY_UPDATE: 400,
  MISSING_API_KEY: 400,
  KEYCHAIN_UNAVAILABLE: 503,
  KEYCHAIN_READ_FAILED: 503,
  KEYCHAIN_WRITE_FAILED: 503,
  KEYCHAIN_DELETE_FAILED: 503,
};

// ---- 本机只读浏览：快捷仓库列表与问答归档 ----
// 两个接口都只在 .local/ 下固定的两个子目录里读文件名，
// 绝不接受客户端传来的路径，也不扫描 .local/ 以外的任何磁盘目录。

/**
 * 校验归档 id：必须是单个 .json 文件名，不含 `/`、`\`、`..`。
 * 校验通过后才拼路径，并再确认解析结果仍在归档目录内（纵深防御）。
 */
export function resolveRunFile(runsDir, id) {
  if (typeof id !== 'string' || !id || !RUN_ID_PATTERN.test(id) || id.includes('..')) {
    throw new HttpError(400, 'INVALID_RUN_ID', '归档 ID 只能是单个 .json 文件名');
  }
  const dir = path.resolve(runsDir);
  const file = path.resolve(dir, id);
  const rel = path.relative(dir, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new HttpError(400, 'INVALID_RUN_ID', '归档 ID 只能是单个 .json 文件名');
  }
  return file;
}

/** 递归对字符串做密钥脱敏，保留结构；用于把归档内容回给页面之前。 */
function redactDeep(value, depth = 0) {
  if (depth > 8) return value;
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactDeep(item, depth + 1);
    return out;
  }
  return value;
}

/** 一条归档的列表摘要；字段缺失或类型不对时如实给 null，不猜。 */
function summarizeRun(id, record) {
  const str = (value, max) => (typeof value === 'string' && value ? value.slice(0, max) : null);
  return {
    id,
    savedAt: str(record.savedAt, 60),
    // 成功记录没有 ok 字段时按 ok: true 处理（saveRun 的成功路径不写 ok）。
    ok: record.ok !== false,
    repo: str(record.repo?.display, 200),
    mode: str(record.mode, 40),
    model: str(record.model, 120),
    question: str(record.question, 300),
    rounds: Number.isFinite(record.rounds) ? record.rounds : null,
    citationCount: Array.isArray(record.citations) ? record.citations.length : 0,
    forcedWrapUp: record.forcedWrapUp === true,
    errorCode: record.ok === false ? str(record.error?.code, 60) : null,
  };
}

/** 按修改时间倒序列出归档目录里的 .json；目录不存在时返回空列表。 */
async function listRunFiles(runsDir) {
  let entries;
  try {
    entries = await fsp.readdir(runsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !RUN_ID_PATTERN.test(entry.name) || entry.name.includes('..')) continue;
    files.push(entry.name);
  }
  // 文件名就是时间戳（saveRun 写入）：按文件名倒序即按时间倒序，且不依赖 mtime。
  files.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  return files;
}

/** 读一条归档；损坏、非 JSON、超大或不是普通文件都按「不存在」处理，不抛未捕获异常。 */
async function readRunFile(file) {
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    throw new HttpError(404, 'RUN_NOT_FOUND', '找不到这条归档');
  }
  if (!stat.isFile() || stat.size > MAX_RUN_FILE_BYTES) {
    throw new HttpError(404, 'RUN_NOT_FOUND', '找不到这条归档');
  }
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch {
    throw new HttpError(404, 'RUN_NOT_FOUND', '找不到这条归档');
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 把一个缓存目录名还原成 { owner, repo, ref }；不合法时返回 null。 */
function parseCacheKey(name) {
  const match = /^([A-Za-z0-9._-]{1,100})__([A-Za-z0-9._-]{1,100})(?:@(.+))?$/.exec(name);
  if (!match) return null;
  const [, owner, repo, ref] = match;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  // 目录名里的 ref 是 repoCacheKey() 做过字符替换的 slug，不能当真正的 ref 直接用。
  // 这里原样带出，由 probeRepoHead 在仓库里验证：能解析到 HEAD 才用，
  // 解析不到就退回标签/分支，绝不猜一个「看起来像」的 ref。
  return { owner, repo, ref: ref ?? null };
}

/**
 * 本机已缓存仓库的只读快捷列表。
 * 只读 .local/repos/ 下的一级目录与 .local/lab/SillyTavern（若存在）；
 * 每个目录用只读 git 命令探测 HEAD，不碰仓库内容。
 */
async function listCachedRepos(cwd, probeRepoHeadImpl = probeRepoHead) {
  const items = [];
  const reposRoot = path.join(cwd, '.local', 'repos');
  let entries = [];
  try {
    entries = await fsp.readdir(reposRoot, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const parsed = parseCacheKey(entry.name);
    if (!parsed) continue;
    candidates.push({ dir: path.join(reposRoot, entry.name), ...parsed, kind: 'cached' });
  }
  candidates.sort((a, b) => (a.owner + a.repo).localeCompare(b.owner + b.repo));

  // 实验室目录：固定名字，不接受参数。
  const labDir = path.join(cwd, '.local', 'lab', 'SillyTavern');
  let labExists = false;
  try {
    labExists = (await fsp.stat(labDir)).isDirectory();
  } catch {
    labExists = false;
  }
  if (labExists) {
    candidates.push({
      dir: labDir,
      owner: 'SillyTavern',
      repo: 'SillyTavern',
      ref: null,
      kind: 'lab',
      // 实验室仓库按本机目录查（README 里的用法），不触发联网克隆。
      repoInput: '.local/lab/SillyTavern',
    });
  }

  for (const candidate of candidates) {
    // 符号链接指向 .local/ 之外时跳过：快捷项只是省去输入，不值得为此读任意目录。
    try {
      const real = await fsp.realpath(candidate.dir);
      const realLocal = await fsp.realpath(path.join(cwd, '.local'));
      const rel = path.relative(realLocal, real);
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    } catch {
      continue;
    }
    // 单个仓库的探测失败（git 不可用、目录损坏、超时）只影响它自己，不让整个列表 500。
    const head = await probeRepoHeadImpl(candidate.dir, { candidateRefs: [candidate.ref] }).catch(() => null);
    if (!head?.git) continue;
    const ownerRepo = `${candidate.owner}/${candidate.repo}`;
    // repo 字段是「点击后填进输入框的值」：有 GitHub 地址就用它（按 ref 重新拉取，
    // 拿到准确的固定提交链接）；探测不到时退回 owner/repo 简写（resolveRepo 支持）。
    const repo = candidate.repoInput ?? head.webUrl ?? ownerRepo;
    // 只给能在本仓库解析到 HEAD 的 ref（否则 resolveLocal 会直接拒绝）；都解析不到就留空查默认分支。
    const ref = head.resolvedRef;
    items.push({
      label: ref ? `${ownerRepo} ${ref}` : ownerRepo,
      repo,
      ref: ref ?? null,
      kind: candidate.kind,
      commit: head.commit,
      tagAtHead: head.tagAtHead,
      webUrl: head.webUrl,
    });
  }
  return items;
}

function mapConfigError(err) {
  const code = err.code ?? 'ERROR';
  return { status: CONFIG_ERROR_STATUS[code] ?? 500, code, message: err.message };
}

export function createServer({
  cwd = process.cwd(),
  askImpl = askQuestion,
  configProvider = null,
  configStore = null,
  probeRepoHeadImpl = probeRepoHead,
} = {}) {
  // 配置来源：默认用环境基准 + 界面覆盖的 config store；
  // 注入 configProvider 时（现有测试）直接用它，保持旧行为。
  const store = configStore ?? createConfigStore({ cwd, readEnvConfig: (env) => readConfig(env) });
  const getConfig = configProvider ?? (() => store.effectiveConfig());

  return http.createServer(async (req, res) => {
    try {
      // rawPath 未经 URL 规范化：`/api/runs/../../package.json` 在 url.pathname 里会被折叠成
      // `/package.json`，看原始值才认得出这是对归档接口的越界尝试。
      const rawPath = String(req.url ?? '/').split(/[?#]/, 1)[0];
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      // /api/* 一律先过本机回环校验；按原始路径判断，折叠后的路径不能绕过这道门。
      if (rawPath.startsWith('/api/') && !isAllowedOrigin(req)) {
        throw new HttpError(403, 'FORBIDDEN_ORIGIN', '只接受来自本机页面的请求');
      }

      // 对归档接口的任何越界写法都按非法 ID 拒绝（400），不用「404 vs 400」区分
      // .local/qa-runs/ 之外的文件是否存在。
      // /api/runs/ 之后必须是一个合法文件名：空 ID（/api/runs/）同样按非法 ID 拒绝。
      if (rawPath.startsWith('/api/runs/')) {
        if (req.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '只支持 GET');
        const runsDir = path.join(cwd, '.local', 'qa-runs');
        // rawPath 仍带百分号编码：先解码再过白名单，%2e%2e%2f 这类写法也一样被拒。
        let id;
        try {
          id = decodeURIComponent(rawPath.slice('/api/runs/'.length));
        } catch {
          throw new HttpError(400, 'INVALID_RUN_ID', '归档 ID 只能是单个 .json 文件名');
        }
        const file = resolveRunFile(runsDir, id);
        const record = await readRunFile(file);
        if (!record) throw new HttpError(404, 'RUN_NOT_FOUND', '这条归档已损坏或不是问答记录');
        sendJson(res, 200, { ok: true, id, run: redactDeep(record) });
        return;
      }

      if (pathname === '/api/health') {
        if (req.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '只支持 GET');
        const config = await getConfig();
        sendJson(res, 200, {
          ok: true,
          service: 'ai-helper-qa-prototype',
          stage: 'verification-prototype',
          readOnly: true,
          modes: MODES,
          config: describeConfig(config),
        });
        return;
      }

      if (pathname === '/api/ask') {
        if (req.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '只支持 POST');
        const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        if (contentType !== 'application/json') {
          throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', '请求体必须是 application/json');
        }
        const body = await readJsonBody(req);
        const params = validateAskRequest(body);
        const config = await getConfig();
        const result = await askImpl({ ...params, config, cwd });
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (pathname === '/api/ask/stream') {
        if (req.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '只支持 POST');
        const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        if (contentType !== 'application/json') {
          throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', '请求体必须是 application/json');
        }
        // 参数校验失败发生在开流之前：直接回普通 JSON 错误，保持与 /api/ask 一致的状态码。
        const body = await readJsonBody(req);
        const params = validateAskRequest(body);
        const config = await getConfig();

        // 客户端断开（用户点「停止回答」、关页面）时中止正在进行的 askQuestion，
        // 否则后台会继续烧 token。
        const controller = new AbortController();
        let finished = false;
        const abortOnDisconnect = () => {
          if (!finished) controller.abort(new Error('CLIENT_DISCONNECTED'));
        };
        req.on('aborted', abortOnDisconnect);
        res.on('close', abortOnDisconnect);
        const stopHeartbeat = startSseHeartbeat(res);

        openEventStream(res);
        writeSseEvent(res, 'progress', { type: 'stream_open', elapsedMs: 0 });
        try {
          const result = await askImpl({
            ...params,
            config,
            cwd,
            signal: controller.signal,
            onProgress: (event) => {
              writeSseEvent(res, 'progress', event);
            },
          });
          finished = true;
          writeSseEvent(res, 'result', { ok: true, result });
        } catch (err) {
          finished = true;
          // 断开导致的 CANCELLED 不是真正的错误：连接已经没了，不写也无妨。
          const { status, payload } = mapError(err);
          writeSseEvent(res, 'error', { status, ...payload });
        } finally {
          stopHeartbeat();
          req.off('aborted', abortOnDisconnect);
          res.off('close', abortOnDisconnect);
          if (!res.writableEnded && !res.destroyed) res.end();
        }
        return;
      }

      if (pathname === '/api/repos') {
        if (req.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '只支持 GET');
        const repos = await listCachedRepos(cwd, probeRepoHeadImpl);
        sendJson(res, 200, { ok: true, repos });
        return;
      }

      if (pathname === '/api/runs') {
        if (req.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '只支持 GET');
        const runsDir = path.join(cwd, '.local', 'qa-runs');
        const all = await listRunFiles(runsDir);
        const runs = [];
        for (const name of all.slice(0, MAX_RUN_LIST)) {
          // 单条损坏（不是 JSON、被截断）就跳过，不能让整个列表失败。
          const record = await readRunFile(path.join(runsDir, name)).catch(() => null);
          if (!record) continue;
          runs.push(summarizeRun(name, record));
        }
        sendJson(res, 200, { ok: true, runs, truncated: all.length > MAX_RUN_LIST });
        return;
      }

      if (pathname === '/api/config') {
        if (req.method === 'GET') {
          const view = await store.view();
          sendJson(res, 200, { ok: true, config: view });
          return;
        }
        if (req.method === 'POST') {
          const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
          if (contentType !== 'application/json') {
            throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', '请求体必须是 application/json');
          }
          const body = await readJsonBody(req);
          let input;
          try {
            input = validateConfigInput(body);
          } catch (err) {
            if (err instanceof ConfigStoreError) {
              const mapped = mapConfigError(err);
              throw new HttpError(mapped.status, mapped.code, mapped.message);
            }
            throw err;
          }
          try {
            const outcome = await store.save(input);
            const view = await store.view();
            sendJson(res, 200, { ok: true, config: view, storageMode: outcome.storageMode, notes: outcome.notes });
          } catch (err) {
            if (err instanceof ConfigStoreError) {
              const mapped = mapConfigError(err);
              throw new HttpError(mapped.status, mapped.code, mapped.message);
            }
            throw err;
          }
          return;
        }
        if (req.method === 'DELETE') {
          const outcome = await store.clear();
          const view = await store.view();
          sendJson(res, 200, { ok: true, config: view, storageMode: outcome.storageMode, notes: outcome.notes });
          return;
        }
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', '只支持 GET / POST / DELETE');
      }

      const asset = STATIC_FILES.get(pathname);
      if (asset && (req.method === 'GET' || req.method === 'HEAD')) {
        const file = path.join(WEB_ROOT, asset.file);
        const content = await fsp.readFile(file);
        res.writeHead(200, {
          'content-type': asset.type,
          'content-length': content.length,
          'cache-control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : content);
        return;
      }

      if (pathname.startsWith('/api/')) {
        throw new HttpError(404, 'NOT_FOUND', `未知接口：${pathname}`);
      }
      throw new HttpError(404, 'NOT_FOUND', '页面不存在');
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { ok: false, error: { code: err.code, message: err.message } });
        return;
      }
      const { status, payload } = mapError(err);
      sendJson(res, status, payload);
    }
  });
}

/**
 * 启动服务。只允许监听本机回环地址。
 * @returns {Promise<{server: import('node:http').Server, port: number, url: string}>}
 */
export async function startServer({
  port = Number(process.env.PORT) || 4610,
  host = '127.0.0.1',
  cwd = process.cwd(),
  askImpl = askQuestion,
  configProvider = null,
  configStore = null,
  probeRepoHeadImpl = probeRepoHead,
} = {}) {
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error(`本原型只允许监听本机回环地址，拒绝绑定 ${host}`);
  }
  const server = createServer({ cwd, askImpl, configProvider, configStore, probeRepoHeadImpl });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  return { server, port: actualPort, url: `http://${host}:${actualPort}` };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  loadDotEnv();
  // 环境基准（.env / 环境变量）已就绪后再建 store，这样界面覆盖与基准的优先级明确。
  const store = createConfigStore({ cwd: process.cwd(), readEnvConfig: (env) => readConfig(env) });
  startServer({ configStore: store }).then(
    async ({ url }) => {
      const view = await store.view();
      process.stdout.write(
        `AI Helper 源码问答原型（验证阶段）已启动：${url}\n` +
          `只监听本机 127.0.0.1；模型：${view.model ?? '未配置'}；接口：${view.apiBase}\n` +
          `密钥：${view.hasApiKey ? `已配置（${view.maskedApiKey}，来源 ${view.storageMode}）` : '未配置'}；` +
          '可在页面的「模型与密钥设置」里录入。\n' +
          '按 Ctrl+C 结束。\n',
      );
    },
    (err) => {
      process.stderr.write(`启动失败：${err.message}\n`);
      process.exitCode = 1;
    },
  );
}
