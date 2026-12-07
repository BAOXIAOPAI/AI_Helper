// 仓库与版本定位：把「GitHub 链接或本地目录 + 可选 ref」解析成只读检索要用的仓库信息。
// 只调用 git 的只读子命令（clone / fetch / rev-parse / show / status / remote），
// 不使用 shell，不执行仓库内的任何脚本。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export class RepoError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'RepoError';
    this.code = code;
    this.details = details;
  }
}

const NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

function isValidName(name) {
  return NAME_PATTERN.test(name) && name !== '.' && name !== '..';
}

/** ref 必须是 tag / branch / commit 名称，不允许选项注入、路径穿越或 git 禁止的字符。 */
export function isSafeRef(ref) {
  if (typeof ref !== 'string' || ref.length === 0) return false;
  if (!REF_PATTERN.test(ref)) return false;
  if (ref.includes('..') || ref.includes('//')) return false;
  if (ref.endsWith('/') || ref.endsWith('.') || ref.endsWith('.lock')) return false;
  if (ref.includes('@{')) return false;
  if (ref.split('/').some((segment) => segment.startsWith('.'))) return false;
  return true;
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 解析 GitHub 仓库根链接。支持 https/http、www 子域、.git 后缀与结尾斜杠。
 * 只接受仓库根路径；带 /tree/、/blob/ 等额外路径的链接返回 null。
 */
export function parseGithubUrl(input) {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw || CONTROL_CHARS.test(raw)) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return null;
  if (url.username || url.password) return null;
  const segments = url.pathname.split('/').filter((segment) => segment.length > 0);
  if (segments.length !== 2) return null;
  const owner = segments[0];
  const repo = segments[1].endsWith('.git') ? segments[1].slice(0, -4) : segments[1];
  if (!isValidName(owner) || !isValidName(repo)) return null;
  return {
    owner,
    repo,
    cloneUrl: `https://github.com/${owner}/${repo}.git`,
    webUrl: `https://github.com/${owner}/${repo}`,
  };
}

function parseSshGithub(raw) {
  const match = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(raw);
  if (!match) return null;
  const owner = match[1];
  const repo = match[2];
  if (!isValidName(owner) || !isValidName(repo)) return null;
  return {
    owner,
    repo,
    cloneUrl: `git@github.com:${owner}/${repo}.git`,
    webUrl: `https://github.com/${owner}/${repo}`,
  };
}

/**
 * 判断仓库参数是 GitHub 仓库还是本地目录。
 * 返回 { kind: 'github' | 'local' | 'invalid', ... }；invalid 时带 code 与 message。
 */
export function classifyRepoInput(input, { cwd = process.cwd() } = {}) {
  if (typeof input !== 'string') {
    return { kind: 'invalid', code: 'INVALID_REPO', message: '仓库参数必须是字符串' };
  }
  const raw = input.trim();
  if (!raw) return { kind: 'invalid', code: 'EMPTY_REPO', message: '仓库参数不能为空' };
  if (raw.length > 300) {
    return { kind: 'invalid', code: 'REPO_TOO_LONG', message: '仓库参数超过 300 字符' };
  }
  if (CONTROL_CHARS.test(raw)) {
    return { kind: 'invalid', code: 'INVALID_REPO', message: '仓库参数包含控制字符' };
  }
  if (raw.startsWith('-')) {
    return { kind: 'invalid', code: 'INVALID_REPO', message: '仓库参数不能以 - 开头' };
  }

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    const parsed = parseGithubUrl(raw);
    if (parsed) return { kind: 'github', input: raw, ...parsed };
    return {
      kind: 'invalid',
      code: 'UNSUPPORTED_URL',
      message: '只支持 GitHub 仓库根链接，例如 https://github.com/<owner>/<repo>（可选 .git 后缀）',
    };
  }

  const ssh = parseSshGithub(raw);
  if (ssh) return { kind: 'github', input: raw, ...ssh };

  const absolute = path.resolve(cwd, raw);
  let stat = null;
  try {
    stat = fs.statSync(absolute);
  } catch {
    stat = null;
  }
  if (stat) {
    if (!stat.isDirectory()) {
      return { kind: 'invalid', code: 'NOT_A_DIRECTORY', message: `不是目录：${raw}` };
    }
    return { kind: 'local', input: raw, path: absolute };
  }

  const shorthand = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/.exec(raw);
  if (shorthand) {
    const owner = shorthand[1];
    const repo = shorthand[2].endsWith('.git') ? shorthand[2].slice(0, -4) : shorthand[2];
    if (isValidName(owner) && isValidName(repo)) {
      return {
        kind: 'github',
        input: raw,
        owner,
        repo,
        cloneUrl: `https://github.com/${owner}/${repo}.git`,
        webUrl: `https://github.com/${owner}/${repo}`,
      };
    }
  }

  return {
    kind: 'invalid',
    code: 'PATH_NOT_FOUND',
    message: `本地路径不存在：${raw}。若是 GitHub 仓库，请使用完整链接 https://github.com/<owner>/<repo>`,
  };
}

