// stdio MCP Server 的测试：协议握手、工具列表、工具调用、安全边界与进度通知。
// 工具调用用临时 git 仓库（不联网），协议握手另用真实子进程验证 stdout 只出 JSON-RPC 行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import {
  createMcpServer,
  TOOL_DEFINITIONS,
  JSONRPC_ERRORS,
  SUPPORTED_PROTOCOL_VERSIONS,
  LATEST_PROTOCOL_VERSION,
  SERVER_NAME,
  SERVER_VERSION,
} from '../src/mcp.mjs';
import { createToolbox } from '../src/tools.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .toString()
    .trim();
}

/** 建一个带固定提交的临时仓库，供 MCP 工具测试使用。 */
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-mcp-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n\n入口：设置 → 连接\n');
  fs.writeFileSync(path.join(dir, 'docs', 'config.md'), '配置说明\n\napiUrl 默认值为空。\n');
  fs.writeFileSync(path.join(dir, 'docs', 'notes.txt'), '纯文本说明 apiUrl\n');
  fs.writeFileSync(
    path.join(dir, 'src', 'settings.js'),
    ['export const defaults = {', '  apiUrl: "",', '  timeout: 30,', '};', '', 'export function readApiUrl() {', '  return defaults.apiUrl;', '}', ''].join('\n'),
  );
  git(dir, ['init', '--quiet', '--initial-branch=main']);
  git(dir, ['remote', 'add', 'origin', 'https://github.com/example/demo.git']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '--quiet', '-m', 'init']);
  const commit = git(dir, ['rev-parse', 'HEAD']);
  return { dir: fs.realpathSync(dir), commit };
}

async function withRepo(fn) {
  const repo = makeRepo();
  try {
    return await fn(repo);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
}

function makeServer(extra = {}) {
  const sent = [];
  const logs = [];
  const server = createMcpServer({ send: (message) => sent.push(message), log: (text) => logs.push(text), ...extra });
  return { server, sent, logs };
}

/** 调用 tools/call 并把 content[0].text 解析回 JSON。 */
async function callTool(server, name, args, { progressToken } = {}) {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name,
      arguments: args,
      ...(progressToken === undefined ? {} : { _meta: { progressToken } }),
    },
  });
  if (response.error) return { rpcError: response.error, response };
  return {
    isError: response.result.isError,
    json: JSON.parse(response.result.content[0].text),
    response,
  };
}

// ---- 协议层 ----

test('initialize 协商协议版本并返回 capabilities / serverInfo', async () => {
  const { server } = makeServer();
  for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
    const response = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'probe', version: '1' } },
    });
    assert.equal(response.jsonrpc, '2.0');
    assert.equal(response.id, 1);
    assert.equal(response.result.protocolVersion, version, `应确认客户端请求的版本：${version}`);
    assert.deepEqual(response.result.capabilities, { tools: {} });
    assert.deepEqual(response.result.serverInfo, { name: SERVER_NAME, version: SERVER_VERSION });
  }
  // 不支持的版本回落到最新支持版本，而不是报错。
  const unknown = await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'initialize',
    params: { protocolVersion: '1999-01-01' },
  });
  assert.equal(unknown.result.protocolVersion, LATEST_PROTOCOL_VERSION);
});

test('notifications/initialized 是通知：不回响应；ping 与 tools/list 正常返回', async () => {
  const { server } = makeServer();
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'initialized' }), null);

  const ping = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'ping' });
  assert.deepEqual(ping.result, {});

  const list = await server.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
  assert.deepEqual(
    list.result.tools.map((tool) => tool.name),
    ['resolve_repo', 'find_docs', 'list_files', 'search_text', 'read_file', 'verify_citation'],
  );
  for (const tool of list.result.tools) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0);
    assert.equal(tool.inputSchema.type, 'object');
    assert.ok(Array.isArray(tool.inputSchema.required));
    assert.ok(tool.inputSchema.required.includes('repo'));
    // 只读工具：schema 里不允许出现任何写操作参数。
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'content'), false);
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'command'), false);
  }
  assert.deepEqual(list.result.tools, TOOL_DEFINITIONS);
});

