// 只读检索工具的测试：路径穿越防护、docs-only 边界、检索结果与上限。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createToolbox,
  ToolError,
  GlobError,
  expandGlobBraces,
  parseMaxToolCalls,
  DEFAULT_MAX_TOOL_CALLS_BY_MODE,
  isDocFile,
  looksLikeRegexPattern,
  normalizeRelPath,
  TOOL_LIMITS,
} from '../src/tools.mjs';

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-tools-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules', 'left-pad'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, 'README.md'), '# demo\n\n入口：设置 → 连接\n');
  fs.writeFileSync(path.join(root, 'docs', 'config.md'), '配置说明\n\napiUrl 默认值为空。\n');
  fs.writeFileSync(path.join(root, 'docs', 'notes.txt'), '纯文本说明 apiUrl\n');
  fs.writeFileSync(
    path.join(root, 'src', 'settings.js'),
    [
      'export const defaults = {',
      '  apiUrl: "",',
      '  timeout: 30,',
      '};',
      '',
      'export function readApiUrl() {',
      '  return defaults.apiUrl;',
      '}',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(root, 'node_modules', 'left-pad', 'index.js'), 'apiUrl apiUrl\n');
  fs.writeFileSync(path.join(root, '.git', 'config'), 'apiUrl\n');
  fs.writeFileSync(path.join(root, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]));
  return root;
}

async function withFixture(fn) {
  const root = makeFixture();
  try {
    return await fn(fs.realpathSync(root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('normalizeRelPath 拒绝绝对路径与上跳路径', () => {
  assert.equal(normalizeRelPath('src/settings.js'), 'src/settings.js');
  assert.equal(normalizeRelPath('./src/../src/settings.js'), 'src/settings.js');
  assert.equal(normalizeRelPath('.'), '.');
  for (const bad of ['../etc/passwd', 'src/../../etc/passwd', '/etc/passwd', 'C:\\Windows\\system32', '..']) {
    assert.throws(
      () => normalizeRelPath(bad),
      (err) => err instanceof ToolError && (err.code === 'PATH_OUTSIDE_REPO' || err.code === 'INVALID_PATH'),
      `应当拒绝：${bad}`,
    );
  }
});

test('read_file 拒绝路径穿越、绝对路径、仓库外文件与版本管理元数据', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null });
    for (const bad of ['../outside.txt', '../../etc/passwd', '/etc/passwd', 'src/../../secret.md']) {
      await assert.rejects(
        () => toolbox.call('read_file', { path: bad }),
        (err) => err instanceof ToolError,
        `应当拒绝：${bad}`,
      );
    }
    for (const metadata of ['.git/config', '.git/HEAD', '.git']) {
      await assert.rejects(
        () => toolbox.call('read_file', { path: metadata }),
        (err) => err.code === 'VCS_METADATA',
        `不应当读取：${metadata}`,
      );
    }
    await assert.rejects(
      () => toolbox.call('list_files', { path: '.git' }),
      (err) => err.code === 'VCS_METADATA',
    );
    await assert.rejects(
      () => toolbox.call('search_text', { pattern: 'apiUrl', path: '.git' }),
      (err) => err.code === 'VCS_METADATA',
    );
    await assert.rejects(
      () => toolbox.call('read_file', { path: 'src/missing.js' }),
      (err) => err.code === 'NOT_FOUND',
    );
  });
});

test('read_file 拒绝指向仓库外的符号链接', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP SECRET\n');
  try {
    await withFixture(async (root) => {
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'));
      fs.symlinkSync(outside, path.join(root, 'escape-dir'));
      const toolbox = createToolbox({ root, trackedFiles: null });
      await assert.rejects(
        () => toolbox.call('read_file', { path: 'escape.txt' }),
        (err) => err.code === 'SYMLINK_ESCAPE',
      );
      await assert.rejects(
        () => toolbox.call('list_files', { path: 'escape-dir' }),
        (err) => err.code === 'SYMLINK_ESCAPE',
      );
      const search = await toolbox.call('search_text', { pattern: 'TOP SECRET' });
      assert.equal(search.count, 0);
      assert.equal(search.matches.length, 0);
    });
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('read_file 返回带行号内容并遵守行数上限', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null });
    const result = await toolbox.call('read_file', { path: 'src/settings.js', startLine: 1, endLine: 4 });
    assert.equal(result.path, 'src/settings.js');
    assert.equal(result.totalLines, 8);
    assert.deepEqual(
      result.lines.map((line) => line.n),
      [1, 2, 3, 4],
    );
    assert.match(result.lines[1].text, /apiUrl/);
    assert.equal(result.truncated, false, '请求范围内没有超出文件末尾');

    const capped = await toolbox.call('read_file', { path: 'src/settings.js', startLine: 1, endLine: 9999 });
    assert.ok(capped.lines.length <= TOOL_LIMITS.readMaxLines);
    assert.equal(capped.endLine, 8);
    assert.equal(capped.truncated, false, '文件已读到末尾：请求范围超过文件末尾不代表内容被截断');

    const wholeFile = await toolbox.call('read_file', { path: 'src/settings.js' });
    assert.equal(wholeFile.endLine, 8);
    assert.equal(wholeFile.truncated, false, '短文件不指定 endLine 时读完不算截断');

    const bigPath = path.join(root, 'src', 'big.js');
    fs.writeFileSync(bigPath, `${Array.from({ length: 600 }, (_, i) => `line ${i + 1}`).join('\n')}\n`);
    const overLimit = await toolbox.call('read_file', {
      path: 'src/big.js',
      startLine: 1,
      endLine: TOOL_LIMITS.readMaxLines + 50,
    });
    assert.equal(overLimit.lines.length, TOOL_LIMITS.readMaxLines);
    assert.equal(overLimit.endLine, TOOL_LIMITS.readMaxLines);
    assert.equal(overLimit.totalLines, 600);
    assert.equal(overLimit.truncated, true);

    const defaultBig = await toolbox.call('read_file', { path: 'src/big.js' });
    assert.equal(defaultBig.endLine, TOOL_LIMITS.readMaxLines);
    assert.equal(defaultBig.truncated, true, '不指定 endLine 时读满上限且文件还有剩余，应标记截断');

    await assert.rejects(
      () => toolbox.call('read_file', { path: 'src/settings.js', startLine: 5, endLine: 2 }),
      (err) => err.code === 'INVALID_RANGE',
    );
    await assert.rejects(
      () => toolbox.call('read_file', { path: 'src/settings.js', startLine: 99 }),
      (err) => err.code === 'RANGE_OUT_OF_RANGE',
    );
    await assert.rejects(
      () => toolbox.call('read_file', { path: 'src' }),
      (err) => err.code === 'IS_A_DIRECTORY',
    );
    await assert.rejects(
      () => toolbox.call('read_file', { path: 'logo.png' }),
      (err) => err.code === 'BINARY_FILE',
    );
  });
});

test('docs-only 模式只允许文档类文件，源码读取与搜索被程序级拒绝', async () => {
  await withFixture(async (root) => {
    const docsOnly = createToolbox({ root, mode: 'docs-only', trackedFiles: null });
    const readme = await docsOnly.call('read_file', { path: 'README.md' });
    assert.equal(readme.mode, 'docs-only');
    const doc = await docsOnly.call('read_file', { path: 'docs/config.md' });
    assert.match(doc.lines[2].text, /apiUrl/);

    await assert.rejects(
      () => docsOnly.call('read_file', { path: 'src/settings.js' }),
      (err) => err.code === 'DOCS_ONLY_VIOLATION',
    );

    const search = await docsOnly.call('search_text', { pattern: 'apiUrl' });
    assert.ok(search.count >= 2);
    assert.ok(search.matches.every((match) => isDocFile(match.path)), 'docs-only 搜索只能命中文档');
    assert.ok(search.matches.some((match) => match.path === 'docs/config.md'));
    assert.ok(!search.matches.some((match) => match.path === 'src/settings.js'));
    assert.equal(search.engine, 'js');

    const listing = await docsOnly.call('list_files', { path: '.', depth: 2 });
    assert.ok(listing.entries.every((entry) => entry.type !== 'file' || isDocFile(entry.path)));
    assert.ok(!listing.entries.some((entry) => entry.path === 'src/settings.js'));

    const citation = await docsOnly.verifyCitation('src/settings.js', 2);
    assert.equal(citation.ok, false);
    assert.equal(citation.reason, 'DOCS_ONLY_VIOLATION');
  });
});

test('docs-and-source 模式可以读取源码并搜索到实现', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, mode: 'docs-and-source', trackedFiles: null });
    const file = await toolbox.call('read_file', { path: 'src/settings.js', startLine: 2, endLine: 2 });
    assert.match(file.lines[0].text, /apiUrl: ""/);

    const search = await toolbox.call('search_text', { pattern: 'apiUrl' });
    assert.ok(search.matches.some((match) => match.path === 'src/settings.js' && match.line === 2));
    assert.ok(!search.matches.some((match) => match.path.startsWith('node_modules')));
    assert.ok(!search.matches.some((match) => match.path.startsWith('.git')));
    assert.ok(!search.matches.some((match) => match.path.endsWith('.png')));
  });
});

test('rg 与 JS fallback 的搜索结果一致', async () => {
  await withFixture(async (root) => {
    const withRg = createToolbox({ root, trackedFiles: null, useRipgrep: true });
    const jsOnly = createToolbox({ root, trackedFiles: null, useRipgrep: false });
    const a = await withRg.call('search_text', { pattern: 'apiUrl' });
    const b = await jsOnly.call('search_text', { pattern: 'apiUrl' });
    assert.equal(b.engine, 'js');
    const key = (result) =>
      result.matches.map((match) => `${match.path}:${match.line}`).sort().join('|');
    assert.equal(key(a), key(b));
    if (a.engine === 'ripgrep') assert.equal(a.count, b.count);
  });
});