/** 缓存目录名：owner__repo 或 owner__repo@ref，ref 中的危险字符被替换。 */
export function repoCacheKey({ owner, repo, ref = null }) {
  const base = `${owner}__${repo}`;
  if (!ref) return base;
  const slug = ref.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_').slice(0, 60);
  return `${base}@${slug}`;
}

/** 固定提交的 GitHub 文件链接；没有 webUrl 或 commit 时返回 null。 */
export function buildBlobUrl(repoInfo, relPath, startLine = null, endLine = null) {
  if (!repoInfo || !repoInfo.webUrl || !repoInfo.commit) return null;
  // 目录是 git 顶层的子目录时，链接里要带上这段前缀，否则会指向不存在的路径。
  const prefix = repoInfo.subdirOfToplevel ? `${repoInfo.subdirOfToplevel}/` : '';
  const segments = `${prefix}${String(relPath)}`
    .split('/')
    .filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.some((segment) => segment === '.' || segment === '..')) {
    return null;
  }
  let url = `${repoInfo.webUrl}/blob/${repoInfo.commit}/${segments.map(encodeURIComponent).join('/')}`;
  if (Number.isInteger(startLine) && startLine > 0) {
    url += `#L${startLine}`;
    if (Number.isInteger(endLine) && endLine > startLine) url += `-L${endLine}`;
  }
  return url;
}

// 所有 git 调用都带这些参数：
// - --no-optional-locks：只读命令不刷新索引，避免在目标仓库里写入 .git/index
// - core.fsmonitor=false：仓库自己的配置可以用 fsmonitor 指定任意命令，关闭后不会执行
// - core.hooksPath=/dev/null：不运行仓库里的任何钩子
const GIT_HARDENING = [
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
];

// 这些环境变量能把 git 指向别的仓库、别的索引或注入配置，一律不透传。
const GIT_ENV_DENY =
  /^GIT_(CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|EXEC_PATH|TEMPLATE_DIR|COMMON_DIR|NAMESPACE|REPLACE_REF_BASE)$/;

function gitEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!GIT_ENV_DENY.test(key)) env[key] = value;
  }
  // 不弹交互式凭据提示：服务进程里挂起等待输入等于拒绝服务。
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