test('错误处理：解析失败 -32700、未知方法 -32601、非法参数 -32602、非法请求 -32600', async () => {
  const { server } = makeServer();

  const parseError = await server.handleLine('{ this is not json');
  assert.equal(parseError.error.code, JSONRPC_ERRORS.PARSE_ERROR);
  assert.equal(parseError.id, null);
  assert.equal(parseError.jsonrpc, '2.0');

  const unknownMethod = await server.handleMessage({ jsonrpc: '2.0', id: 5, method: 'resources/list' });
  assert.equal(unknownMethod.error.code, JSONRPC_ERRORS.METHOD_NOT_FOUND);
  assert.equal(unknownMethod.id, 5);

  const unknownTool = await server.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'run_command', arguments: { cmd: 'rm -rf /' } },
  });
  assert.equal(unknownTool.error.code, JSONRPC_ERRORS.INVALID_PARAMS);

  const missingArgs = await server.handleMessage({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'read_file', arguments: { repo: 'x' } },
  });
  assert.equal(missingArgs.error.code, JSONRPC_ERRORS.INVALID_PARAMS);
  assert.match(missingArgs.error.message, /path/);

  const unknownArg = await server.handleMessage({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'read_file', arguments: { repo: 'x', path: 'a.js', shell: 'rm -rf /' } },
  });
  assert.equal(unknownArg.error.code, JSONRPC_ERRORS.INVALID_PARAMS);
  assert.match(unknownArg.error.message, /不接受参数 shell/);

  const badType = await server.handleMessage({
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: 'read_file', arguments: { repo: 'x', path: 42 } },
  });
  assert.equal(badType.error.code, JSONRPC_ERRORS.INVALID_PARAMS);

  const badMode = await server.handleMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'find_docs', arguments: { repo: 'x', mode: 'everything' } },
  });
  assert.equal(badMode.error.code, JSONRPC_ERRORS.INVALID_PARAMS);

  const invalidRequest = await server.handleMessage({ id: 11, method: 'ping' });
  assert.equal(invalidRequest.error.code, JSONRPC_ERRORS.INVALID_REQUEST);

  // 空行与纯空白行被忽略，不产生响应。
  assert.equal(await server.handleLine(''), null);
  assert.equal(await server.handleLine('   '), null);
  // 未知通知不回响应。
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled' }), null);
});

// ---- 工具调用（临时 git 仓库，不联网） ----

test('resolve_repo 返回固定提交、ref、clean 状态与 blob 基准链接', async () => {
  await withRepo(async ({ dir, commit }) => {
    const { server } = makeServer();
    const result = await callTool(server, 'resolve_repo', { repo: dir });
    assert.equal(result.isError, false);
    assert.equal(result.json.commit, commit);
    assert.equal(result.json.ref, null);
    assert.equal(result.json.dirty, false);
    assert.equal(result.json.kind, 'local');
    assert.equal(result.json.webUrl, 'https://github.com/example/demo');
    assert.equal(result.json.blobBaseUrl, `https://github.com/example/demo/blob/${commit}/`);

    // 不存在的路径：按 MCP 约定返回 isError，保留真实原因。
    const missing = await callTool(server, 'resolve_repo', { repo: path.join(dir, 'nope') });
    assert.equal(missing.isError, true);
    assert.equal(missing.json.error.code, 'PATH_NOT_FOUND');

    // 不安全的 ref 被拒绝。
    const badRef = await callTool(server, 'resolve_repo', { repo: dir, ref: '--upload-pack=evil' });
    assert.equal(badRef.isError, true);
    assert.equal(badRef.json.error.code, 'INVALID_REF');
  });
});

test('find_docs 返回文档入口列表', async () => {
  await withRepo(async ({ dir }) => {
    const { server } = makeServer();
    const result = await callTool(server, 'find_docs', { repo: dir });
    assert.equal(result.isError, false);
    const paths = result.json.entries.map((entry) => entry.path);
    assert.ok(paths.includes('README.md'));
    assert.ok(paths.includes('docs'));
    assert.ok(paths.includes('docs/config.md'));
    assert.ok(!paths.includes('src/settings.js'));
    assert.equal(result.json.mode, 'docs-and-source');
    assert.equal(result.json.repo.kind, 'local');
  });
});