test('search_text 支持字面量、正则、glob 与匹配上限', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep: false });

    const literal = await toolbox.call('search_text', { pattern: 'defaults.apiUrl' });
    assert.equal(literal.count, 1);
    assert.equal(literal.matches[0].path, 'src/settings.js');
    assert.equal(literal.matches[0].line, 7);

    const regex = await toolbox.call('search_text', { pattern: 'timeout:\\s*\\d+', regex: true });
    assert.equal(regex.count, 1);

    const glob = await toolbox.call('search_text', { pattern: 'apiUrl', glob: '*.js' });
    assert.ok(glob.matches.every((match) => match.path.endsWith('.js')));

    const scoped = await toolbox.call('search_text', { pattern: 'apiUrl', path: 'docs' });
    assert.ok(scoped.matches.every((match) => match.path.startsWith('docs/')));

    const limited = await toolbox.call('search_text', { pattern: 'apiUrl', maxMatches: 1 });
    assert.equal(limited.count, 1);
    assert.equal(limited.truncated, true);
    assert.ok(limited.totalMatches >= 2);

    await assert.rejects(
      () => toolbox.call('search_text', { pattern: '[' , regex: true }),
      (err) => err.code === 'INVALID_PATTERN',
    );
    await assert.rejects(
      () => toolbox.call('search_text', { pattern: 'apiUrl', path: '../..' }),
      (err) => err.code === 'PATH_OUTSIDE_REPO',
    );
  });
});

test('list_files 过滤噪音目录并遵守条目上限', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null });
    const listing = await toolbox.call('list_files', { path: '.', depth: 2 });
    const paths = listing.entries.map((entry) => entry.path);
    assert.ok(paths.includes('README.md'));
    assert.ok(paths.includes('src/settings.js'));
    assert.ok(!paths.some((entry) => entry.startsWith('node_modules')));
    assert.ok(!paths.some((entry) => entry.startsWith('.git')));
    assert.ok(!paths.includes('logo.png'));

    const limited = await toolbox.call('list_files', { path: '.', depth: 2, maxEntries: 2 });
    assert.equal(limited.entries.length, 2);
    assert.equal(limited.truncated, true);

    await assert.rejects(
      () => toolbox.call('list_files', { path: 'README.md' }),
      (err) => err.code === 'NOT_A_DIRECTORY',
    );
  });
});

test('find_docs 找到 README 与文档入口', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null });
    const docs = await toolbox.call('find_docs');
    const paths = docs.entries.map((entry) => entry.path);
    assert.ok(paths.includes('README.md'));
    assert.ok(paths.includes('docs'));
    assert.ok(paths.includes('docs/config.md'));
    assert.ok(!paths.includes('src/settings.js'));
    assert.equal(docs.entries.find((entry) => entry.path === 'README.md').role, '项目入口说明');
  });
});

test('工具参数由程序校验：未知工具、未知参数、类型与范围', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null });
    await assert.rejects(() => toolbox.call('run_command', { cmd: 'ls' }), (err) => err.code === 'UNKNOWN_TOOL');
    await assert.rejects(
      () => toolbox.call('read_file', { path: 'README.md', shell: 'rm -rf /' }),
      (err) => err.code === 'INVALID_ARGS',
    );
    await assert.rejects(
      () => toolbox.call('read_file', { path: 42 }),
      (err) => err.code === 'INVALID_ARGS',
    );
    await assert.rejects(
      () => toolbox.call('read_file', { path: 'README.md', startLine: 0 }),
      (err) => err.code === 'INVALID_ARGS',
    );
    await assert.rejects(() => toolbox.call('search_text', {}), (err) => err.code === 'INVALID_ARGS');
    await assert.rejects(
      () => toolbox.call('search_text', { pattern: 'x', maxMatches: 10000 }),
      (err) => err.code === 'INVALID_ARGS',
    );
    assert.deepEqual(toolbox.toolNames, ['find_docs', 'list_files', 'search_text', 'read_file']);
    const schemas = toolbox.toolSchemas();
    assert.equal(schemas.length, 4);
    assert.ok(schemas.every((schema) => schema.type === 'function' && schema.function.name));
  });
});

test('工具调用预算耗尽后拒绝继续调用', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null, limits: { maxToolCalls: 2 } });
    await toolbox.call('find_docs');
    await toolbox.call('find_docs');
    await assert.rejects(() => toolbox.call('find_docs'), (err) => err.code === 'BUDGET_EXCEEDED');
    assert.equal(toolbox.usageSummary().toolCalls, 2);
  });
});

test('verifyCitation 核实路径与行号范围', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null });
    const ok = await toolbox.verifyCitation('src/settings.js', 2, 3);
    assert.equal(ok.ok, true);
    assert.equal(ok.rel, 'src/settings.js');
    assert.equal(ok.totalLines, 8);

    const outOfRange = await toolbox.verifyCitation('src/settings.js', 99);
    assert.equal(outOfRange.ok, false);
    assert.equal(outOfRange.reason, 'LINE_OUT_OF_RANGE');

    const missing = await toolbox.verifyCitation('src/nope.js', 1);
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'NOT_FOUND');

    const escape = await toolbox.verifyCitation('../outside.txt', 1);
    assert.equal(escape.ok, false);
    assert.equal(escape.reason, 'PATH_OUTSIDE_REPO');
  });
});

test('createToolbox 拒绝非法模式与相对根目录', () => {
  assert.throws(() => createToolbox({ root: 'relative/path' }), (err) => err.code === 'INVALID_ROOT');
  assert.throws(() => createToolbox({ root: '/tmp', mode: 'everything' }), (err) => err.code === 'INVALID_MODE');
});

// ---- 以下为安全加固的回归测试 ----

test('不读取未跟踪文件与凭据类文件', async () => {
  const root = makeFixture();
  try {
    fs.writeFileSync(path.join(root, '.env'), 'AWS_SECRET_ACCESS_KEY=EXAMPLEKEY\n');
    fs.writeFileSync(path.join(root, '.npmrc'), '//registry.npmjs.org/:_authToken=npm_TOKEN\n');
    fs.writeFileSync(path.join(root, 'id_rsa'), '-----BEGIN OPENSSH PRIVATE KEY-----\n');
    fs.writeFileSync(path.join(root, 'tracked-secret.pem'), '-----BEGIN PRIVATE KEY-----\n');
    const tracked = new Set([
      'README.md',
      'docs/config.md',
      'docs/notes.txt',
      'src/settings.js',
      'tracked-secret.pem',
    ]);
    const toolbox = createToolbox({ root, trackedFiles: tracked });

    for (const file of ['.env', '.npmrc', 'id_rsa']) {
      await assert.rejects(
        () => toolbox.call('read_file', { path: file }),
        (err) => err.code === 'UNTRACKED_FILE' || err.code === 'CREDENTIAL_FILE',
        `未跟踪或凭据文件不应可读：${file}`,
      );
    }
    // 被跟踪但名字是凭据形状的文件同样不读。
    await assert.rejects(
      () => toolbox.call('read_file', { path: 'tracked-secret.pem' }),
      (err) => err.code === 'CREDENTIAL_FILE',
    );
    const search = await toolbox.call('search_text', { pattern: 'EXAMPLEKEY' });
    assert.equal(search.count, 0, '凭据内容不应出现在搜索结果里');
    const listing = await toolbox.call('list_files', { path: '.', depth: 1 });
    assert.ok(!listing.entries.some((entry) => entry.path === '.env'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('符号链接不能绕过版本管理元数据与 docs-only 限制', async () => {
  const root = makeFixture();
  try {
    fs.symlinkSync(path.join(root, '.git', 'config'), path.join(root, 'docs', 'gitconfig.md'));
    fs.symlinkSync(path.join(root, 'src', 'settings.js'), path.join(root, 'docs', 'secret.md'));
    const toolbox = createToolbox({ root, trackedFiles: null });
    await assert.rejects(
      () => toolbox.call('read_file', { path: 'docs/gitconfig.md' }),
      (err) => err.code === 'VCS_METADATA',
      '指向 .git 的符号链接必须被拒绝',
    );
    const docs = createToolbox({ root, mode: 'docs-only', trackedFiles: null });
    await assert.rejects(
      () => docs.call('read_file', { path: 'docs/secret.md' }),
      (err) => err.code === 'DOCS_ONLY_VIOLATION',
      'docs-only 必须按链接的真实路径判定',
    );
    const search = await docs.call('search_text', { pattern: 'defaults' });
    assert.ok(!search.matches.some((match) => match.path === 'docs/secret.md'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('未知工具名（含原型链上的名字）返回 UNKNOWN_TOOL 且不消耗预算', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null });
    for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'run_command']) {
      await assert.rejects(
        () => toolbox.call(name, {}),
        (err) => err.code === 'UNKNOWN_TOOL',
        `应当报 UNKNOWN_TOOL：${name}`,
      );
    }
    assert.equal(toolbox.usageSummary().toolCalls, 0);
  });
});

test('search_text 范围可以是单个文件，且结尾斜杠不影响结果', async () => {
  await withFixture(async (root) => {
    const rg = createToolbox({ root, trackedFiles: null, useRipgrep: true });
    const js = createToolbox({ root, trackedFiles: null, useRipgrep: false });
    for (const box of [rg, js]) {
      const file = await box.call('search_text', { pattern: 'apiUrl', path: 'src/settings.js' });
      assert.ok(file.count >= 1, '单文件范围必须能搜到');
      assert.ok(file.matches.every((match) => match.path === 'src/settings.js'));

      const withSlash = await box.call('search_text', { pattern: 'apiUrl', path: 'docs/' });
      const without = await box.call('search_text', { pattern: 'apiUrl', path: 'docs' });
      assert.equal(withSlash.count, without.count, '结尾斜杠不应改变结果');

      const listSlash = await box.call('list_files', { path: 'docs/' });
      assert.ok(listSlash.entries.length > 0);
    }
  });
});

test('search_text 拒绝取反 glob、嵌套量词正则与多行 glob', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep: false });
    await assert.rejects(
      () => toolbox.call('search_text', { pattern: 'apiUrl', glob: '!src/**' }),
      (err) => err.code === 'INVALID_GLOB',
    );
    await assert.rejects(
      () => toolbox.call('search_text', { pattern: '(a+)+$', regex: true }),
      (err) => err.code === 'INVALID_PATTERN',
    );
    await assert.rejects(
      () => toolbox.call('search_text', { pattern: 'a**', regex: true }),
      (err) => err.code === 'INVALID_PATTERN',
    );
    // 普通正则不受影响。
    const ok = await toolbox.call('search_text', { pattern: 'timeout:\\s*\\d+', regex: true });
    assert.equal(ok.count, 1);
  });
});