async function git(args, { cwd, timeoutMs = 60_000, allowFailure = false } = {}) {
  try {
    const { stdout } = await execFileAsync('git', [...GIT_HARDENING, ...args], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: gitEnv(),
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (err) {
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
    if (allowFailure) {
      return { ok: false, stdout: '', stderr, message: err.message, exitCode: err.code };
    }
    throw new RepoError('GIT_FAILED', `git ${args[0]} 失败：${stderr || err.message}`, {
      args: args.slice(0, 4),
      stderr,
    });
  }
}

async function detectRefKind(root, ref, commit) {
  if (!ref) return 'default';
  const base = ['-c', `safe.directory=${root}`];
  const tag = await git([...base, 'rev-parse', '--verify', '--quiet', `refs/tags/${ref}^{commit}`], {
    cwd: root,
    allowFailure: true,
  });
  if (tag.ok && tag.stdout === commit) return 'tag';
  const branch = await git(
    [...base, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${ref}^{commit}`],
    { cwd: root, allowFailure: true },
  );
  if (branch.ok && branch.stdout === commit) return 'branch';
  if (/^[0-9a-f]{7,40}$/i.test(ref)) return 'commit';
  return 'unknown';
}

/** 没有指定 ref 时，尝试识别当前提交是否正好停在某个标签上（例如分离 HEAD 的发布标签）。 */
async function detectTagAtHead(root, commit) {
  const described = await git(
    ['-c', `safe.directory=${root}`, 'describe', '--tags', '--exact-match', commit],
    { cwd: root, allowFailure: true },
  );
  return described.ok && described.stdout ? described.stdout : null;
}

/**
 * 仓库根目录相对 git 顶层目录的路径。
 * 用户可能把 --repo 指向仓库的子目录；此时文件相对顶层才有正确的 GitHub 链接。
 */
async function detectSubdirOfToplevel(root) {
  const top = await git(['-c', `safe.directory=${root}`, 'rev-parse', '--show-toplevel'], {
    cwd: root,
    allowFailure: true,
  });
  if (!top.ok || !top.stdout) return null;
  const rel = path.relative(top.stdout, root);
  if (!rel || rel === '.') return null;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

async function readGitInfo(root, { refRequested = null, gitTimeoutMs = 60_000 } = {}) {
  const base = ['-c', `safe.directory=${root}`];
  const head = await git([...base, 'rev-parse', 'HEAD'], {
    cwd: root,
    allowFailure: true,
    timeoutMs: gitTimeoutMs,
  });
  if (!head.ok) {
    return {
      git: false,
      commit: null,
      commitDate: null,
      commitSubject: null,
      branch: null,
      refKind: 'none',
      tagAtHead: null,
      subdirOfToplevel: null,
      dirty: null,
      dirtyCount: null,
      shallow: null,
      originUrl: null,
      webUrl: null,
      notes: ['该目录没有可解析的 Git 提交，无法给出固定提交链接；引用只写本地路径与行号。'],
    };
  }
  if (!COMMIT_PATTERN.test(head.stdout)) {
    throw new RepoError('GIT_FAILED', `无法解析 HEAD 提交：${head.stdout}`);
  }
  const commit = head.stdout;

  const [branch, show, shallow, status, origin, refKind, tagAtHead, subdir] = await Promise.all([
    git([...base, 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, allowFailure: true }),
    git([...base, 'show', '-s', '--format=%cI%x00%s', 'HEAD'], { cwd: root, allowFailure: true }),
    git([...base, 'rev-parse', '--is-shallow-repository'], { cwd: root, allowFailure: true }),
    git([...base, 'status', '--porcelain'], { cwd: root, allowFailure: true, timeoutMs: 30_000 }),
    git([...base, 'remote', 'get-url', 'origin'], { cwd: root, allowFailure: true }),
    detectRefKind(root, refRequested, commit),
    refRequested ? Promise.resolve(null) : detectTagAtHead(root, commit),
    detectSubdirOfToplevel(root),
  ]);

  let commitDate = null;
  let commitSubject = null;
  if (show.ok && show.stdout) {
    const [date, subject = ''] = show.stdout.split('\u0000');
    commitDate = date || null;
    commitSubject = subject ? subject.slice(0, 200) : null;
  }

  let dirty = null;
  let dirtyCount = null;
  if (status.ok) {
    const lines = status.stdout ? status.stdout.split('\n') : [];
    dirtyCount = lines.length;
    dirty = dirtyCount > 0;
  } else {
    dirty = true;
  }

  const notes = [];
  if (dirty) {
    notes.push(
      dirtyCount === null
        ? '无法确认工作区是否干净，固定提交链接可能与本地文件不一致。'
        : `工作区有 ${dirtyCount} 处未提交改动，固定提交链接可能与本地文件不一致。`,
    );
  }

  const originUrl = origin.ok && origin.stdout ? origin.stdout : null;
  let webUrl = null;
  if (originUrl) {
    const parsed = parseGithubUrl(originUrl) ?? parseSshGithub(originUrl);
    if (parsed) webUrl = parsed.webUrl;
  }

  return {
    git: true,
    commit,
    commitDate,
    commitSubject,
    branch: branch.ok && branch.stdout && branch.stdout !== 'HEAD' ? branch.stdout : null,
    refKind,
    tagAtHead,
    subdirOfToplevel: subdir,
    dirty,
    dirtyCount,
    shallow: shallow.ok ? shallow.stdout === 'true' : null,
    originUrl,
    webUrl,
    notes,
  };
}

async function resolveLocal(classified, ref, { gitTimeoutMs }) {
  let root;
  try {
    root = fs.realpathSync(classified.path);
  } catch (err) {
    throw new RepoError('PATH_NOT_FOUND', `无法读取本地目录：${classified.input}（${err.message}）`);
  }
  const info = await readGitInfo(root, { refRequested: ref, gitTimeoutMs });

  if (ref) {
    if (!info.git) {
      throw new RepoError(
        'LOCAL_REF_MISMATCH',
        '该目录没有 Git 元数据，无法按 --ref 定位版本；请改用 GitHub 仓库链接。',
      );
    }
    const target = await git(
      ['-c', `safe.directory=${root}`, 'rev-parse', '--verify', `${ref}^{commit}`],
      { cwd: root, allowFailure: true },
    );
    if (!target.ok || !COMMIT_PATTERN.test(target.stdout)) {
      throw new RepoError('REF_NOT_FOUND', `本地仓库中找不到 ref：${ref}`);
    }
    if (target.stdout !== info.commit) {
      throw new RepoError(
        'LOCAL_REF_MISMATCH',
        `本地目录当前检出的是 ${info.commit.slice(0, 7)}，与 --ref ${ref}（${target.stdout.slice(0, 7)}）不一致。` +
          '只读检索按工作区内容进行，因此拒绝继续；请改用 GitHub 链接，或先自行切换到该版本的工作区。',
      );
    }
  }

  return {
    kind: 'local',
    input: classified.input,
    owner: null,
    name: path.basename(root),
    display: `${path.basename(root)}（本地目录）`,
    cloneUrl: null,
    root,
    refRequested: ref,
    ...info,
  };
}

function assertCacheTarget(cacheRoot, dir) {
  if (!isInside(cacheRoot, dir) || dir === cacheRoot) {
    throw new RepoError('INVALID_REF', '缓存目录超出 .local/repos 范围');
  }
  const realCacheRoot = fs.realpathSync(cacheRoot);
  if (fs.existsSync(dir)) {
    const realDir = fs.realpathSync(dir);
    if (!isInside(realCacheRoot, realDir) || realDir === realCacheRoot) {
      throw new RepoError('INVALID_REF', '缓存目录是超出范围的符号链接');
    }
  }
}

async function cloneRepo({ cloneUrl, ref, dir, gitTimeoutMs }) {
  const parent = path.dirname(dir);
  fs.mkdirSync(parent, { recursive: true });
  if (ref) {
    const branchClone = await git(
      ['clone', '--depth', '1', '--branch', ref, '--single-branch', '--', cloneUrl, dir],
      { cwd: parent, allowFailure: true, timeoutMs: gitTimeoutMs },
    );
    if (branchClone.ok) return 'clone-ref';
    fs.rmSync(dir, { recursive: true, force: true });
  } else {
    await git(['clone', '--depth', '1', '--', cloneUrl, dir], {
      cwd: parent,
      timeoutMs: gitTimeoutMs,
    });
    return 'clone-default';
  }

  // ref 不是 branch/tag 时（例如 commit SHA），改为初始化后按 ref 浅 fetch。
  await git(['init', '--quiet', dir], { cwd: parent, timeoutMs: gitTimeoutMs });
  await git(['remote', 'add', 'origin', cloneUrl], { cwd: dir, timeoutMs: gitTimeoutMs });
  await git(['fetch', '--depth', '1', 'origin', ref], { cwd: dir, timeoutMs: gitTimeoutMs });
  await git(['checkout', '--detach', 'FETCH_HEAD'], { cwd: dir, timeoutMs: gitTimeoutMs });
  return 'fetch-ref';
}

async function updateRepo({ dir, ref, gitTimeoutMs }) {
  if (ref) {
    await git(['fetch', '--depth', '1', 'origin', ref], { cwd: dir, timeoutMs: gitTimeoutMs });
    await git(['checkout', '--detach', 'FETCH_HEAD'], { cwd: dir, timeoutMs: gitTimeoutMs });
    return 'fetch-ref';
  }
  await git(['fetch', '--depth', '1', 'origin'], { cwd: dir, timeoutMs: gitTimeoutMs });
  const remoteHead = await git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD'], {
    cwd: dir,
    allowFailure: true,
  });
  if (remoteHead.ok) {
    await git(['reset', '--hard', 'refs/remotes/origin/HEAD'], { cwd: dir, timeoutMs: gitTimeoutMs });
    return 'fetch-default';
  }
  await git(['checkout', '--detach', 'FETCH_HEAD'], { cwd: dir, timeoutMs: gitTimeoutMs });
  return 'fetch-default-detached';
}

async function resolveGithub(classified, ref, { cacheDir, cwd, gitTimeoutMs }) {
  const cacheRoot = path.resolve(cacheDir ?? path.join(cwd, '.local', 'repos'));
  fs.mkdirSync(cacheRoot, { recursive: true });
  const key = repoCacheKey({ owner: classified.owner, repo: classified.repo, ref });
  const dir = path.join(cacheRoot, key);
  assertCacheTarget(cacheRoot, dir);

  const hasGitDir = fs.existsSync(path.join(dir, '.git'));
  let source;
  try {
    source = hasGitDir
      ? await updateRepo({ dir, ref, gitTimeoutMs })
      : await cloneRepo({ cloneUrl: classified.cloneUrl, ref, dir, gitTimeoutMs });
  } catch (err) {
    // 首次克隆失败时不留下半成品目录；已有仓库的更新失败则保留原状。
    if (!hasGitDir && isInside(cacheRoot, dir) && dir !== cacheRoot) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    throw err;
  }

  const info = await readGitInfo(dir, { refRequested: ref, gitTimeoutMs });
  if (!info.git) {
    throw new RepoError('GIT_FAILED', `克隆后无法解析提交：${classified.cloneUrl}`);
  }
  return {
    kind: 'github',
    input: classified.input,
    owner: classified.owner,
    name: classified.repo,
    display: `${classified.owner}/${classified.repo}`,
    cloneUrl: classified.cloneUrl,
    root: dir,
    refRequested: ref,
    source,
    ...info,
  };
}

/**
 * 只读探测一个已检出仓库的 HEAD 信息，供「本机快捷仓库列表」展示用。
 *
 * 与 resolveRepo 共用同一套 git 加固参数（不刷新索引、不跑钩子、不执行仓库配置的命令），
 * 且全部命令 allowFailure：目录不是 git 仓库、命令失败或超时都如实返回 git: false / null，
 * 调用方据此决定是否展示，不猜。
 *
 * resolvedRef 只在候选 ref 能在本仓库解析到 HEAD 提交时才给出。resolveLocal 对
 * 「ref 与当前检出提交不一致」是直接拒绝的，所以快捷项不能给一个解析不出来的 ref。
 * @param {string} root 已检出的仓库目录（调用方保证它是要展示的那个目录）
 * @param {{gitTimeoutMs?: number, candidateRefs?: Array<string|null|undefined>}} [options]
 * @returns {Promise<{git: boolean, commit: string|null, branch: string|null, tagAtHead: string|null, webUrl: string|null, resolvedRef: string|null}>}
 */
export async function probeRepoHead(root, { gitTimeoutMs = 10_000, candidateRefs = [] } = {}) {
  const base = ['-c', `safe.directory=${root}`];
  const empty = {
    git: false,
    commit: null,
    branch: null,
    tagAtHead: null,
    webUrl: null,
    resolvedRef: null,
  };
  const head = await git([...base, 'rev-parse', 'HEAD'], {
    cwd: root,
    allowFailure: true,
    timeoutMs: gitTimeoutMs,
  });
  if (!head.ok || !COMMIT_PATTERN.test(head.stdout)) return empty;
  const commit = head.stdout;
  const [branch, tagAtHead, origin] = await Promise.all([
    git([...base, 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, allowFailure: true, timeoutMs: gitTimeoutMs }),
    detectTagAtHead(root, commit),
    git([...base, 'remote', 'get-url', 'origin'], { cwd: root, allowFailure: true, timeoutMs: gitTimeoutMs }),
  ]);
  const originUrl = origin.ok && origin.stdout ? origin.stdout : null;
  const parsed = originUrl ? parseGithubUrl(originUrl) ?? parseSshGithub(originUrl) : null;
  // 分离 HEAD 时 --abbrev-ref 返回 "HEAD"：那不是分支名，不能当 ref 用。
  const branchName = branch.ok && branch.stdout && branch.stdout !== 'HEAD' ? branch.stdout : null;

  let resolvedRef = null;
  for (const candidate of [...candidateRefs, tagAtHead, branchName]) {
    if (typeof candidate !== 'string' || !isSafeRef(candidate)) continue;
    if (resolvedRef === candidate) continue;
    const target = await git([...base, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], {
      cwd: root,
      allowFailure: true,
      timeoutMs: gitTimeoutMs,
    });
    if (target.ok && target.stdout === commit) {
      resolvedRef = candidate;
      break;
    }
  }

  return {
    git: true,
    commit,
    branch: branchName,
    tagAtHead,
    webUrl: parsed ? parsed.webUrl : null,
    resolvedRef,
  };
}

/**
 * 定位仓库并返回检索所需信息。
 * @param {{repo: string, ref?: string|null, cacheDir?: string, cwd?: string, gitTimeoutMs?: number}} options
 */
export async function resolveRepo({
  repo,
  ref = null,
  cacheDir = null,
  cwd = process.cwd(),
  gitTimeoutMs = 180_000,
} = {}) {
  const normalizedRef = typeof ref === 'string' && ref.trim() ? ref.trim() : null;
  if (normalizedRef !== null && !isSafeRef(normalizedRef)) {
    throw new RepoError('INVALID_REF', `不安全的 ref：${normalizedRef}`);
  }
  const classified = classifyRepoInput(repo, { cwd });
  if (classified.kind === 'invalid') {
    throw new RepoError(classified.code, classified.message);
  }
  if (classified.kind === 'local') {
    return resolveLocal(classified, normalizedRef, { gitTimeoutMs });
  }
  return resolveGithub(classified, normalizedRef, { cacheDir, cwd, gitTimeoutMs });
}