test('list_files 返回受限目录树；docs-only 下只列文档并说明跳过', async () => {
  await withRepo(async ({ dir }) => {
    const { server } = makeServer();
    const full = await callTool(server, 'list_files', { repo: dir, maxDepth: 2 });
    const fullPaths = full.json.entries.map((entry) => entry.path);
    assert.ok(fullPaths.includes('src/settings.js'));
    assert.ok(fullPaths.includes('docs/config.md'));

    const docs = await callTool(server, 'list_files', { repo: dir, mode: 'docs-only', maxDepth: 2 });
    assert.ok(docs.json.entries.every((entry) => entry.type !== 'file' || /\.(md|txt)$/.test(entry.path)));
    assert.ok(!docs.json.entries.some((entry) => entry.path === 'src/settings.js'));
    assert.equal(docs.json.skippedNonDocScope, true);
    assert.match(docs.json.scopeNote, /不代表仓库中不存在/);
  });
});

test('search_text 返回匹配行、固定提交 URL，并支持花括号 glob', async () => {
  await withRepo(async ({ dir, commit }) => {
    const { server } = makeServer();
    const result = await callTool(server, 'search_text', { repo: dir, pattern: 'apiUrl', path: 'src' });
    assert.equal(result.isError, false);
    assert.ok(result.json.count >= 1);
    const hit = result.json.matches.find((match) => match.path === 'src/settings.js' && match.line === 2);
    assert.ok(hit, '应命中 src/settings.js:2');
    assert.equal(hit.url, `https://github.com/example/demo/blob/${commit}/src/settings.js#L2`);

    // 花括号 glob：只命中 md/txt。
    const docs = await callTool(server, 'search_text', { repo: dir, pattern: 'apiUrl', glob: '*.{md,txt}' });
    assert.ok(docs.json.count >= 2);
    assert.ok(docs.json.matches.every((match) => /\.(md|txt)$/.test(match.path)));
    assert.equal(docs.json.emptyGlobScope, undefined);

    // 空 glob：明确标注，避免把 0 条当成「仓库里没有」。
    const empty = await callTool(server, 'search_text', { repo: dir, pattern: 'apiUrl', glob: '*.{vue,svelte}' });
    assert.equal(empty.json.count, 0);
    assert.equal(empty.json.emptyGlobScope, true);
    assert.match(empty.json.scopeNote, /0 条结果不代表仓库中无此内容/);

    // 正则：显式 regex:true。
    const regex = await callTool(server, 'search_text', { repo: dir, pattern: 'timeout:\\s*\\d+', regex: true });
    assert.equal(regex.json.count, 1);

    // 非法 glob：按 MCP 约定返回 isError，不让 rg 收到畸形写法。
    const badGlob = await callTool(server, 'search_text', { repo: dir, pattern: 'apiUrl', glob: '*.{js,{ts,md}}' });
    assert.equal(badGlob.isError, true);
    assert.equal(badGlob.json.error.code, 'INVALID_GLOB');
  });
});

test('read_file 返回带行号文本与固定提交 URL', async () => {
  await withRepo(async ({ dir, commit }) => {
    const { server } = makeServer();
    const result = await callTool(server, 'read_file', { repo: dir, path: 'src/settings.js', startLine: 1, endLine: 4 });
    assert.equal(result.isError, false);
    assert.equal(result.json.path, 'src/settings.js');
    assert.equal(result.json.totalLines, 8);
    assert.deepEqual(
      result.json.lines.map((line) => line.n),
      [1, 2, 3, 4],
    );
    assert.match(result.json.lines[1].text, /apiUrl: ""/);
    assert.equal(
      result.json.url,
      `https://github.com/example/demo/blob/${commit}/src/settings.js#L1-L4`,
    );
  });
});