test('list_files 在深度边界上如实标记截断', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-depth-'));
  try {
    fs.mkdirSync(path.join(root, 'a', 'b', 'c'), { recursive: true });
    fs.writeFileSync(path.join(root, 'a', 'b', 'c', 'deep.js'), 'x\n');
    const toolbox = createToolbox({ root, trackedFiles: null });
    const shallow = await toolbox.call('list_files', { path: '.', depth: 2 });
    assert.equal(shallow.truncated, true, '存在未展开的目录时必须标记截断');
    assert.ok(shallow.entries.some((entry) => entry.path === 'a/b' && entry.more === true));
    const deep = await toolbox.call('list_files', { path: '.', depth: 4 });
    assert.equal(deep.truncated, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- 以下为字面量/正则自动回退与 docs-only 范围说明的回归测试 ----

test('looksLikeRegexPattern 只认明显的正则结构，不误伤点号标识符与路径', () => {
  const regexLike = [
    'a|b|c',
    'Max Retries|maxRetries|retries',
    '[Tt]ranslat',
    'x[0-9]y',
    'timeout:\\s*\\d+',
    '#context\\b',
    '\\d+',
    '\\w',
    'foo(bar)',
    'data/|path.join(\'data\'',
    '^(a+)+$',
  ];
  for (const pattern of regexLike) {
    assert.equal(looksLikeRegexPattern(pattern), true, `应判为正则结构：${pattern}`);
  }
  const literalLike = [
    'apiUrl',
    'defaults.apiUrl',
    'foo.bar',
    'node.js',
    'src/pages/EditMonitor.vue',
    'http://x.com/a',
    '*.md',
    'src/**/*.js',
    'C:\\Users',
    // 落单的括号 / 方括号 / 空括号、空类不触发回退。
    'foo)',
    'path.join(',
    '[unclosed',
    '$t\\(',
    '()',
    '[]',
    '[^]',
    '',
  ];
  for (const pattern of literalLike) {
    assert.equal(looksLikeRegexPattern(pattern), false, `不应判为正则结构：${pattern}`);
  }
  assert.equal(looksLikeRegexPattern(undefined), false);
  assert.equal(looksLikeRegexPattern(42), false);
});

test('search_text 省略 regex 且字面量为 0 条时自动按正则重跑并标注', async () => {
  await withFixture(async (root) => {
    // 两个引擎（rg / JS）行为必须一致。
    for (const useRipgrep of [false, true]) {
      const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep });
      const result = await toolbox.call('search_text', { pattern: 'apiUrl|timeout' });
      assert.ok(result.count > 0, `引擎 ${result.engine} 应命中`);
      assert.equal(result.fallbackUsed, 'regex');
      assert.equal(result.regex, true, '返回的 regex 字段应反映实际执行的语义');
      assert.match(result.fallbackNote, /自动重跑并命中/);
      assert.ok(result.matches.some((match) => match.path === 'src/settings.js'));
      // 自动重跑只算一次搜索。
      assert.equal(toolbox.usageSummary().searches, 1);
    }
  });
});

test('search_text 显式传 regex:false 时保持纯字面量语义，不回退', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep: false });
    const result = await toolbox.call('search_text', { pattern: 'apiUrl|timeout', regex: false });
    assert.equal(result.count, 0);
    assert.equal(result.totalMatches, 0);
    assert.equal(result.regex, false);
    assert.equal(result.fallbackUsed, undefined, '显式 regex:false 不应触发回退');
    assert.equal(result.fallbackNote, undefined);
  });
});

test('search_text 显式传 regex:true 时直接按正则搜索，不加回退标注', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep: false });
    const result = await toolbox.call('search_text', { pattern: 'apiUrl|timeout', regex: true });
    assert.ok(result.count > 0);
    assert.equal(result.fallbackUsed, undefined);
    assert.equal(result.fallbackNote, undefined);
  });
});

test('search_text 字面量已命中时不回退，即使 pattern 含正则元字符', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-literal-'));
  try {
    fs.writeFileSync(path.join(root, 'README.md'), '写法示例：a|b 这种写法只在文档里出现\n');
    fs.writeFileSync(path.join(root, 'src.js'), 'const x = 1;\nconst y = 2;\n');
    const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep: false });
    const result = await toolbox.call('search_text', { pattern: 'a|b' });
    assert.equal(result.count, 1);
    assert.equal(result.matches[0].path, 'README.md');
    assert.equal(result.regex, false);
    assert.equal(result.fallbackUsed, undefined, '字面量已有命中时不应再按正则重跑');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('search_text 默认省略 regex 时不把 defaults.apiUrl 这类点号标识符误判为正则', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep: false });
    // 字面量能命中：正常返回，不带回退标注。
    const hit = await toolbox.call('search_text', { pattern: 'defaults.apiUrl' });
    assert.equal(hit.count, 1);
    assert.equal(hit.matches[0].path, 'src/settings.js');
    assert.equal(hit.fallbackUsed, undefined);

    // 字面量为 0 条：也不应触发正则重跑（点号不是正则结构）。
    const miss = await toolbox.call('search_text', { pattern: 'missing.field' });
    assert.equal(miss.count, 0);
    assert.equal(miss.fallbackUsed, undefined, '纯点号标识符不应触发正则回退');
    assert.equal(miss.regex, false);
  });
});

test('search_text 正则重跑同样无命中时如实说明，不能当作「不存在」的证据', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep: false });
    const result = await toolbox.call('search_text', { pattern: 'zzz-nope|yyy-nothing' });
    assert.equal(result.count, 0);
    assert.equal(result.fallbackUsed, 'regex-no-match');
    assert.match(result.fallbackNote, /不能单独当作/);
    assert.equal(result.regex, false, '没有命中时不应把结果标成正则语义');
  });
});

test('search_text 自动正则重跑遇到非法正则或 ReDoS 护栏时安全降级为 0 条', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep: false });
    // 嵌套量词：会被 ReDoS 护栏拒绝。
    const redos = await toolbox.call('search_text', { pattern: '(a+)+b|apiUrl' });
    assert.equal(redos.ok, true, '护栏拒绝不能让整次工具调用失败');
    assert.equal(redos.count, 0);
    assert.equal(redos.totalMatches, 0);
    assert.equal(redos.fallbackUsed, 'regex-rejected');
    assert.match(redos.fallbackNote, /被拒绝/);
    assert.match(redos.fallbackNote, /0 条不代表仓库里没有该内容/);

    // 语法非法（字符类未闭合）。
    const invalid = await toolbox.call('search_text', { pattern: 'foo|bar[' });
    assert.equal(invalid.ok, true);
    assert.equal(invalid.count, 0);
    assert.equal(invalid.fallbackUsed, 'regex-rejected');

    // 显式传 regex:true 时仍然如实抛错，不静默降级。
    await assert.rejects(
      () => toolbox.call('search_text', { pattern: '(a+)+b', regex: true }),
      (err) => err.code === 'INVALID_PATTERN',
    );
  });
});

test('search_text 自动正则回退在 docs-only 下同样生效且只命中文档', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, mode: 'docs-only', trackedFiles: null });
    const result = await toolbox.call('search_text', { pattern: 'apiUrl|入口' });
    assert.ok(result.count > 0);
    assert.equal(result.fallbackUsed, 'regex');
    assert.ok(result.matches.every((match) => isDocFile(match.path)), 'docs-only 回退结果仍只能是文档');
    assert.ok(!result.matches.some((match) => match.path === 'src/settings.js'));
  });
});