test('verify_citation 核实文件与行号范围并给出固定提交链接', async () => {
  await withRepo(async ({ dir, commit }) => {
    const { server } = makeServer();
    const ok = await callTool(server, 'verify_citation', { repo: dir, path: 'src/settings.js', startLine: 2, endLine: 3 });
    assert.equal(ok.isError, false);
    assert.equal(ok.json.verified, true);
    assert.equal(ok.json.totalLines, 8);
    assert.equal(ok.json.url, `https://github.com/example/demo/blob/${commit}/src/settings.js#L2-L3`);

    const outOfRange = await callTool(server, 'verify_citation', { repo: dir, path: 'src/settings.js', startLine: 999 });
    assert.equal(outOfRange.isError, false, '核实失败是正常结果，不是协议错误');
    assert.equal(outOfRange.json.verified, false);
    assert.equal(outOfRange.json.reason, 'LINE_OUT_OF_RANGE');
    assert.equal(outOfRange.json.url, null);

    const missing = await callTool(server, 'verify_citation', { repo: dir, path: 'src/nope.js', startLine: 1 });
    assert.equal(missing.json.verified, false);
    assert.equal(missing.json.reason, 'NOT_FOUND');
  });
});

test('安全边界：路径穿越、绝对路径、版本管理元数据一律拒绝', async () => {
  await withRepo(async ({ dir }) => {
    const { server } = makeServer();
    for (const badPath of [
      '../../../../etc/passwd',
      '../outside.txt',
      '/etc/passwd',
      'src/../../secret.md',
      '.git/config',
      '.git/HEAD',
    ]) {
      const result = await callTool(server, 'read_file', { repo: dir, path: badPath });
      assert.equal(result.isError, true, `应当拒绝：${badPath}`);
      assert.ok(
        ['PATH_OUTSIDE_REPO', 'VCS_METADATA', 'NOT_FOUND'].includes(result.json.error.code),
        `拒绝原因应明确：${badPath} → ${result.json.error.code}`,
      );
    }

    // verify_citation 同样不能核实越界路径。
    const verify = await callTool(server, 'verify_citation', { repo: dir, path: '../../etc/passwd', startLine: 1 });
    assert.equal(verify.json.verified, false);
    assert.equal(verify.json.reason, 'PATH_OUTSIDE_REPO');

    // search_text 的范围也不能越界。
    const search = await callTool(server, 'search_text', { repo: dir, pattern: 'root', path: '../..' });
    assert.equal(search.isError, true);
    assert.equal(search.json.error.code, 'PATH_OUTSIDE_REPO');
  });
});

test('docs-only 硬校验：源码文件读取、搜索与核实都被拒绝', async () => {
  await withRepo(async ({ dir }) => {
    const { server } = makeServer();
    const read = await callTool(server, 'read_file', { repo: dir, mode: 'docs-only', path: 'src/settings.js' });
    assert.equal(read.isError, true);
    assert.equal(read.json.error.code, 'DOCS_ONLY_VIOLATION');

    const search = await callTool(server, 'search_text', { repo: dir, mode: 'docs-only', pattern: 'apiUrl' });
    assert.ok(search.json.count >= 2);
    assert.ok(search.json.matches.every((match) => /\.(md|txt)$/.test(match.path)));
    assert.ok(!search.json.matches.some((match) => match.path === 'src/settings.js'));

    const verify = await callTool(server, 'verify_citation', { repo: dir, mode: 'docs-only', path: 'src/settings.js', startLine: 2 });
    assert.equal(verify.json.verified, false);
    assert.equal(verify.json.reason, 'DOCS_ONLY_VIOLATION');

    // 文档文件在 docs-only 下正常可读。
    const doc = await callTool(server, 'read_file', { repo: dir, mode: 'docs-only', path: 'docs/config.md' });
    assert.equal(doc.isError, false);
  });
});

test('tools/call 带 _meta.progressToken 时发送 notifications/progress', async () => {
  await withRepo(async ({ dir }) => {
    const { server, sent } = makeServer();
    await callTool(server, 'find_docs', { repo: dir }, { progressToken: 'token-1' });
    assert.ok(sent.length >= 2, '应至少发出开始与完成两条进度通知');
    for (const notification of sent) {
      assert.equal(notification.jsonrpc, '2.0');
      assert.equal(notification.method, 'notifications/progress');
      assert.equal(notification.params.progressToken, 'token-1');
      assert.equal(typeof notification.params.progress, 'number');
      assert.equal(notification.params.total, 1);
      assert.equal(typeof notification.params.message, 'string');
      // 通知不带 id。
      assert.equal(Object.hasOwn(notification, 'id'), false);
    }
    assert.equal(sent[0].params.progress, 0);
    assert.equal(sent.at(-1).params.progress, 1);
    assert.match(sent.at(-1).params.message, /完成/);

    // 没有 progressToken 时不发通知。
    const quiet = makeServer();
    await callTool(quiet.server, 'find_docs', { repo: dir });
    assert.equal(quiet.sent.length, 0);
  });
});

test('同一 repo + ref + mode 在进程内复用已解析仓库与工具箱', async () => {
  await withRepo(async ({ dir }) => {
    let resolveCount = 0;
    let toolboxCount = 0;
    const { server } = makeServer({
      resolveRepoImpl: async (options) => {
        resolveCount += 1;
        const { resolveRepo } = await import('../src/repo.mjs');
        return resolveRepo(options);
      },
      createToolboxImpl: (options) => {
        toolboxCount += 1;
        return createToolbox(options);
      },
    });

    await callTool(server, 'resolve_repo', { repo: dir });
    await callTool(server, 'find_docs', { repo: dir });
    await callTool(server, 'read_file', { repo: dir, path: 'README.md' });
    await callTool(server, 'search_text', { repo: dir, pattern: 'apiUrl' });
    // 同 repo + ref + mode：仓库只解析一次、工具箱只建一次。
    assert.equal(resolveCount, 1);
    assert.equal(toolboxCount, 1);

    // 换 mode：复用仓库，但工具箱要重建（docs-only 的放行规则不同）。
    await callTool(server, 'read_file', { repo: dir, mode: 'docs-only', path: 'README.md' });
    assert.equal(resolveCount, 1);
    assert.equal(toolboxCount, 2);

    // 换 ref：必须重新解析。
    await callTool(server, 'resolve_repo', { repo: dir, ref: 'main' });
    assert.equal(resolveCount, 2);
  });
});

// ---- 真实子进程：验证 stdio 上只出现合法 JSON-RPC 行 ----