test('docs-only 下 search_text 目标范围被非文档文件占满时如实说明扫描范围', async () => {
  await withFixture(async (root) => {
    fs.mkdirSync(path.join(root, 'public', 'locales'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'public', 'locales', 'zh-cn.json'),
      JSON.stringify({ translate: '翻译', auto_mode: '自动模式' }, null, 2),
    );
    const docsOnly = createToolbox({ root, mode: 'docs-only', trackedFiles: null });

    // 语言包目录：docs-only 下 0 条，但必须说明是范围被过滤。
    const locales = await docsOnly.call('search_text', {
      pattern: 'translate',
      path: 'public/locales',
      glob: '*.json',
    });
    assert.equal(locales.count, 0);
    assert.equal(locales.skippedNonDocScope, true);
    assert.equal(locales.scannedDocFiles, 0);
    assert.equal(locales.skippedNonDocFiles, 1);
    assert.match(locales.scopeNote, /已跳过目标范围内 1 个非文档文件/);
    assert.match(locales.scopeNote, /0 条结果不代表仓库中不存在该内容/);
    assert.match(locales.scopeNote, /docs-and-source/);

    // 源码目录同样要说明。
    const source = await docsOnly.call('search_text', { pattern: 'apiUrl', path: 'src' });
    assert.equal(source.count, 0);
    assert.equal(source.skippedNonDocScope, true);
    assert.match(source.scopeNote, /0 条结果不代表仓库中不存在该内容/);

    // 指向单个非文档文件：范围里没有任何文档可扫。
    const single = await docsOnly.call('search_text', { pattern: 'apiUrl', path: 'src/settings.js' });
    assert.equal(single.count, 0);
    assert.equal(single.skippedNonDocScope, true);
    assert.equal(single.scannedDocFiles, 0);

    // 范围内全是文档时不需要这条说明。
    const docs = await docsOnly.call('search_text', { pattern: 'apiUrl', path: 'docs' });
    assert.ok(docs.count > 0);
    assert.equal(docs.skippedNonDocScope, undefined);
    assert.equal(docs.scopeNote, undefined);

    // docs-and-source 下没有这条说明，且真的能搜到语言包。
    const full = createToolbox({ root, mode: 'docs-and-source', trackedFiles: null });
    const hit = await full.call('search_text', { pattern: 'translate', path: 'public/locales', glob: '*.json' });
    assert.ok(hit.count > 0);
    assert.equal(hit.skippedNonDocScope, undefined);
  });
});

test('docs-only 下 list_files 跳过非文档文件时如实说明范围', async () => {
  await withFixture(async (root) => {
    const docsOnly = createToolbox({ root, mode: 'docs-only', trackedFiles: null });

    const rootListing = await docsOnly.call('list_files', { path: '.', depth: 2 });
    assert.equal(rootListing.skippedNonDocScope, true);
    assert.equal(rootListing.skippedNonDocFiles, 1, 'src/settings.js 被跳过');
    assert.match(rootListing.scopeNote, /不代表仓库中不存在/);
    assert.ok(rootListing.entries.every((entry) => entry.type !== 'file' || isDocFile(entry.path)));

    // 只有文档的目录不需要这条说明。
    const docsListing = await docsOnly.call('list_files', { path: 'docs' });
    assert.equal(docsListing.skippedNonDocScope, undefined);
    assert.equal(docsListing.scopeNote, undefined);

    // docs-and-source 下不出现这条说明。
    const full = createToolbox({ root, mode: 'docs-and-source', trackedFiles: null });
    const fullListing = await full.call('list_files', { path: '.', depth: 2 });
    assert.equal(fullListing.skippedNonDocScope, undefined);
    assert.equal(fullListing.scopeNote, undefined);
  });
});

test('search_text 工具描述明确提示含正则元字符时传 regex: true', () => {
  const root = makeFixture();
  try {
    const toolbox = createToolbox({ root: fs.realpathSync(root), trackedFiles: null });
    const schema = toolbox.toolSchemas().find((item) => item.function.name === 'search_text');
    assert.match(schema.function.description, /regex: true/);
    assert.match(schema.function.description, /元字符/);
    assert.match(schema.function.parameters.properties.regex.description, /自动按正则重跑/);
    assert.match(schema.function.parameters.properties.pattern.description, /regex: true/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- 以下为花括号 glob、空 glob 提示与工具调用预算分层的回归测试 ----

test('expandGlobBraces 展开一层无嵌套花括号，并拒绝嵌套与畸形写法', () => {
  assert.deepEqual(expandGlobBraces('*.{md,txt}'), ['*.md', '*.txt']);
  assert.deepEqual(expandGlobBraces('src/*.{js,ts}'), ['src/*.js', 'src/*.ts']);
  assert.deepEqual(expandGlobBraces('{src,docs}/*'), ['src/*', 'docs/*']);
  assert.deepEqual(expandGlobBraces('*.{js,ts,md,txt}'), ['*.js', '*.ts', '*.md', '*.txt']);
  // 不含花括号时原样返回。
  assert.deepEqual(expandGlobBraces('*.js'), ['*.js']);
  assert.deepEqual(expandGlobBraces('src/**/*.js'), ['src/**/*.js']);
  // 含逗号但分支为空：按空串参与展开（与 rg 一致，`*.{,}` 等价于两个 `*.`）。
  assert.deepEqual(expandGlobBraces('*.{,}'), ['*.', '*.']);
  assert.deepEqual(expandGlobBraces('src/{deep,}/*.js'), ['src/deep/*.js', 'src/*.js']);

  // 嵌套、畸形、不含逗号、分支过多：全部拒绝，且必须是可预期的错误码。
  const rejected = [
    '*.{js,{ts,md}}',
    '*.{js',
    '*.js}',
    '{{',
    '}}',
    '{src}',
    '*.{}',
    '{a,b,c,d,e}{1,2,3,4,5}',
    'x'.repeat(201),
    '',
  ];
  for (const glob of rejected) {
    assert.throws(
      () => expandGlobBraces(glob),
      (err) => err instanceof GlobError && err.code === 'INVALID_GLOB',
      `应当拒绝：${glob.slice(0, 40)}`,
    );
  }
  // 展开后的分支数始终不超过上限：不存在由输入构造出大量分支的可能。
  assert.ok(expandGlobBraces('{a,b}{c,d}{e,f}').length <= 16);
});

test('花括号 glob 在 rg 与 JS 两个引擎里命中同样的文件', async () => {
  await withFixture(async (root) => {
    for (const useRipgrep of [false, true]) {
      const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep });
      // 夹具里：README.md、docs/config.md、docs/notes.txt、src/settings.js。
      const docs = await toolbox.call('search_text', { pattern: 'apiUrl', glob: '*.{md,txt}' });
      assert.ok(docs.count >= 2, `引擎 ${docs.engine} 应命中文档`);
      assert.ok(docs.matches.every((match) => /\.(md|txt)$/.test(match.path)), '只能命中 md/txt');
      assert.ok(docs.matches.some((match) => match.path === 'docs/config.md'));
      assert.ok(docs.matches.some((match) => match.path === 'docs/notes.txt'));
      assert.ok(!docs.matches.some((match) => match.path === 'src/settings.js'));
      assert.equal(docs.emptyGlobScope, undefined, '有匹配到文件时不应标注空范围');

      // 带目录前缀的展开：src/*.{js,ts} 只匹配 src 下第一层。
      const scoped = await toolbox.call('search_text', { pattern: 'apiUrl', glob: 'src/*.{js,ts}' });
      assert.ok(scoped.matches.every((match) => match.path === 'src/settings.js'));
    }
  });
});

test('rg 与 JS 引擎在花括号 glob 下的匹配集合完全一致', async () => {
  await withFixture(async (root) => {
    const rg = createToolbox({ root, trackedFiles: null, useRipgrep: true });
    const js = createToolbox({ root, trackedFiles: null, useRipgrep: false });
    const key = (result) => result.matches.map((match) => `${match.path}:${match.line}`).sort().join('|');
    for (const glob of ['*.{md,txt}', '*.{js,ts}', '{src,docs}/*', 'src/*.{js,ts}']) {
      const a = await rg.call('search_text', { pattern: 'apiUrl', glob });
      const b = await js.call('search_text', { pattern: 'apiUrl', glob });
      assert.equal(key(a), key(b), `两个引擎结果不一致：${glob}`);
      assert.equal(a.count, b.count, `两个引擎计数不一致：${glob}`);
    }
  });
});

test('glob 没有匹配到任何候选文件时标注 emptyGlobScope 与 scopeNote', async () => {
  await withFixture(async (root) => {
    for (const useRipgrep of [false, true]) {
      const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep });
      const result = await toolbox.call('search_text', { pattern: 'apiUrl', glob: '*.{vue,svelte}' });
      assert.equal(result.count, 0);
      assert.equal(result.totalMatches, 0);
      assert.equal(result.emptyGlobScope, true, `引擎 ${result.engine} 应标注空范围`);
      assert.equal(result.scannedFiles, 0);
      assert.match(result.scopeNote, /没有匹配到任何候选文件/);
      assert.match(result.scopeNote, /0 条结果不代表仓库中无此内容/);
      // 说明里要写出展开后的分支，方便模型改写 glob。
      assert.match(result.scopeNote, /\*\.vue/);
      assert.match(result.scopeNote, /\*\.svelte/);
    }
  });
});

test('glob 合法且匹配到文件但确实 0 条命中时，不标 emptyGlobScope', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep: false });
    const result = await toolbox.call('search_text', { pattern: 'zzz-nothing-here', glob: '*.{md,txt}' });
    assert.equal(result.count, 0);
    assert.equal(result.emptyGlobScope, undefined, '扫描过文件、只是没命中，不属于空范围');
    assert.equal(result.scopeNote, undefined);
  });
});

test('非法 glob 一律被拒绝，且不会把畸形写法交给 rg', async () => {
  await withFixture(async (root) => {
    for (const useRipgrep of [false, true]) {
      const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep });
      for (const glob of ['*.{js,{ts,md}}', '*.{js', '*.js}', '{src}', '*.{}']) {
        await assert.rejects(
          () => toolbox.call('search_text', { pattern: 'apiUrl', glob }),
          (err) => err instanceof ToolError && err.code === 'INVALID_GLOB',
          `应当拒绝：${glob}`,
        );
      }
      // 取反写法仍然被拒。
      await assert.rejects(
        () => toolbox.call('search_text', { pattern: 'apiUrl', glob: '!src/**' }),
        (err) => err.code === 'INVALID_GLOB',
      );
    }
  });
});

test('畸形花括号不会造成灾难性回溯：超长输入也立即返回', () => {
  // 大量未配对花括号与量词的组合：必须立即抛错而不是卡住事件循环。
  const started = Date.now();
  for (let i = 0; i < 200; i += 1) {
    assert.throws(() => expandGlobBraces(`${'{a,'.repeat(60)}x`), (err) => err.code === 'INVALID_GLOB');
  }
  assert.ok(Date.now() - started < 2000, '畸形 glob 的处理必须是线性时间');
});

test('工具调用预算按模式分层：docs-and-source 60、docs-only 30', async () => {
  await withFixture(async (root) => {
    assert.equal(DEFAULT_MAX_TOOL_CALLS_BY_MODE['docs-and-source'], 60);
    assert.equal(DEFAULT_MAX_TOOL_CALLS_BY_MODE['docs-only'], 30);

    const source = createToolbox({ root, mode: 'docs-and-source', trackedFiles: null });
    const docs = createToolbox({ root, mode: 'docs-only', trackedFiles: null });
    assert.equal(source.limits.maxToolCalls, 60);
    assert.equal(docs.limits.maxToolCalls, 30);
    assert.equal(source.usageSummary().maxToolCalls, 60);

    // 显式覆盖优先于分层默认值；非法覆盖值不生效。
    const overridden = createToolbox({ root, mode: 'docs-and-source', trackedFiles: null, maxToolCalls: 5 });
    assert.equal(overridden.limits.maxToolCalls, 5);
    const viaLimits = createToolbox({ root, mode: 'docs-and-source', trackedFiles: null, limits: { maxToolCalls: 7 } });
    assert.equal(viaLimits.limits.maxToolCalls, 7);
    const invalid = createToolbox({ root, mode: 'docs-and-source', trackedFiles: null, maxToolCalls: 'abc' });
    assert.equal(invalid.limits.maxToolCalls, 60, '非法覆盖应回落到按模式默认值');
    const zero = createToolbox({ root, mode: 'docs-only', trackedFiles: null, maxToolCalls: 0 });
    assert.equal(zero.limits.maxToolCalls, 30, '0 不是合法上限，应回落');
  });
});

test('docs-and-source 实际能用到超过 30 次工具调用（修复 BUDGET_EXCEEDED 硬约束）', async () => {
  await withFixture(async (root) => {
    const toolbox = createToolbox({ root, mode: 'docs-and-source', trackedFiles: null });
    // qa-pilot-followup §5.1：轮数放宽到 20 后，固定 30 次的调用上限成为新的瓶颈
    // （6 次 docs-and-source 运行里 4 次用满 30 次并被拒）。现在第 31 次仍然成功。
    for (let i = 0; i < 31; i += 1) {
      await toolbox.call('find_docs');
    }
    assert.equal(toolbox.usageSummary().toolCalls, 31);
    // 上限是 60：第 61 次才被拒。
    for (let i = 0; i < 29; i += 1) await toolbox.call('find_docs');
    assert.equal(toolbox.usageSummary().toolCalls, 60);
    await assert.rejects(() => toolbox.call('find_docs'), (err) => err.code === 'BUDGET_EXCEEDED');

    // docs-only 仍然是 30 次。
    const docs = createToolbox({ root, mode: 'docs-only', trackedFiles: null });
    for (let i = 0; i < 30; i += 1) await docs.call('find_docs');
    await assert.rejects(() => docs.call('find_docs'), (err) => err.code === 'BUDGET_EXCEEDED');
  });
});

test('parseMaxToolCalls 只接受 1～200 的整数', () => {
  assert.equal(parseMaxToolCalls(60), 60);
  assert.equal(parseMaxToolCalls('45'), 45);
  assert.equal(parseMaxToolCalls(' 12 '), 12);
  for (const bad of ['0', '-3', 'abc', '', '1.5', '201', null, undefined, '12abc']) {
    assert.equal(parseMaxToolCalls(bad), null, `非法值：${bad}`);
  }
});