test('真实 stdio 子进程：握手、工具调用与错误处理，stdout 只有 JSON-RPC 行', async () => {
  await withRepo(async ({ dir }) => {
    const child = spawn(process.execPath, ['src/mcp.mjs'], {
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'resolve_repo', arguments: { repo: dir }, _meta: { progressToken: 'p1' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'search_text', arguments: { repo: dir, pattern: 'apiUrl' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'verify_citation', arguments: { repo: dir, path: 'src/settings.js', startLine: 2 } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'read_file', arguments: { repo: dir, path: '../../etc/passwd' } } },
      { jsonrpc: '2.0', id: 7, method: 'no/such/method' },
    ];
    for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
    // 一条坏行：必须回 -32700 且不能让进程退出。
    child.stdin.write('{not valid json\n');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'ping' })}\n`);
    child.stdin.end();

    await new Promise((resolve) => child.on('close', resolve));

    // stdout 的每一行都必须是合法 JSON-RPC 消息。
    const lines = stdout.split('\n').filter((line) => line.trim() !== '');
    assert.ok(lines.length >= 8, `响应行数不足：${lines.length}`);
    const messages = lines.map((line) => JSON.parse(line));
    for (const message of messages) {
      assert.equal(message.jsonrpc, '2.0');
      assert.ok(Object.hasOwn(message, 'method') || Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'));
    }

    const byId = new Map(messages.filter((message) => message.id !== undefined && message.id !== null).map((message) => [message.id, message]));
    assert.equal(byId.get(1).result.serverInfo.name, SERVER_NAME);
    assert.equal(byId.get(1).result.protocolVersion, '2024-11-05');
    assert.equal(byId.get(2).result.tools.length, 6);

    const resolve = JSON.parse(byId.get(3).result.content[0].text);
    assert.match(resolve.commit, /^[0-9a-f]{40}$/);
    assert.equal(resolve.dirty, false);

    const search = JSON.parse(byId.get(4).result.content[0].text);
    assert.ok(search.count >= 1);
    assert.ok(search.matches.every((match) => typeof match.url === 'string' || match.url === null));

    const verify = JSON.parse(byId.get(5).result.content[0].text);
    assert.equal(verify.verified, true);

    // 路径穿越：isError，保留真实原因。
    assert.equal(byId.get(6).result.isError, true);
    assert.equal(JSON.parse(byId.get(6).result.content[0].text).error.code, 'PATH_OUTSIDE_REPO');

    // 未知方法与坏行。
    assert.equal(byId.get(7).error.code, JSONRPC_ERRORS.METHOD_NOT_FOUND);
    const parseError = messages.find((message) => message.error?.code === JSONRPC_ERRORS.PARSE_ERROR);
    assert.ok(parseError, '坏行必须回 -32700');
    assert.equal(parseError.id, null);

    // 坏行之后进程仍然可用。
    assert.deepEqual(byId.get(8).result, {});

    // 进度通知出现在 stdout 上，且不带 id。
    const progress = messages.filter((message) => message.method === 'notifications/progress');
    assert.ok(progress.length >= 2);
    assert.ok(progress.every((message) => message.params.progressToken === 'p1'));
    assert.equal(Object.hasOwn(progress[0], 'id'), false);

    // notifications/initialized 不产生响应。
    assert.equal(byId.has(undefined), false);

    // 日志只走 stderr。
    assert.match(stderr, /已启动/);
    assert.equal(stdout.includes('已启动'), false, '启动日志不能出现在 stdout');
  });
});

// ---- Wave 1 升级后的字段直通（2026-12-07 stdio 探针实测覆盖的能力） ----

test('search_text 把 hitsByDir / hitsByDirTotal 原样带给宿主', async () => {
  await withRepo(async ({ dir }) => {
    const { server } = makeServer();
    // 命中数远超 maxMatches，触发截断统计。
    const result = await callTool(server, 'search_text', { repo: dir, pattern: 'a', maxMatches: 2 });
    assert.equal(result.isError, false);
    assert.ok(result.json.matches.length <= 2);
    // hitsByDir 按前两级目录统计全范围内的命中分布。
    assert.ok(Array.isArray(result.json.hitsByDir));
    assert.ok(result.json.hitsByDir.length > 0);
    assert.ok(result.json.hitsByDir.every((item) => typeof item.dir === 'string' && Number.isInteger(item.hits)));
    // 按命中数降序，便于下一轮据此收窄 path。
    assert.ok(result.json.hitsByDir.every((item, i, arr) => i === 0 || arr[i - 1].hits >= item.hits));
    assert.ok(Number.isInteger(result.json.hitsByDirTotal));
    assert.ok(result.json.hitsByDirTotal > result.json.matches.length, '截断时合计应大于实际返回条数');
    // 命中数合计与分布一致。
    const sum = result.json.hitsByDir.reduce((total, item) => total + item.hits, 0);
    assert.equal(sum, result.json.hitsByDirTotal);
  });
});

test('find_docs 在文档数超过上限时带 directorySummary', async () => {
  await withRepo(async ({ dir }) => {
    const { server } = makeServer();
    // 临时仓库只有 4 个文档，达不到上限：不带 directorySummary，避免无意义的空统计。
    const small = await callTool(server, 'find_docs', { repo: dir });
    assert.equal(small.isError, false);
    assert.equal(small.json.directorySummary, undefined);

    // 造 45 个文档（超过默认上限 40）后应带分布统计。
    for (let i = 0; i < 45; i += 1) {
      fs.writeFileSync(path.join(dir, 'docs', `extra-${i}.md`), `# 文档 ${i}\n`);
    }
    git(dir, ['add', '-A']);
    git(dir, ['commit', '--quiet', '-m', 'add docs']);
    // 换一个新 server：同一进程内按 repo + ref + mode 缓存工具箱，
    // 复用旧 server 会拿到提交前的文件清单，看不到新增文档。
    const { server: fresh } = makeServer();
    const big = await callTool(fresh, 'find_docs', { repo: dir, maxResults: 40 });
    assert.equal(big.isError, false);
    assert.ok(Array.isArray(big.json.directorySummary));
    assert.ok(big.json.directorySummary.length > 0);
    // 每项都给出该目录的文档总数与本次已返回数。
    assert.ok(big.json.directorySummary.every((item) => typeof item.dir === 'string' && Number.isInteger(item.total) && Number.isInteger(item.listed)));
    // 新手入口优先：根目录 README 仍排第一。
    assert.equal(big.json.entries[0].path, 'README.md');
    assert.equal(big.json.truncated, true);
    assert.ok(big.json.totalDocs > 40, `文档总数应超过上限：${big.json.totalDocs}`);
    // 口径差异如实说明：totalDocs 统计文件与文档目录，directorySummary 只统计文件。
    // 因此合计关系是「summary 的 total 之和 ≤ totalDocs」，且差值正好是文档目录数。
    const summaryTotal = big.json.directorySummary.reduce((sum, item) => sum + item.total, 0);
    const docDirs = big.json.entries.filter((entry) => entry.type === 'dir').length;
    assert.ok(summaryTotal <= big.json.totalDocs);
    assert.equal(big.json.totalDocs - summaryTotal, docDirs, '差值应等于文档目录数');
    // 每个目录的 listed 不超过 total。
    assert.ok(big.json.directorySummary.every((item) => item.listed <= item.total));
  });
});