test('search_text 工具描述说明花括号展开与空 glob 提示', () => {
  const root = makeFixture();
  try {
    const toolbox = createToolbox({ root: fs.realpathSync(root), trackedFiles: null });
    const schema = toolbox.toolSchemas().find((item) => item.function.name === 'search_text');
    assert.match(schema.function.parameters.properties.glob.description, /花括号展开/);
    assert.match(schema.function.parameters.properties.glob.description, /emptyGlobScope/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- 以下为「转义标点漏判」修复的回归测试（multi-ai-tools-iter 2026-12-06） ----

test('looksLikeRegexPattern 认转义标点：config\\.json 这类文件名写法不再漏判', () => {
  // 模型写文件名时习惯转义点号；这类 pattern 按字面量必然 0 条，按正则才有命中。
  const escapedPunctuation = [
    'config\\.json',
    'config\\.sqlite',
    'settings\\.json',
    'a\\.b\\.c',
    'path\\/to',
    '\\[warn\\]',
    'x\\{2\\}',
    'a\\+b',
    'foo\\)\\.bar',
    'a\\|b',
    '\\$HOME',
    'a\\*b',
    'x\\?y',
    'a\\^b',
    'back\\\\slash',
    // 成对的转义括号仍然算正则结构。
    'sendNotification\\(\\)',
  ];
  for (const pattern of escapedPunctuation) {
    assert.equal(looksLikeRegexPattern(pattern), true, `应判为正则结构：${pattern}`);
  }

  // 未转义的点号标识符、路径、版本号与 Windows 路径仍不算正则结构。
  const stillLiteral = [
    'defaults.apiUrl',
    'foo.bar',
    'node.js',
    'src/pages/EditMonitor.vue',
    'http://x.com/a',
    '*.md',
    'src/**/*.js',
    'C:\\Users',
    'v1.2.3',
    'snake_case',
    'kebab-case',
    '~/.claude',
    // 落单的转义左括号按设计保持字面量：转义括号只认成对写法。
    'sendNotification\\(',
    '$t\\(',
    '',
  ];
  for (const pattern of stillLiteral) {
    assert.equal(looksLikeRegexPattern(pattern), false, `不应判为正则结构：${pattern}`);
  }
  assert.equal(looksLikeRegexPattern(undefined), false);
});

test('search_text 对转义点号的文件名写法自动按正则重跑并命中', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-escaped-'));
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'README.md'), '配置文件是 config.json。\n');
    fs.writeFileSync(path.join(root, 'src', 'constants.ts'), 'export const FILE = "config.json";\n');
    for (const useRipgrep of [false, true]) {
      const toolbox = createToolbox({ root: fs.realpathSync(root), trackedFiles: null, useRipgrep });
      // 字面量搜 `config\.json` 必然 0 条；旧实现不回退，这里应自动按正则重跑并命中 2 条。
      const result = await toolbox.call('search_text', { pattern: 'config\\.json' });
      assert.equal(result.totalMatches, 2, `引擎 ${result.engine} 应命中 2 条`);
      assert.equal(result.fallbackUsed, 'regex');
      assert.equal(result.regex, true);
      assert.match(result.fallbackNote, /自动重跑并命中/);
      assert.deepEqual(
        result.matches.map((m) => m.path).sort(),
        ['README.md', 'src/constants.ts'],
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('search_text 显式传 regex:false 时转义点号也不回退', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-escaped-explicit-'));
  try {
    fs.writeFileSync(path.join(root, 'README.md'), '配置文件是 config.json。\n');
    const toolbox = createToolbox({ root: fs.realpathSync(root), trackedFiles: null, useRipgrep: false });
    const result = await toolbox.call('search_text', { pattern: 'config\\.json', regex: false });
    assert.equal(result.totalMatches, 0);
    assert.equal(result.fallbackUsed, undefined, '显式 regex:false 不应触发回退');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('search_text 转义点号写法在仓库里确实不存在时如实说明，不当作否定证据', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-escaped-miss-'));
  try {
    fs.writeFileSync(path.join(root, 'README.md'), '这里没有那个文件。\n');
    const toolbox = createToolbox({ root: fs.realpathSync(root), trackedFiles: null, useRipgrep: false });
    const result = await toolbox.call('search_text', { pattern: 'absent\\.json' });
    assert.equal(result.totalMatches, 0);
    assert.equal(result.fallbackUsed, 'regex-no-match');
    assert.match(result.fallbackNote, /不能单独当作/);
    assert.equal(result.regex, false, '没有命中时不应把结果标成正则语义');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findFilesByBasename 只返回可读的同名文件，并遵守忽略目录与 docs-only', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-basename-'));
  try {
    fs.mkdirSync(path.join(root, 'src', 'gateway'), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'gateway', 'executor.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(root, 'docs', 'routing.md'), '# routing\n');
    fs.writeFileSync(path.join(root, 'docs', 'zh', 'routing.md').replace(/zh\/routing\.md$/, 'routing.md'), '# zh\n');
    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'executor.ts'), 'noise\n');
    fs.writeFileSync(path.join(root, 'src', 'gateway', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));

    const realRoot = fs.realpathSync(root);
    const toolbox = createToolbox({ root: realRoot, trackedFiles: null });
    // 唯一同名文件：只返回 src 下的那个，node_modules 里的同名文件被忽略目录过滤掉。
    assert.deepEqual(await toolbox.findFilesByBasename('executor.ts'), ['src/gateway/executor.ts']);
    // 同名文件有两个：不猜，两个都返回，由调用方判断是否唯一。
    assert.deepEqual(await toolbox.findFilesByBasename('routing.md'), ['docs/routing.md']);
    // 二进制扩展名不返回。
    assert.deepEqual(await toolbox.findFilesByBasename('logo.png'), []);
    // 仓库里没有这个名字。
    assert.deepEqual(await toolbox.findFilesByBasename('absent.ts'), []);
    // 含目录分隔符的不是 basename，直接返回空。
    assert.deepEqual(await toolbox.findFilesByBasename('src/gateway/executor.ts'), []);
    assert.deepEqual(await toolbox.findFilesByBasename(''), []);
    assert.deepEqual(await toolbox.findFilesByBasename(undefined), []);
    // 不消耗工具预算。
    assert.equal(toolbox.usageSummary().toolCalls, 0);

    // docs-only 下只返回文档类文件。
    const docOnly = createToolbox({ root: realRoot, mode: 'docs-only', trackedFiles: null });
    assert.deepEqual(await docOnly.findFilesByBasename('executor.ts'), []);
    assert.deepEqual(await docOnly.findFilesByBasename('routing.md'), ['docs/routing.md']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findFilesByBasename 不返回凭据类文件与未跟踪文件', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-basename-secret-'));
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'settings.json'), '{}\n');
    fs.writeFileSync(path.join(root, 'src', '.env'), 'TOKEN=1\n');
    fs.writeFileSync(path.join(root, 'src', 'secrets.json'), '{}\n');
    const realRoot = fs.realpathSync(root);
    const toolbox = createToolbox({ root: realRoot, trackedFiles: null });
    assert.deepEqual(await toolbox.findFilesByBasename('.env'), [], '凭据类文件不返回');
    assert.deepEqual(await toolbox.findFilesByBasename('secrets.json'), [], '凭据类文件不返回');

    // 未跟踪文件在有 git 清单时同样不返回。
    const tracked = new Set(['src/settings.json']);
    const withTracked = createToolbox({ root: realRoot, trackedFiles: tracked });
    assert.deepEqual(await withTracked.findFilesByBasename('settings.json'), ['src/settings.json']);
    assert.deepEqual(await withTracked.findFilesByBasename('secrets.json'), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findFilesByPathSuffix 按路径段匹配尾部路径，不误伤同后缀的更长文件名', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-suffix-'));
  try {
    fs.mkdirSync(path.join(root, 'packages', 'core', 'src', 'gateway', 'core-runtime'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src', 'core-runtime'), { recursive: true });
    fs.mkdirSync(path.join(root, 'node_modules', 'pkg', 'core-runtime'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'packages', 'core', 'src', 'gateway', 'core-runtime', 'router-plugin.ts'),
      'export const a = 1;\n',
    );
    // 同名文件在另一个目录：后缀匹配到两个，调用方不能猜。
    fs.writeFileSync(path.join(root, 'src', 'core-runtime', 'router-plugin.ts'), 'export const b = 2;\n');
    // 忽略目录里的同名文件不参与。
    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'core-runtime', 'router-plugin.ts'), 'noise\n');
    // 段边界：`xrouter-plugin.ts` 不能被 `router-plugin.ts` 匹配到。
    fs.writeFileSync(path.join(root, 'src', 'core-runtime', 'xrouter-plugin.ts'), 'export const c = 3;\n');

    const realRoot = fs.realpathSync(root);
    const toolbox = createToolbox({ root: realRoot, trackedFiles: null });
    assert.deepEqual(
      await toolbox.findFilesByPathSuffix('core-runtime/router-plugin.ts'),
      ['packages/core/src/gateway/core-runtime/router-plugin.ts', 'src/core-runtime/router-plugin.ts'],
    );
    // 段边界生效：`router-plugin.ts` 不会匹配到 `xrouter-plugin.ts`。
    assert.deepEqual(
      await toolbox.findFilesByPathSuffix('router-plugin.ts'),
      ['packages/core/src/gateway/core-runtime/router-plugin.ts', 'src/core-runtime/router-plugin.ts'],
    );
    assert.deepEqual(await toolbox.findFilesByPathSuffix('xrouter-plugin.ts'), ['src/core-runtime/xrouter-plugin.ts']);
    assert.deepEqual(await toolbox.findFilesByPathSuffix('absent/router-plugin.ts'), []);
    // 非法后缀：空、绝对路径、结尾斜杠、含 . 或 .. 段。
    for (const bad of ['', '/abs/x.ts', 'core-runtime/', '../x.ts', 'core-runtime/./x.ts', undefined, 42]) {
      assert.deepEqual(await toolbox.findFilesByPathSuffix(bad), [], `非法后缀：${bad}`);
    }
    assert.equal(toolbox.usageSummary().toolCalls, 0, '不消耗工具预算');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- 以下为体积上限一致性的回归测试 ----
// 历史（multi-ai-tools-iter 2026-12-06）：magpie 的 docs/subsystems/gateway-routing.md 有 1.05MB，
// 当时 fileMaxBytes=1MB 一刀切，read_file 读不了、两个引擎搜索口径还不一致。
// Wave 1 改为分层阈值：<=1MB 整读；1MB～8MB 纯文本走流式；>8MB 或含 NUL 一律拒绝。

/** 生成一个体积可控的文本文件：第 markerLine 行写 marker，其余为填充行。 */
function writeLargeTextFile(absPath, { targetBytes, markerLine, marker = 'needle-marker' }) {
  const parts = [];
  let bytes = 0;
  let lineNo = 0;
  while (bytes < targetBytes) {
    lineNo += 1;
    const text = lineNo === markerLine ? `${marker} 第 ${lineNo} 行` : `填充行 ${lineNo} ${'x'.repeat(60)}`;
    parts.push(text);
    bytes += Buffer.byteLength(text, 'utf8') + 1;
  }
  fs.writeFileSync(absPath, `${parts.join('\n')}\n`, 'utf8');
  return lineNo;
}

test('1MB～8MB 文本文件：read_file 走流式区间读取，只返回目标行', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-stream-'));
  try {
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    const totalLines = writeLargeTextFile(path.join(root, 'docs', 'big.md'), {
      targetBytes: 1_200_000,
      markerLine: 4352,
    });
    const stat = fs.statSync(path.join(root, 'docs', 'big.md'));
    assert.ok(stat.size > 1_000_000 && stat.size <= 8_000_000, '夹具应落在 1MB～8MB 区间');

    const toolbox = createToolbox({ root, trackedFiles: null });
    const result = await toolbox.call('read_file', { path: 'docs/big.md', startLine: 4348, endLine: 4368 });
    assert.equal(result.streamed, true, '大文本文件应走流式路径');
    assert.equal(result.totalLines, totalLines, '流式读取仍要给出全文件总行数');
    assert.equal(result.startLine, 4348);
    assert.equal(result.endLine, 4368);
    assert.equal(result.lines.length, 21);
    assert.equal(result.lines[0].n, 4348);
    assert.match(result.lines.find((l) => l.n === 4352).text, /needle-marker/);
    assert.equal(result.truncated, false, '明确只要 21 行时不算截断');
    // 返回内容不含整文件：只缓存了目标区间。
    const returnedChars = result.lines.reduce((sum, l) => sum + l.text.length, 0);
    assert.ok(returnedChars < 10_000, `只应返回目标区间，实际 ${returnedChars} 字符`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('1MB～8MB 文本文件：verifyCitation 流式核实行号范围', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-stream-'));
  try {
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    const totalLines = writeLargeTextFile(path.join(root, 'docs', 'big.md'), {
      targetBytes: 1_200_000,
      markerLine: 4352,
    });
    const toolbox = createToolbox({ root, trackedFiles: null });

    const ok = await toolbox.verifyCitation('docs/big.md', 4352);
    assert.equal(ok.ok, true, '流式核实应通过');
    assert.equal(ok.totalLines, totalLines);

    const range = await toolbox.verifyCitation('docs/big.md', 4357, 4364);
    assert.equal(range.ok, true);

    const tooFar = await toolbox.verifyCitation('docs/big.md', totalLines + 1);
    assert.equal(tooFar.ok, false);
    assert.equal(tooFar.reason, 'LINE_OUT_OF_RANGE');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('1MB～8MB 文本文件：search_text 在 rg 与 JS 两个引擎下命中一致', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-stream-'));
  try {
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    writeLargeTextFile(path.join(root, 'docs', 'big.md'), { targetBytes: 1_200_000, markerLine: 4352 });
    fs.writeFileSync(path.join(root, 'docs', 'small.md'), '# small\n\nneedle-marker 也在小文件里。\n');

    const results = [];
    for (const useRipgrep of [true, false]) {
      const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep });
      // 目录范围
      const scoped = await toolbox.call('search_text', { pattern: 'needle-marker', path: 'docs' });
      assert.equal(scoped.totalMatches, 2, `${useRipgrep ? 'ripgrep' : 'js'} 引擎应命中大文件与小文件各 1 条`);
      assert.deepEqual(
        scoped.matches.map((m) => `${m.path}:${m.line}`).sort(),
        ['docs/big.md:4352', 'docs/small.md:3'],
      );
      assert.equal(scoped.skippedOversizedFiles, undefined, '流式上限内的文件不算超限');
      // path 直接点名大文件：rg 的 --max-filesize 在这种写法下会被忽略，必须同样命中。
      const direct = await toolbox.call('search_text', { pattern: 'needle-marker', path: 'docs/big.md' });
      assert.equal(direct.totalMatches, 1);
      assert.equal(direct.matches[0].line, 4352);
      results.push(scoped.matches.map((m) => `${m.path}:${m.line}`).sort().join('|'));
    }
    assert.equal(results[0], results[1], '两个引擎命中集合必须完全一致');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('超过 8MB 的文件被拒绝（FILE_TOO_LARGE），两个引擎都不搜', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-oversized-'));
  try {
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    writeLargeTextFile(path.join(root, 'docs', 'huge.md'), { targetBytes: 8_500_000, markerLine: 10 });
    fs.writeFileSync(path.join(root, 'docs', 'small.md'), '# small\n\nneedle-marker 在这里。\n');

    for (const useRipgrep of [true, false]) {
      const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep });
      const scoped = await toolbox.call('search_text', { pattern: 'needle-marker', path: 'docs' });
      assert.equal(scoped.totalMatches, 1, '只应命中未超限的那个文件');
      assert.deepEqual(scoped.matches.map((m) => m.path), ['docs/small.md']);
      assert.equal(scoped.skippedOversizedFiles, 1, '应如实报告跳过了 1 个超限文件');
      assert.match(scoped.scopeNote ?? '', /超过 8000000 字节上限/, '必须明说存在超限文件');
      assert.match(scoped.scopeNote ?? '', /0 条结果不代表/, '并说明 0 条不等于不存在');

      // path 直接点名超限文件：rg 的 --max-filesize 在这种写法下会被忽略，
      // 所以必须由候选阶段拦住，两个引擎结论才一致。
      const direct = await toolbox.call('search_text', { pattern: 'needle-marker', path: 'docs/huge.md' });
      assert.equal(direct.totalMatches, 0, '点名超限文件时两个引擎都不应命中');
      assert.equal(direct.skippedOversizedFiles, 1);
    }

    const toolbox = createToolbox({ root, trackedFiles: null });
    await assert.rejects(
      () => toolbox.call('read_file', { path: 'docs/huge.md', startLine: 1, endLine: 10 }),
      (err) => err.code === 'FILE_TOO_LARGE',
    );
    const verify = await toolbox.verifyCitation('docs/huge.md', 5);
    assert.equal(verify.ok, false);
    assert.equal(verify.reason, 'FILE_TOO_LARGE');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('含 NUL 字节的二进制文件被拒绝（BINARY_FILE），即使体积在流式上限内', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-binary-'));
  try {
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    // 1.2MB、NUL 在很靠后的位置：只看开头 8KB 会误判成文本。
    const parts = [Buffer.from('needle-marker 在 NUL 之前\n', 'utf8')];
    parts.push(Buffer.alloc(1_200_000, 0x78));
    parts.push(Buffer.from([0x00]));
    parts.push(Buffer.from('needle-marker 在 NUL 之后\n', 'utf8'));
    fs.writeFileSync(path.join(root, 'docs', 'bin.dat'), Buffer.concat(parts));
    fs.writeFileSync(path.join(root, 'docs', 'small.md'), '# small\n\nneedle-marker 在这里。\n');

    for (const useRipgrep of [true, false]) {
      const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep });
      const scoped = await toolbox.call('search_text', { pattern: 'needle-marker', path: 'docs' });
      assert.equal(scoped.totalMatches, 1, `${useRipgrep ? 'ripgrep' : 'js'} 引擎都不应命中含 NUL 的文件`);
      assert.deepEqual(scoped.matches.map((m) => m.path), ['docs/small.md']);

      // 点名二进制文件：rg 的二进制检测在这种写法下会被忽略，必须由候选阶段拦住。
      const direct = await toolbox.call('search_text', { pattern: 'needle-marker', path: 'docs/bin.dat' });
      assert.equal(direct.totalMatches, 0);
    }

    const toolbox = createToolbox({ root, trackedFiles: null });
    await assert.rejects(
      () => toolbox.call('read_file', { path: 'docs/bin.dat', startLine: 1, endLine: 5 }),
      (err) => err.code === 'BINARY_FILE',
    );
    const verify = await toolbox.verifyCitation('docs/bin.dat', 1);
    assert.equal(verify.ok, false);
    assert.equal(verify.reason, 'BINARY_FILE');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('没有超限文件时不出现体积上限说明，搜索结果不受影响', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-oversized-'));
  try {
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'small.md'), '# small\n\nneedle 在这里。\n');
    for (const useRipgrep of [true, false]) {
      const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep });
      const r = await toolbox.call('search_text', { pattern: 'needle', path: 'docs' });
      assert.equal(r.totalMatches, 1);
      assert.equal(r.skippedOversizedFiles, undefined, '没有超限文件时不应凭空出现该字段');
      assert.doesNotMatch(r.scopeNote ?? '', /字节上限/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- 以下为 find_docs 优先级排序与目录摘要的回归测试（Wave 1） ----

test('find_docs 优先级排序：user-manual / guides 排在 release-notes 之前', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-finddocs-'));
  try {
    fs.mkdirSync(path.join(root, 'docs', 'user-manual', 'zh'), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs', 'guides'), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs', 'release-notes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'README.md'), '# demo\n');
    fs.writeFileSync(path.join(root, 'README_ZH.md'), '# demo 中文\n');
    fs.writeFileSync(path.join(root, 'docs', 'user-manual', 'zh', '4-proxy.md'), '代理设置\n');
    fs.writeFileSync(path.join(root, 'docs', 'guides', 'quickstart.md'), '快速开始\n');
    for (let i = 0; i < 60; i += 1) {
      fs.writeFileSync(path.join(root, 'docs', 'release-notes', `v1.0.${i}.md`), `发布说明 ${i}\n`);
    }

    const toolbox = createToolbox({ root, trackedFiles: null });
    const result = await toolbox.call('find_docs');
    const paths = result.entries.map((e) => e.path);
    const indexOf = (p) => paths.indexOf(p);

    assert.ok(indexOf('README.md') === 0, '根目录 README 必须排第一');
    assert.ok(paths.includes('README_ZH.md'), '多语言 README 也要收录');
    assert.ok(indexOf('docs/user-manual/zh/4-proxy.md') >= 0, '用户手册必须进入前 40 条');
    assert.ok(indexOf('docs/guides/quickstart.md') >= 0, '指南必须进入前 40 条');
    assert.ok(
      indexOf('docs/user-manual/zh/4-proxy.md') < indexOf('docs/release-notes/v1.0.0.md'),
      '手册必须排在发布说明之前',
    );
    // 降权生效：40 条配额里发布说明不该占满。
    const releaseListed = paths.filter((p) => p.startsWith('docs/release-notes/')).length;
    assert.ok(releaseListed < 60, '发布说明不应占满配额');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('find_docs 截断时返回 directorySummary，如实给出全仓文档分布', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-finddocs-'));
  try {
    fs.mkdirSync(path.join(root, 'docs', 'user-manual'), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs', 'release-notes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'README.md'), '# demo\n');
    for (let i = 0; i < 82; i += 1) {
      fs.writeFileSync(path.join(root, 'docs', 'user-manual', `m${i}.md`), `手册 ${i}\n`);
    }
    for (let i = 0; i < 242; i += 1) {
      fs.writeFileSync(path.join(root, 'docs', 'release-notes', `r${i}.md`), `发布 ${i}\n`);
    }

    const toolbox = createToolbox({ root, trackedFiles: null });
    const result = await toolbox.call('find_docs');
    assert.equal(result.count, 40, '受 maxEntries 上限约束');
    assert.equal(result.truncated, true);
    assert.ok(result.droppedCount > 0);
    assert.ok(Array.isArray(result.directorySummary), '截断时必须给出目录分布');
    assert.match(result.directorySummaryNote ?? '', /directorySummary/);

    const byDir = new Map(result.directorySummary.map((d) => [d.dir, d]));
    assert.equal(byDir.get('docs/release-notes').total, 242, '如实统计发布说明总数');
    assert.equal(byDir.get('docs/user-manual').total, 82, '如实统计手册总数');
    // 排序：文档多的目录在前。
    assert.equal(result.directorySummary[0].dir, 'docs/release-notes');
    // listed 不超过 total。
    for (const d of result.directorySummary) assert.ok(d.listed <= d.total);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('find_docs 未截断时不返回 directorySummary', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-finddocs-'));
  try {
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'README.md'), '# demo\n');
    fs.writeFileSync(path.join(root, 'docs', 'config.md'), '配置\n');
    const toolbox = createToolbox({ root, trackedFiles: null });
    const result = await toolbox.call('find_docs');
    assert.equal(result.truncated, false);
    assert.equal(result.directorySummary, undefined, '没有截断时不需要目录摘要');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('isDocFile：.mdx 与文档目录下的 .astro 放行，源码目录的 .astro 被拒绝', () => {
  // .mdx 是通用文档格式，任何位置都算文档。
  assert.equal(isDocFile('guide.mdx'), true);
  assert.equal(isDocFile('src/content/intro.mdx'), true);
  // 文档路径下的 .astro 算文档页。
  assert.equal(isDocFile('docs/src/pages/routing.astro'), true);
  assert.equal(isDocFile('docs/src/pages/en/configuration/config-file.astro'), true);
  assert.equal(isDocFile('content/docs/index.astro'), true);
  assert.equal(isDocFile('src/content/docs/zh/index.astro'), true);
  assert.equal(isDocFile('wiki/page.astro'), true);
  // 非文档目录下的 .astro 是组件代码，docs-only 必须拒绝。
  assert.equal(isDocFile('src/components/Widget.astro'), false);
  assert.equal(isDocFile('src/pages/index.astro'), false);
  assert.equal(isDocFile('components/Button.astro'), false);
  // 文档站内部的代码/资源目录即使在 docs/ 下也不是文档页。
  assert.equal(isDocFile('docs/src/components/Redirect.astro'), false);
  assert.equal(isDocFile('docs/src/layouts/Base.astro'), false);
  assert.equal(isDocFile('docs/src/styles/global.astro'), false);
  assert.equal(isDocFile('docs/src/i18n/ui.astro'), false);
  // 原有判定不受影响。
  assert.equal(isDocFile('README.md'), true);
  assert.equal(isDocFile('docs/config.md'), true);
  assert.equal(isDocFile('src/settings.js'), false);
});

test('docs-only：文档目录下的 .astro 可读可搜，源码目录的 .astro 被程序级拒绝', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-astro-'));
  try {
    fs.mkdirSync(path.join(root, 'docs', 'src', 'pages'), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs', 'src', 'components'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src', 'components'), { recursive: true });
    fs.writeFileSync(path.join(root, 'README.md'), '# demo\n');
    fs.writeFileSync(path.join(root, 'docs', 'src', 'pages', 'routing.astro'), '---\ntitle: 路由\n---\napiUrl 配置\n');
    fs.writeFileSync(path.join(root, 'docs', 'src', 'components', 'Redirect.astro'), '<div>apiUrl 组件</div>\n');
    fs.writeFileSync(path.join(root, 'src', 'components', 'Widget.astro'), '<div>apiUrl 组件</div>\n');

    const docsOnly = createToolbox({ root, mode: 'docs-only', trackedFiles: null });
    const doc = await docsOnly.call('read_file', { path: 'docs/src/pages/routing.astro' });
    assert.match(doc.lines.map((l) => l.text).join('\n'), /apiUrl 配置/);

    await assert.rejects(
      () => docsOnly.call('read_file', { path: 'src/components/Widget.astro' }),
      (err) => err.code === 'DOCS_ONLY_VIOLATION',
      '源码目录下的 .astro 必须被拒绝',
    );
    // 文档站内部的组件目录同样不是文档页。
    await assert.rejects(
      () => docsOnly.call('read_file', { path: 'docs/src/components/Redirect.astro' }),
      (err) => err.code === 'DOCS_ONLY_VIOLATION',
      'docs/src/components 下的 .astro 必须被拒绝',
    );

    const search = await docsOnly.call('search_text', { pattern: 'apiUrl' });
    assert.ok(search.matches.some((m) => m.path === 'docs/src/pages/routing.astro'));
    assert.ok(!search.matches.some((m) => m.path === 'src/components/Widget.astro'));

    const listing = await docsOnly.call('list_files', { path: '.', depth: 4 });
    assert.ok(listing.entries.some((e) => e.path === 'docs/src/pages/routing.astro'));
    assert.ok(!listing.entries.some((e) => e.path === 'src/components/Widget.astro'));

    const verify = await docsOnly.verifyCitation('src/components/Widget.astro', 1);
    assert.equal(verify.ok, false);
    assert.equal(verify.reason, 'DOCS_ONLY_VIOLATION');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- 以下为检索收敛效率的回归测试（Wave 1） ----

test('search_text 截断时返回 hitsByDir，按前两级目录统计全部命中', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-hitsbydir-'));
  try {
    for (const dir of ['src/core', 'src/ui', 'docs']) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    // src/core 命中最多（30 条），src/ui 10 条，docs 5 条。
    for (let i = 0; i < 30; i += 1) fs.writeFileSync(path.join(root, 'src', 'core', `c${i}.js`), 'needle\n');
    for (let i = 0; i < 10; i += 1) fs.writeFileSync(path.join(root, 'src', 'ui', `u${i}.js`), 'needle\n');
    for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(root, 'docs', `d${i}.md`), 'needle\n');

    for (const useRipgrep of [true, false]) {
      const toolbox = createToolbox({ root, trackedFiles: null, useRipgrep });
      const r = await toolbox.call('search_text', { pattern: 'needle', maxMatches: 5 });
      assert.equal(r.truncated, true);
      assert.equal(r.count, 5, '只返回前 maxMatches 条具体命中');
      assert.ok(Array.isArray(r.hitsByDir), '截断时必须给出目录分布');
      assert.match(r.hitsByDirNote ?? '', /hitsByDir/);

      const byDir = new Map(r.hitsByDir.map((d) => [d.dir, d.hits]));
      // 统计的是全部命中（45 条），不是只返回的 5 条。
      assert.equal(byDir.get('src/core'), 30);
      assert.equal(byDir.get('src/ui'), 10);
      assert.equal(byDir.get('docs'), 5);
      assert.equal(r.hitsByDir[0].dir, 'src/core', '命中最多的目录排第一');
      assert.ok(r.hitsByDir.length <= 8, '最多前 8 个目录');
      // 精确值不随 maxMatches 变化（rg 的 --max-count 是每文件上限，会压低 totalMatches）。
      const sum = r.hitsByDir.reduce((acc, d) => acc + d.hits, 0);
      assert.equal(sum, 45, '目录分布合计应等于全部命中数');
      assert.equal(r.hitsByDirTotal, 45);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('search_text 未截断时不返回 hitsByDir', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-hitsbydir-'));
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'needle\n');
    const toolbox = createToolbox({ root, trackedFiles: null });
    const r = await toolbox.call('search_text', { pattern: 'needle' });
    assert.equal(r.truncated, false);
    assert.equal(r.hitsByDir, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('完全相同的只读调用返回 duplicateCall 且不重复扫描，仍计入预算', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-dup-'));
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'needle\n');
    const toolbox = createToolbox({ root, trackedFiles: null });

    const first = await toolbox.call('search_text', { pattern: 'needle' });
    assert.equal(first.duplicateCall, undefined, '首次调用不应标记重复');
    const searchesAfterFirst = toolbox.usageSummary().searches;
    const callsAfterFirst = toolbox.usageSummary().toolCalls;

    // 参数键顺序不同、内容相同 → 仍判为同一次调用。
    const second = await toolbox.call('search_text', { maxMatches: 40, pattern: 'needle' });
    assert.equal(second.duplicateCall, true, '相同调用必须标记 duplicateCall');
    assert.match(second.duplicateCallNote ?? '', /换关键词|缩小目录|直接总结/);
    assert.deepEqual(second.matches, first.matches, '直接返回上次结果');

    const usage = toolbox.usageSummary();
    assert.equal(usage.searches, searchesAfterFirst, '重复调用不得重新扫描磁盘');
    assert.equal(usage.toolCalls, callsAfterFirst + 1, '仍计入轮次预算，防止死循环');

    // 参数不同 → 正常执行。
    const third = await toolbox.call('search_text', { pattern: 'needle', path: 'src' });
    assert.equal(third.duplicateCall, undefined);
    assert.equal(toolbox.usageSummary().searches, searchesAfterFirst + 1);

    // read_file 同样适用。
    const read1 = await toolbox.call('read_file', { path: 'src/a.js' });
    const read2 = await toolbox.call('read_file', { path: 'src/a.js' });
    assert.equal(read1.duplicateCall, undefined);
    assert.equal(read2.duplicateCall, true);
    assert.deepEqual(read2.lines, read1.lines);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('失败的调用不进缓存：修正参数后可以正常重试', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-dup-'));
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'needle\n');
    const toolbox = createToolbox({ root, trackedFiles: null });

    await assert.rejects(() => toolbox.call('read_file', { path: 'src/missing.js' }), (err) => err.code === 'NOT_FOUND');
    // 同一参数再调一次仍然报错（没有被缓存成成功结果）。
    await assert.rejects(() => toolbox.call('read_file', { path: 'src/missing.js' }), (err) => err.code === 'NOT_FOUND');

    const ok = await toolbox.call('read_file', { path: 'src/a.js' });
    assert.equal(ok.duplicateCall, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('read_file 遵守单行与总字符上限：超长行不把整文件塞进返回内容', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-chars-'));
  try {
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    // 1.2MB、每行 5 万字符（模拟压缩成一行的 bundle）。
    const longLine = 'y'.repeat(50_000);
    const lines = [];
    for (let i = 0; i < 24; i += 1) lines.push(`${i + 1}:${longLine}`);
    fs.writeFileSync(path.join(root, 'docs', 'wide.md'), `${lines.join('\n')}\n`, 'utf8');
    assert.ok(fs.statSync(path.join(root, 'docs', 'wide.md')).size > 1_000_000);

    const toolbox = createToolbox({ root, trackedFiles: null });
    const r = await toolbox.call('read_file', { path: 'docs/wide.md' });
    assert.equal(r.streamed, true);
    assert.equal(r.totalLines, 24, '总行数照常给出');
    // 单行截断生效：5 万字符的行只回 400 字符左右并注明原长。
    for (const line of r.lines) {
      assert.ok(line.text.length < 600, `单行应被截断，实际 ${line.text.length}`);
      assert.match(line.text, /已截断，原长 5000\d/);
    }
    // 24 行 × 415 字符远低于总字符上限：整文件 1.2MB 只回约 1 万字符。
    const returned = r.lines.reduce((sum, l) => sum + l.text.length, 0);
    assert.ok(returned < 20_000, `返回内容不应接近文件体积，实际 ${returned}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('read_file 总字符上限：行数未超但字符超限时如实标记截断', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-chars-'));
  try {
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    // 400 行 × 400 字符 = 16 万字符 > 6 万上限，但行数正好不超 readMaxLines。
    const line = 'z'.repeat(400);
    const lines = [];
    for (let i = 0; i < 400; i += 1) lines.push(line);
    fs.writeFileSync(path.join(root, 'docs', 'many.md'), `${lines.join('\n')}\n`, 'utf8');

    const toolbox = createToolbox({ root, trackedFiles: null });
    const r = await toolbox.call('read_file', { path: 'docs/many.md' });
    assert.equal(r.truncated, true, '触及总字符上限必须标记截断');
    const returned = r.lines.reduce((sum, l) => sum + l.text.length, 0);
    assert.ok(returned <= 60_000 + 500, `返回内容应受总字符上限约束，实际 ${returned}`);
    assert.ok(r.lines.length < 400, '不应返回全部 400 行');
    // 截断后仍如实给出文件总行数，模型知道后面还有内容。
    assert.equal(r.totalLines, 400);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