test('read_file 对 1MB～8MB 的大文本文件走流式并标记 streamed', async () => {
  await withRepo(async ({ dir }) => {
    const { server } = makeServer();
    const bigPath = path.join(dir, 'docs', 'big.md');
    // 约 1.4MB：落在「1MB～8MB 走流式」的档位。
    const lines = [];
    for (let i = 0; i < 20_000; i += 1) lines.push(`第 ${i + 1} 行：${'x'.repeat(60)}`);
    fs.writeFileSync(bigPath, `${lines.join('\n')}\n`);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '--quiet', '-m', 'add big doc']);

    const result = await callTool(server, 'read_file', { repo: dir, path: 'docs/big.md', startLine: 4352, endLine: 4360 });
    assert.equal(result.isError, false);
    assert.equal(result.json.streamed, true, '大文本文件应走流式路径');
    // 只返回目标行区间，不把整份文件塞进上下文。
    assert.equal(result.json.lines.length, 9);
    assert.equal(result.json.lines[0].n, 4352);
    assert.equal(result.json.lines[8].n, 4360);
    assert.equal(result.json.totalLines, 20_000);
    // 固定提交链接按区间拼装。
    assert.match(result.json.url, /\/blob\/[0-9a-f]{40}\/docs\/big\.md#L4352-L4360$/);
  });
});

test('docs-only 下 verify_citation 按「核实结论」返回，不生成链接', async () => {
  await withRepo(async ({ dir }) => {
    const { server } = makeServer();
    // 与 read_file 的契约不同：verify_citation 用 verified=false + reason 表达「核实不通过」，
    // 而不是抛工具错误——核实不通过本身就是它的正常结果。
    const verify = await callTool(server, 'verify_citation', { repo: dir, mode: 'docs-only', path: 'src/settings.js', startLine: 2 });
    assert.equal(verify.isError, false);
    assert.equal(verify.json.verified, false);
    assert.equal(verify.json.reason, 'DOCS_ONLY_VIOLATION');
    assert.equal(verify.json.url, null, '被拒时不应生成链接');
    assert.equal(verify.json.totalLines, null, '被拒时不应泄露文件行数');

    // 对照：同一文件在 docs-and-source 下核实通过并带链接。
    const ok = await callTool(server, 'verify_citation', { repo: dir, path: 'src/settings.js', startLine: 2 });
    assert.equal(ok.json.verified, true);
    assert.match(ok.json.url, /#L2$/);
  });
});
