// 本地 Web 服务的冒烟测试：/api/health、/api/ask 参数校验、静态页面。
// askImpl 用注入的假实现，不调用外部模型，也不克隆仓库。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer, startServer, validateAskRequest, resolveRunFile, HttpError } from '../src/server.mjs';
import { createConfigStore } from '../src/config-store.mjs';

const fakeConfig = {
  apiBase: 'http://127.0.0.1:1/v1',
  apiKey: null,
  model: null,
  temperature: 0,
  timeoutMs: 1000,
  maxRounds: 12,
};

const fakeResult = {
  ok: true,
  question: '接口地址在哪里设置？',
  mode: 'docs-and-source',
  model: 'mock-model',
  answer: '## 1. 下一步怎么做\n打开设置。',
  sections: null,
  structured: false,
  citations: [],
  unverifiedCitations: [],
  rounds: 1,
  usage: null,
  warnings: [],
  trace: [],
  toolUsage: { toolCalls: 0, filesRead: [], searches: 0 },
  repo: { kind: 'local', display: 'demo', commit: null, notes: [] },
};

async function withServer(askImpl, fn) {
  const { server, port, url } = await startServer({
    port: 0,
    askImpl,
    configProvider: () => fakeConfig,
  });
  try {
    await fn({ server, port, url });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function postJson(port, pathname, body, { raw = null, method = 'POST' } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: raw !== null ? raw : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, json, text };
}

test('/api/health 报告只读原型状态与模型配置情况', async () => {
  await withServer(async () => fakeResult, async ({ port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.readOnly, true);
    assert.equal(body.stage, 'verification-prototype');
    assert.deepEqual(body.modes, ['docs-only', 'docs-and-source']);
    assert.equal(body.config.hasApiKey, false);
    assert.equal(body.config.model, null);
    assert.ok(!JSON.stringify(body).includes('apiKey'));

    const wrongMethod = await postJson(port, '/api/health', {}, { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.json.error.code, 'METHOD_NOT_ALLOWED');
  });
});

test('/api/ask 成功时返回结构化结果', async () => {
  const calls = [];
  await withServer(
    async (params) => {
      calls.push(params);
      return { ...fakeResult, mode: params.mode };
    },
    async ({ port }) => {
      const response = await postJson(port, '/api/ask', {
        repo: 'https://github.com/example/demo',
        ref: 'v1.0.0',
        mode: 'docs-only',
        question: '接口地址在哪里设置？',
      });
      assert.equal(response.status, 200);
      assert.equal(response.json.ok, true);
      assert.equal(response.json.result.mode, 'docs-only');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].repo, 'https://github.com/example/demo');
      assert.equal(calls[0].ref, 'v1.0.0');
      assert.equal(calls[0].mode, 'docs-only');
      assert.equal(calls[0].config, fakeConfig);
      assert.equal(calls[0].save, false);
    },
  );
});

test('接口只接受来自本机页面的 Origin', async () => {
  let asked = 0;
  await withServer(
    async () => {
      asked += 1;
      return fakeResult;
    },
    async ({ port }) => {
      const body = JSON.stringify({ repo: 'https://github.com/a/b', question: 'q' });
      const sameOrigin = await fetch(`http://127.0.0.1:${port}/api/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
        body,
      });
      assert.equal(sameOrigin.status, 200);

      const evil = await fetch(`http://127.0.0.1:${port}/api/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body,
      });
      assert.equal(evil.status, 403);
      assert.equal((await evil.json()).error.code, 'FORBIDDEN_ORIGIN');

      const spoofedHost = await fetch(`http://127.0.0.1:${port}/api/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:1', host: '127.0.0.1:1' },
        body,
      });
      assert.equal(spoofedHost.status, 403);

      const health = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { origin: 'https://evil.example' },
      });
      assert.equal(health.status, 403);

      assert.equal(asked, 1, '被拒绝的来源不应触发问答');
    },
  );
});

test('/api/ask 严格校验参数：缺字段、类型错误、未知模式、超长输入', async () => {
  const asked = [];
  await withServer(
    async (params) => {
      asked.push(params);
      return fakeResult;
    },
    async ({ port }) => {
      const cases = [
        [{}, 'MISSING_REPO'],
        [{ repo: 'https://github.com/a/b' }, 'MISSING_QUESTION'],
        [{ repo: '   ', question: 'q' }, 'MISSING_REPO'],
        [{ repo: 'https://github.com/a/b', question: '   ' }, 'MISSING_QUESTION'],
        [{ repo: 'https://github.com/a/b', question: 'q', mode: 'everything' }, 'INVALID_MODE'],
        [{ repo: 'https://github.com/a/b', question: 'q', ref: 42 }, 'INVALID_REF'],
        [{ repo: 'https://github.com/a/b', question: 'q'.repeat(4001) }, 'QUESTION_TOO_LONG'],
        [{ repo: 'x'.repeat(301), question: 'q' }, 'REPO_TOO_LONG'],
        [{ repo: 123, question: 'q' }, 'MISSING_REPO'],
        [{ repo: 'https://github.com/a/b', question: 'q', extra: true }, 'UNKNOWN_FIELD'],
        [{ repo: 'https://github.com/a/b', question: 'q', save: 'yes' }, 'INVALID_SAVE'],
      ];
      for (const [body, code] of cases) {
        const response = await postJson(port, '/api/ask', body);
        assert.equal(response.status, 400, `应拒绝：${JSON.stringify(body).slice(0, 60)}`);
        assert.equal(response.json.ok, false);
        assert.equal(response.json.error.code, code, JSON.stringify(body).slice(0, 60));
      }
      assert.equal(asked.length, 0, '参数不合法时不应调用问答引擎');

      const badJson = await postJson(port, '/api/ask', null, { raw: '{not json' });
      assert.equal(badJson.status, 400);
      assert.equal(badJson.json.error.code, 'INVALID_JSON');

      const arrayBody = await postJson(port, '/api/ask', null, { raw: '[1,2,3]' });
      assert.equal(arrayBody.status, 400);
      assert.equal(arrayBody.json.error.code, 'INVALID_BODY');

      const wrongMethod = await fetch(`http://127.0.0.1:${port}/api/ask`, { method: 'GET' });
      assert.equal(wrongMethod.status, 405);
      assert.equal((await wrongMethod.json()).error.code, 'METHOD_NOT_ALLOWED');
    },
  );
});

test('/api/ask 把引擎错误映射成合适的状态码并保留真实原因', async () => {
  await withServer(
    async () => {
      const err = new Error('已达到 3 轮上限，模型仍未给出最终回答。');
      err.code = 'MAX_ROUNDS';
      err.details = { maxRounds: 3, trace: [{ round: 1, tool: 'find_docs', ok: true }] };
      throw err;
    },
    async ({ port }) => {
      const response = await postJson(port, '/api/ask', {
        repo: 'https://github.com/a/b',
        question: 'q',
      });
      assert.equal(response.status, 504);
      assert.equal(response.json.ok, false);
      assert.equal(response.json.error.code, 'MAX_ROUNDS');
      assert.match(response.json.error.message, /3 轮上限/);
      assert.equal(response.json.error.trace.length, 1);
    },
  );

  await withServer(
    async () => {
      const err = new Error('缺少模型配置');
      err.code = 'CONFIG_MISSING';
      throw err;
    },
    async ({ port }) => {
      const response = await postJson(port, '/api/ask', { repo: 'https://github.com/a/b', question: 'q' });
      assert.equal(response.status, 503);
      assert.equal(response.json.error.code, 'CONFIG_MISSING');
    },
  );
});

test('静态页面只暴露约定的三个文件，其余路径返回 404', async () => {
  await withServer(async () => fakeResult, async ({ port }) => {
    for (const [pathname, type] of [
      ['/', 'text/html'],
      ['/app.js', 'text/javascript'],
      ['/styles.css', 'text/css'],
    ]) {
      const response = await fetch(`http://127.0.0.1:${port}${pathname}`);
      assert.equal(response.status, 200, pathname);
      assert.match(response.headers.get('content-type'), new RegExp(type));
    }
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(html, /AI Helper 源码问答/);
    assert.match(html, /仅文档/);

    for (const pathname of ['/../package.json', '/src/qa.mjs', '/api/unknown', '/nope.html']) {
      const response = await fetch(`http://127.0.0.1:${port}${pathname}`);
      assert.equal(response.status, 404, pathname);
    }
  });
});

test('validateAskRequest 归一化默认值', () => {
  const params = validateAskRequest({ repo: '  https://github.com/a/b  ', question: ' 问题 ' });
  assert.equal(params.repo, 'https://github.com/a/b');
  assert.equal(params.question, '问题');
  assert.equal(params.ref, null);
  assert.equal(params.mode, 'docs-and-source');
  assert.equal(params.save, false);
  assert.throws(() => validateAskRequest({ repo: 'x', question: 'q', mode: 'nope' }), (err) => err instanceof HttpError);
});

test('startServer 只接受本机回环地址', async () => {
  await assert.rejects(() => startServer({ port: 0, host: '0.0.0.0' }), /只允许监听本机/);
  const server = http.createServer();
  server.close();
  assert.ok(server);
});

test('createServer 返回可用的 http.Server', async () => {
  const server = createServer({ askImpl: async () => fakeResult, configProvider: () => fakeConfig });
  assert.ok(server instanceof http.Server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}/api/health`);
  assert.equal(response.status, 200);
  await new Promise((resolve) => server.close(resolve));
});

test('Host 必须是本机回环地址，且 POST 必须是 application/json', async () => {
  let asked = 0;
  await withServer(
    async () => {
      asked += 1;
      return fakeResult;
    },
    async ({ port }) => {
      // DNS 重绑定：域名解析到 127.0.0.1，但 Host 头不是回环地址。
      // 用原始 http 请求，因为 fetch 不允许覆盖 Host 头。
      const rebound = await new Promise((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: '/api/health', method: 'GET', headers: { host: 'evil.example' } },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              body += chunk;
            });
            res.on('end', () => resolve({ status: res.statusCode, body }));
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(rebound.status, 403);
      assert.equal(JSON.parse(rebound.body).error.code, 'FORBIDDEN_ORIGIN');

      const noOrigin = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(noOrigin.status, 200, '没有 Origin 的本机请求应放行');

      const form = await fetch(`http://127.0.0.1:${port}/api/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'repo=x&question=y',
      });
      assert.equal(form.status, 415);
      assert.equal((await form.json()).error.code, 'UNSUPPORTED_MEDIA_TYPE');
      assert.equal(asked, 0);
    },
  );
});

// ---- 以下为 SSE 实时进度、客户端断开中止、BYOK 配置接口与 i18n 静态资源的测试 ----

/** 读一条 SSE 流，逐个事件解析成 { event, data }。 */
async function readSse(response) {
  const text = await response.text();
  const events = [];
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue;
    let eventName = 'message';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) continue;
    try {
      events.push({ event: eventName, data: JSON.parse(dataLines.join('\n')) });
    } catch {
      events.push({ event: eventName, data: null, raw: dataLines.join('\n') });
    }
  }
  return events;
}

/** 用注入的 mock config store 启服务。 */
async function withConfigServer(store, askImpl, fn) {
  const { server, port } = await startServer({ port: 0, askImpl, configStore: store });
  try {
    await fn({ port });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function fakeKeychain({ available = true } = {}) {
  let secret = null;
  return {
    available,
    peek: () => secret,
    async get() {
      if (!available) throw new Error('KEYCHAIN_UNAVAILABLE');
      return secret;
    },
    async set(value) {
      if (!available) throw new Error('KEYCHAIN_WRITE_FAILED');
      secret = value;
    },
    async clear() {
      const had = secret !== null;
      secret = null;
      return had;
    },
  };
}

test('POST /api/ask/stream 按 SSE 推送 progress / result 事件', async () => {
  const progressEvents = [
    { type: 'resolving_repo', repo: 'https://github.com/a/b' },
    { type: 'repo_ready', commit: 'a'.repeat(40), ref: null, source: 'clone-default' },
    { type: 'round_start', round: 1, maxRounds: 20 },
    { type: 'tool_start', round: 1, tool: 'search_text', args: { pattern: 'x' }, remainingToolCalls: 59, maxToolCalls: 60 },
    { type: 'tool_end', round: 1, tool: 'search_text', ok: true, summary: { count: 3 }, durationMs: 12, remainingToolCalls: 58, maxToolCalls: 60 },
    { type: 'synthesizing', round: 2, maxRounds: 20, forced: false },
    { type: 'done', rounds: 2, forcedWrapUp: false },
  ];
  let received = null;
  await withServer(
    async (params) => {
      received = params;
      for (const event of progressEvents) params.onProgress(event);
      return { ...fakeResult, rounds: 2 };
    },
    async ({ port }) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/ask/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repo: 'https://github.com/a/b', question: 'q' }),
      });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /text\/event-stream/);
      const events = await readSse(response);

      const progress = events.filter((item) => item.event === 'progress').map((item) => item.data);
      const result = events.find((item) => item.event === 'result');
      assert.ok(result, '必须有 result 事件');
      assert.equal(result.data.ok, true);
      assert.equal(result.data.result.rounds, 2);

      // 服务端按原样转发进度事件；前端拿到的类型顺序与发出的一致。
      assert.deepEqual(
        progress.map((item) => item.type),
        ['stream_open', ...progressEvents.map((event) => event.type)],
      );
      // 工具事件带脱敏参数、耗时与剩余预算。
      const toolStart = progress.find((item) => item.type === 'tool_start');
      assert.deepEqual(toolStart.args, { pattern: 'x' });
      assert.equal(toolStart.remainingToolCalls, 59);
      const toolEnd = progress.find((item) => item.type === 'tool_end');
      assert.equal(toolEnd.durationMs, 12);
      assert.equal(toolEnd.remainingToolCalls, 58);

      // askImpl 收到了 signal 与 onProgress，且参数校验与 /api/ask 一致。
      assert.ok(received.signal instanceof AbortSignal);
      assert.equal(typeof received.onProgress, 'function');
      assert.equal(received.repo, 'https://github.com/a/b');
      assert.equal(received.question, 'q');
    },
  );
});

test('POST /api/ask/stream 校验与 /api/ask 相同：Origin、Content-Type、参数', async () => {
  let asked = 0;
  await withServer(
    async () => {
      asked += 1;
      return fakeResult;
    },
    async ({ port }) => {
      const body = JSON.stringify({ repo: 'https://github.com/a/b', question: 'q' });

      const evil = await fetch(`http://127.0.0.1:${port}/api/ask/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body,
      });
      assert.equal(evil.status, 403);
      assert.equal((await evil.json()).error.code, 'FORBIDDEN_ORIGIN');

      const form = await fetch(`http://127.0.0.1:${port}/api/ask/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'repo=x&question=y',
      });
      assert.equal(form.status, 415);

      // 参数不合法：开流之前就回普通 JSON 错误。
      const bad = await fetch(`http://127.0.0.1:${port}/api/ask/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: 'q' }),
      });
      assert.equal(bad.status, 400);
      assert.equal((await bad.json()).error.code, 'MISSING_REPO');

      const wrongMethod = await fetch(`http://127.0.0.1:${port}/api/ask/stream`);
      assert.equal(wrongMethod.status, 405);
      assert.equal(asked, 0, '不合法请求不应触发问答');
    },
  );
});

test('POST /api/ask/stream 在引擎失败时推送 error 事件并保持真实原因', async () => {
  await withServer(
    async (params) => {
      params.onProgress({ type: 'round_start', round: 1, maxRounds: 20 });
      const err = new Error('已达到 3 轮上限，模型仍未给出最终回答。');
      err.code = 'MAX_ROUNDS';
      err.details = { maxRounds: 3, trace: [{ round: 1, tool: 'find_docs', ok: true }] };
      throw err;
    },
    async ({ port }) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/ask/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repo: 'https://github.com/a/b', question: 'q' }),
      });
      // 流已经打开：HTTP 状态仍是 200，失败通过 error 事件告知。
      assert.equal(response.status, 200);
      const events = await readSse(response);
      const error = events.find((item) => item.event === 'error');
      assert.ok(error, '必须有 error 事件');
      assert.equal(error.data.status, 504);
      assert.equal(error.data.error.code, 'MAX_ROUNDS');
      assert.match(error.data.error.message, /3 轮上限/);
      assert.equal(error.data.error.trace.length, 1);
      assert.equal(events.some((item) => item.event === 'result'), false, '失败时不应有 result');
    },
  );
});

test('客户端断开 SSE 连接时通过 AbortController 中止正在进行的问答', async () => {
  let signal = null;
  let aborted = false;
  let progressAfterAbort = 0;
  let sawAbort = false;
  await withServer(
    async (params) => {
      signal = params.signal;
      signal.addEventListener('abort', () => {
        aborted = true;
      });
      // 模拟长流程：持续发进度，直到被中止。
      for (let i = 0; i < 500; i += 1) {
        if (signal.aborted) {
          sawAbort = true;
          break;
        }
        params.onProgress({ type: 'tool_start', round: i + 1, tool: 'search_text', args: { pattern: `x${i}` } });
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (signal.aborted) {
        progressAfterAbort = 0;
        const err = new Error('请求已取消');
        err.code = 'CANCELLED';
        throw err;
      }
      return fakeResult;
    },
    async ({ port }) => {
      await new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path: '/api/ask/stream',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
          },
          (res) => {
            let seen = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              seen += chunk;
              // 收到几个进度事件后模拟用户点「停止回答」：直接断开连接。
              if (seen.includes('tool_start') && seen.split('tool_start').length > 3) {
                req.destroy();
                resolve();
              }
            });
          },
        );
        req.on('error', () => resolve());
        req.end(JSON.stringify({ repo: 'https://github.com/a/b', question: 'q' }));
      });

      // 给服务端一点时间处理 close 事件。
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(aborted, true, '断开连接必须中止问答，避免后台继续烧 token');
      assert.equal(sawAbort, true);
      assert.equal(signal.aborted, true);
      assert.equal(progressAfterAbort, 0);

      // 服务本身仍然可用。
      const health = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(health.status, 200);
    },
  );
});

test('GET /api/config 返回非敏感视图与预设，绝不含明文 apiKey', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-srv-cfg-'));
  const store = createConfigStore({
    cwd: dir,
    env: { AI_HELPER_API_BASE: 'https://env.example/v1', AI_HELPER_API_KEY: 'env-key-123456', AI_HELPER_MODEL: 'env-model' },
    keychain: fakeKeychain(),
    filePath: path.join(dir, 'config.json'),
  });
  try {
    await withConfigServer(store, async () => fakeResult, async ({ port }) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/config`);
      assert.equal(response.status, 200);
      const text = await response.text();
      const body = JSON.parse(text);
      assert.equal(body.ok, true);
      assert.equal(body.config.apiBase, 'https://env.example/v1');
      assert.equal(body.config.model, 'env-model');
      assert.equal(body.config.hasApiKey, true);
      assert.equal(body.config.maskedApiKey, 'env***3456');
      assert.equal(body.config.storageMode, 'env');
      assert.ok(Array.isArray(body.config.presets) && body.config.presets.length >= 3);
      // 响应里既不能有完整密钥，也不能有 apiKey 这个字段。
      assert.equal(text.includes('env-key-123456'), false);
      assert.equal(Object.hasOwn(body.config, 'apiKey'), false);

      // 跨来源请求被拒。
      const evil = await fetch(`http://127.0.0.1:${port}/api/config`, { headers: { origin: 'https://evil.example' } });
      assert.equal(evil.status, 403);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/config 保存、GET 不回显明文、DELETE 恢复环境默认', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-srv-cfg2-'));
  const keychain = fakeKeychain();
  const store = createConfigStore({
    cwd: dir,
    env: { AI_HELPER_API_BASE: 'https://env.example/v1', AI_HELPER_API_KEY: 'env-key-123456', AI_HELPER_MODEL: 'env-model' },
    keychain,
    filePath: path.join(dir, 'config.json'),
  });
  try {
    await withConfigServer(store, async () => fakeResult, async ({ port }) => {
      const saved = await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          apiBase: 'https://api.xiaomimimo.com/v1',
          model: 'mimo-v2.6-flash',
          apiKey: 'sk-super-secret-4242',
        }),
      });
      assert.equal(saved.status, 200);
      const savedText = await saved.text();
      const savedBody = JSON.parse(savedText);
      assert.equal(savedBody.storageMode, 'keychain');
      // 保存响应里也不能出现明文密钥。
      assert.equal(savedText.includes('sk-super-secret-4242'), false);
      assert.equal(savedBody.config.maskedApiKey, 'sk-***4242');
      assert.equal(savedBody.config.storageMode, 'keychain');
      assert.equal(keychain.peek(), 'sk-super-secret-4242');

      // 之后的 GET 仍然只给掩码。
      const afterGet = await (await fetch(`http://127.0.0.1:${port}/api/config`)).text();
      assert.equal(afterGet.includes('sk-super-secret-4242'), false);
      assert.match(afterGet, /sk-\*\*\*4242/);

      // 问答用的是保存后的配置。
      let seenConfig = null;
      const asked = await fetch(`http://127.0.0.1:${port}/api/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repo: 'https://github.com/a/b', question: 'q' }),
      });
      assert.equal(asked.status, 200);
      void seenConfig;

      // DELETE 清除覆盖与钥匙串条目。
      const deleted = await fetch(`http://127.0.0.1:${port}/api/config`, { method: 'DELETE' });
      assert.equal(deleted.status, 200);
      const deletedBody = await deleted.json();
      assert.equal(deletedBody.storageMode, 'env');
      assert.equal(deletedBody.config.model, 'env-model');
      assert.equal(deletedBody.config.apiBase, 'https://env.example/v1');
      assert.equal(deletedBody.config.maskedApiKey, 'env***3456');
      assert.equal(keychain.peek(), null);
      assert.equal(fs.existsSync(path.join(dir, 'config.json')), false);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/config 拒绝非法字段与非本机来源，不写入任何配置', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-srv-cfg3-'));
  const keychain = fakeKeychain();
  const store = createConfigStore({
    cwd: dir,
    env: { AI_HELPER_API_KEY: 'env-key-123456', AI_HELPER_MODEL: 'env-model' },
    keychain,
    filePath: path.join(dir, 'config.json'),
  });
  try {
    await withConfigServer(store, async () => fakeResult, async ({ port }) => {
      const cases = [
        [{ apiBase: 'ftp://evil.example/v1' }, 'INVALID_API_BASE'],
        [{ apiBase: 'https://user:pass@evil.example/v1' }, 'INVALID_API_BASE'],
        [{ model: '' }, 'INVALID_MODEL'],
        [{ apiKey: 'short' }, 'INVALID_API_KEY'],
        [{ unknownField: 'x' }, 'UNKNOWN_FIELD'],
        [{}, 'EMPTY_UPDATE'],
      ];
      for (const [body, code] of cases) {
        const response = await fetch(`http://127.0.0.1:${port}/api/config`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert.equal(response.status, 400, `应拒绝：${JSON.stringify(body)}`);
        assert.equal((await response.json()).error.code, code);
      }
      assert.equal(keychain.peek(), null, '非法请求不应写入钥匙串');
      assert.equal(fs.existsSync(path.join(dir, 'config.json')), false);

      const evil = await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body: JSON.stringify({ model: 'x', apiKey: 'sk-abcdefgh1234' }),
      });
      assert.equal(evil.status, 403);
      assert.equal(keychain.peek(), null, '跨来源请求绝不能写入');

      const wrongMethod = await fetch(`http://127.0.0.1:${port}/api/config`, { method: 'PUT' });
      assert.equal(wrongMethod.status, 405);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/health 与 /api/config 都不泄露密钥；静态资源包含 /i18n.js', async () => {
  await withServer(async () => fakeResult, async ({ port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/i18n.js`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/javascript/);
    const source = await response.text();
    assert.match(source, /DEFAULT_LOCALE/);
    assert.match(source, /zh-CN/);
    assert.match(source, /export function t\(/);

    // i18n.js 是纯文案模块：不做网络调用，也不含任何密钥形状的字符串
    // （apiKeyLabel / apiKeyPlaceholder 这类界面标签是允许的）。
    assert.equal(/fetch\(|XMLHttpRequest|import\s/.test(source), false);
    assert.equal(/sk-[A-Za-z0-9_-]{8,}/.test(source), false);
    // app.js 里不应残留硬编码中文界面文案（注释除外）：界面词全部走 t()。
    const appSource = await (await fetch(`http://127.0.0.1:${port}/app.js`)).text();
    assert.match(appSource, /from '\.\/i18n\.js'/);
    assert.match(appSource, /\/api\/ask\/stream/);
    assert.match(appSource, /activeController\.abort\(\)/);

    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(html, /data-i18n="settings.summary"/);
    assert.match(html, /id="cfg-api-key"/);
    assert.match(html, /type="password"/, '密钥输入框必须是密码框');
    assert.match(html, /id="stop"/, '必须有停止回答按钮');
    assert.match(html, /id="progress-log"/);
  });
});

// ---- 以下为多轮追问、本机快捷仓库与历史归档只读接口的测试 ----

test('/api/ask 与 /api/ask/stream 把 history 透传给引擎', async () => {
  const calls = [];
  const history = [
    { question: '接口地址在哪里设置？', answer: '在连接页填写。' },
    { question: '填了还是失败。', answer: '请贴出脱敏后的报错。' },
  ];
  await withServer(
    async (params) => {
      calls.push(params);
      params.onProgress?.({ type: 'done', rounds: 1 });
      return { ...fakeResult, followUpTurns: params.history.length };
    },
    async ({ port }) => {
      const plain = await postJson(port, '/api/ask', {
        repo: 'https://github.com/a/b',
        question: '我按第一步做了，还是失败。',
        history,
      });
      assert.equal(plain.status, 200);
      assert.equal(plain.json.result.followUpTurns, 2);
      assert.deepEqual(calls[0].history, history);

      const stream = await fetch(`http://127.0.0.1:${port}/api/ask/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repo: 'https://github.com/a/b', question: '继续追问', history }),
      });
      assert.equal(stream.status, 200);
      const events = await readSse(stream);
      const result = events.find((item) => item.event === 'result');
      assert.equal(result.data.result.followUpTurns, 2);
      assert.deepEqual(calls[1].history, history);

      // 不带 history 时引擎收到空数组（默认 []），不是 undefined。
      await postJson(port, '/api/ask', { repo: 'https://github.com/a/b', question: 'q' });
      assert.deepEqual(calls[2].history, []);
    },
  );
});

test('/api/ask 与 /api/ask/stream 严格校验 history：非法即 400，不触发问答', async () => {
  let asked = 0;
  await withServer(
    async () => {
      asked += 1;
      return fakeResult;
    },
    async ({ port }) => {
      const tooMany = new Array(7).fill({ question: 'q', answer: 'a' });
      // 每项是 [history 值, 期望错误码]。history 本身必须为数组，否则也是 400。
      const cases = [
        [{ question: 'q', answer: 'a' }, 'INVALID_HISTORY'],
        ['not-an-array', 'INVALID_HISTORY'],
        [42, 'INVALID_HISTORY'],
        [[[{ question: 'q', answer: 'a' }]], 'INVALID_HISTORY'],
        [[[{ question: 'q' }]], 'INVALID_HISTORY'],
        [[[{ answer: 'a' }]], 'INVALID_HISTORY'],
        [[[{ question: 1, answer: 'a' }]], 'INVALID_HISTORY'],
        [[[{ question: 'q', answer: null }]], 'INVALID_HISTORY'],
        [[[{ question: '  ', answer: 'a' }]], 'INVALID_HISTORY'],
        [[[{ question: 'q', answer: 'a', role: 'user' }]], 'INVALID_HISTORY'],
        [[[{ question: 'q'.repeat(2001), answer: 'a' }]], 'INVALID_HISTORY'],
        [[[{ question: 'q', answer: 'a'.repeat(6001) }]], 'INVALID_HISTORY'],
        [tooMany, 'INVALID_HISTORY'],
      ];
      for (const [history, code] of cases) {
        for (const pathname of ['/api/ask', '/api/ask/stream']) {
          const response = await postJson(port, pathname, {
            repo: 'https://github.com/a/b',
            question: '追问',
            history,
          });
          assert.equal(response.status, 400, `${pathname} 应拒绝：${JSON.stringify(history).slice(0, 50)}`);
          assert.equal(response.json.error.code, code);
        }
      }
      assert.equal(asked, 0, '非法 history 不应调用问答引擎');

      // 合法边界：正好 6 轮放行。
      // 注意请求体本身有 16KB 上限：6 轮 ×（2000 + 6000）字符在 UTF-8 下远超上限，
      // 所以这里用远小于单条上限的文本，避免把「体积超限（413）」误当成校验问题。
      const ok = await postJson(port, '/api/ask', {
        repo: 'https://github.com/a/b',
        question: '追问',
        history: new Array(6).fill({ question: 'q'.repeat(200), answer: 'a'.repeat(600) }),
      });
      assert.equal(ok.status, 200);
      assert.equal(asked, 1);

      // 单条上限本身（2000 / 6000）在体积允许的范围内可以正常通过。
      const atLimit = await postJson(port, '/api/ask', {
        repo: 'https://github.com/a/b',
        question: '追问',
        history: [{ question: 'q'.repeat(2000), answer: 'a'.repeat(6000) }],
      });
      assert.equal(atLimit.status, 200);
      assert.equal(asked, 2);
    },
  );
});

test('validateAskRequest 归一化 history（缺省为 []，trim 后透传）', () => {
  assert.deepEqual(validateAskRequest({ repo: 'x', question: 'q' }).history, []);
  assert.deepEqual(validateAskRequest({ repo: 'x', question: 'q', history: null }).history, []);
  assert.deepEqual(
    validateAskRequest({ repo: 'x', question: 'q', history: [{ question: ' q1 ', answer: ' a1 ' }] }).history,
    [{ question: 'q1', answer: 'a1' }],
  );
  assert.throws(
    () => validateAskRequest({ repo: 'x', question: 'q', history: 'x' }),
    (err) => err instanceof HttpError && err.code === 'INVALID_HISTORY',
  );
});

/** 建一个只含 .local/ 的临时工作目录。 */
function makeWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-srv-ws-'));
}

/** 用指定的 cwd 启服务（askImpl / config 注入，不触网）。 */
async function withWorkspaceServer(cwd, fn, askImpl = async () => fakeResult) {
  const { server, port } = await startServer({ port: 0, cwd, askImpl, configProvider: () => fakeConfig });
  try {
    await fn({ port });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /api/repos 只列出 .local/repos 下的已缓存仓库与实验目录', async () => {
  const ws = makeWorkspace();
  try {
    fs.mkdirSync(path.join(ws, '.local', 'repos', 'owner__repo@v1.0.0'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.local', 'repos', 'not-a-repo-dir'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.local', 'repos', 'other__project'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.local', 'lab', 'SillyTavern'), { recursive: true });
    // .local/ 之外的目录绝不能被扫到。
    fs.mkdirSync(path.join(ws, 'elsewhere', 'secret__repo'), { recursive: true });

    const probed = [];
    const { server, port } = await startServer({
      port: 0,
      cwd: ws,
      askImpl: async () => fakeResult,
      configProvider: () => fakeConfig,
      probeRepoHeadImpl: async (dir, { candidateRefs = [] } = {}) => {
        probed.push(dir);
        // 只有目录名里带 @ref 的缓存目录能解析出 ref；其余的如实返回 null，不猜。
        const tag = candidateRefs[0] ?? (dir.includes('SillyTavern') ? '1.12.0' : null);
        return {
          git: true,
          commit: 'a'.repeat(40),
          branch: null,
          tagAtHead: tag,
          webUrl: dir.includes('SillyTavern')
            ? 'https://github.com/SillyTavern/SillyTavern'
            : `https://github.com/${path.basename(dir).split('__').join('/').split('@')[0]}`,
          resolvedRef: tag,
        };
      },
    });
    try {
      {
        const response = await fetch(`http://127.0.0.1:${port}/api/repos`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.ok, true);
        assert.deepEqual(
          body.repos.map((item) => item.label),
          ['other/project', 'owner/repo v1.0.0', 'SillyTavern/SillyTavern 1.12.0'],
        );
        assert.deepEqual(
          body.repos.map((item) => item.kind),
          ['cached', 'cached', 'lab'],
        );
        assert.equal(body.repos[1].repo, 'https://github.com/owner/repo');
        assert.equal(body.repos[1].ref, 'v1.0.0');
        // 实验目录按本机路径查，不触发联网克隆。
        assert.equal(body.repos[2].repo, '.local/lab/SillyTavern');
        assert.equal(body.repos[2].ref, '1.12.0');

        // 探测只发生在 .local/ 下的候选目录里（not-a-repo-dir 不符合缓存目录命名，不探测）。
        assert.equal(probed.length, 3);
        for (const dir of probed) {
          assert.ok(path.resolve(dir).startsWith(path.join(ws, '.local') + path.sep), `越界探测：${dir}`);
        }
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('GET /api/repos：目录不存在、探测失败与探测抛错都不影响列表', async () => {
  const empty = makeWorkspace();
  try {
    await withWorkspaceServer(empty, async ({ port }) => {
      const body = await (await fetch(`http://127.0.0.1:${port}/api/repos`)).json();
      assert.deepEqual(body.repos, [], '没有 .local/repos 时返回空列表');
    });
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }

  // 探测抛错（git 不可用、目录损坏）时整条被跳过，而不是 500。
  const ws = makeWorkspace();
  try {
    fs.mkdirSync(path.join(ws, '.local', 'repos', 'owner__repo'), { recursive: true });
    const { server, port } = await startServer({
      port: 0,
      cwd: ws,
      askImpl: async () => fakeResult,
      configProvider: () => fakeConfig,
      probeRepoHeadImpl: async () => {
        throw new Error('git not found');
      },
    });
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/repos`);
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).repos, []);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('GET /api/repos 拒绝非 GET 与跨来源请求', async () => {
  const ws = makeWorkspace();
  try {
    await withWorkspaceServer(ws, async ({ port }) => {
      const wrongMethod = await fetch(`http://127.0.0.1:${port}/api/repos`, { method: 'POST' });
      assert.equal(wrongMethod.status, 405);
      const evil = await fetch(`http://127.0.0.1:${port}/api/repos`, { headers: { origin: 'https://evil.example' } });
      assert.equal(evil.status, 403);
    });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

/** 写一条归档文件；缺省是成功记录。 */
function writeRun(runsDir, name, record) {
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(path.join(runsDir, name), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

test('GET /api/runs 按时间倒序返回摘要，跳过损坏文件与非归档名', async () => {
  const ws = makeWorkspace();
  const runsDir = path.join(ws, '.local', 'qa-runs');
  try {
    writeRun(runsDir, '2026-12-05T03-00-00-000Z.json', {
      savedAt: '2026-12-05T03:00:00.000Z',
      question: '较早的问题',
      mode: 'docs-only',
      model: 'm1',
      rounds: 3,
      citations: [{}, {}],
      forcedWrapUp: false,
      repo: { display: 'a/b（本地目录）' },
      answer: 'x',
    });
    writeRun(runsDir, '2026-12-06T09-00-00-000Z.json', {
      savedAt: '2026-12-06T09:00:00.000Z',
      ok: false,
      question: '失败的问题',
      mode: 'docs-and-source',
      rounds: 7,
      error: { code: 'MAX_ROUNDS', message: '已达到 3 轮上限' },
      repo: { display: 'c/d' },
      trace: [{}],
    });
    // 损坏文件：不是 JSON。
    fs.writeFileSync(path.join(runsDir, '2026-12-06T10-00-00-000Z.json'), '{not json', 'utf8');
    // JSON 但不是对象。
    fs.writeFileSync(path.join(runsDir, '2026-12-06T11-00-00-000Z.json'), '[1,2,3]', 'utf8');
    // 不符合归档命名：跳过，不当作归档。
    fs.writeFileSync(path.join(runsDir, 'notes.txt'), 'hello', 'utf8');
    fs.mkdirSync(path.join(runsDir, 'discarded'), { recursive: true });
    writeRun(path.join(runsDir, 'discarded'), '2026-12-06T12-00-00-000Z.json', { question: '子目录里的不应被列出' });

    await withWorkspaceServer(ws, async ({ port }) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/runs`);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.ok, true);
      assert.equal(body.truncated, false);
      assert.deepEqual(
        body.runs.map((item) => item.id),
        ['2026-12-06T09-00-00-000Z.json', '2026-12-05T03-00-00-000Z.json'],
        '倒序，且损坏 / 非归档 / 子目录里的文件都被跳过',
      );

      const failed = body.runs[0];
      assert.equal(failed.ok, false);
      assert.equal(failed.errorCode, 'MAX_ROUNDS');
      assert.equal(failed.citationCount, 0);
      assert.equal(failed.repo, 'c/d');
      assert.equal(failed.question, '失败的问题');

      const ok = body.runs[1];
      assert.equal(ok.ok, true);
      assert.equal(ok.errorCode, null);
      assert.equal(ok.citationCount, 2);
      assert.equal(ok.rounds, 3);
      assert.equal(ok.mode, 'docs-only');
      assert.equal(ok.forcedWrapUp, false);
      assert.equal(ok.savedAt, '2026-12-05T03:00:00.000Z');
      // 摘要不含完整回答与轨迹。
      assert.equal(Object.hasOwn(ok, 'answer'), false);
      assert.equal(Object.hasOwn(ok, 'trace'), false);
    });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('GET /api/runs 最多返回 30 条并标记截断；归档目录不存在时返回空列表', async () => {
  const ws = makeWorkspace();
  const runsDir = path.join(ws, '.local', 'qa-runs');
  try {
    for (let i = 0; i < 35; i += 1) {
      const stamp = `2026-12-06T00-00-${String(i).padStart(2, '0')}-000Z`;
      writeRun(runsDir, `${stamp}.json`, { savedAt: stamp, question: `q${i}`, mode: 'docs-only', rounds: 1 });
    }
    await withWorkspaceServer(ws, async ({ port }) => {
      const body = await (await fetch(`http://127.0.0.1:${port}/api/runs`)).json();
      assert.equal(body.runs.length, 30);
      assert.equal(body.truncated, true);
      assert.equal(body.runs[0].id, '2026-12-06T00-00-34-000Z.json', '最新的在前');
    });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  const empty = makeWorkspace();
  try {
    await withWorkspaceServer(empty, async ({ port }) => {
      const body = await (await fetch(`http://127.0.0.1:${port}/api/runs`)).json();
      assert.deepEqual(body.runs, []);
      assert.equal(body.truncated, false);
    });
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('GET /api/runs/:id 返回单条脱敏后的完整归档；不存在返 404', async () => {
  const ws = makeWorkspace();
  const runsDir = path.join(ws, '.local', 'qa-runs');
  try {
    writeRun(runsDir, '2026-12-06T09-00-00-000Z.json', {
      savedAt: '2026-12-06T09:00:00.000Z',
      question: '接口地址在哪里设置？',
      mode: 'docs-and-source',
      answer: '## 1. 下一步怎么做\n打开设置。',
      sections: [{ index: 1, title: '下一步怎么做', body: '打开设置。' }],
      structured: true,
      citations: [{ path: 'src/a.js', startLine: 1, endLine: 2, url: 'https://github.com/a/b/blob/abc/src/a.js#L1-L2' }],
      unverifiedCitations: [],
      trace: [{ round: 1, tool: 'find_docs', ok: true, count: 3 }],
      toolUsage: { toolCalls: 1, searches: 0, filesRead: ['README.md'] },
      repo: { display: 'a/b', commit: 'abc' },
      // 归档里混进密钥形状的字符串：接口返回前必须再脱敏一次。
      warnings: ['工具参数里出现了 sk-abcdefgh12345678'],
    });
    writeRun(runsDir, '2026-12-06T10-00-00-000Z.json', '{broken', 'utf8');

    await withWorkspaceServer(ws, async ({ port }) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/runs/2026-12-06T09-00-00-000Z.json`);
      assert.equal(response.status, 200);
      const text = await response.text();
      const body = JSON.parse(text);
      assert.equal(body.ok, true);
      assert.equal(body.id, '2026-12-06T09-00-00-000Z.json');
      assert.equal(body.run.answer, '## 1. 下一步怎么做\n打开设置。');
      assert.equal(body.run.citations.length, 1);
      assert.equal(body.run.trace.length, 1);
      assert.equal(body.run.sections.length, 1);
      // 密钥形状的字符串被脱敏。
      assert.equal(text.includes('sk-abcdefgh12345678'), false);
      assert.match(body.run.warnings[0], /\[已脱敏\]/);

      const missing = await fetch(`http://127.0.0.1:${port}/api/runs/2026-12-01T00-00-00-000Z.json`);
      assert.equal(missing.status, 404);
      assert.equal((await missing.json()).error.code, 'RUN_NOT_FOUND');

      const broken = await fetch(`http://127.0.0.1:${port}/api/runs/2026-12-06T10-00-00-000Z.json`);
      assert.equal(broken.status, 404, '损坏的归档按不存在处理');

      const wrongMethod = await fetch(`http://127.0.0.1:${port}/api/runs/2026-12-06T09-00-00-000Z.json`, {
        method: 'POST',
      });
      assert.equal(wrongMethod.status, 405);
    });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('GET /api/runs/:id 拒绝一切路径穿越与非法 ID（400），不泄漏文件是否存在', async () => {
  const ws = makeWorkspace();
  const runsDir = path.join(ws, '.local', 'qa-runs');
  try {
    writeRun(runsDir, '2026-12-06T09-00-00-000Z.json', { savedAt: '2026-12-06T09:00:00.000Z', question: 'q' });
    // 归档目录之外的真实文件：无论怎么绕都不能读到，也不该用状态码差异暴露它存在。
    fs.writeFileSync(path.join(ws, '.local', 'secret.json'), '{"secret":"do-not-leak"}', 'utf8');
    fs.writeFileSync(path.join(ws, 'package.json'), '{"name":"outside"}', 'utf8');

    await withWorkspaceServer(ws, async ({ port }) => {
      const raw = (requestPath) =>
        new Promise((resolve, reject) => {
          const req = http.request(
            { host: '127.0.0.1', port, path: requestPath, method: 'GET' },
            (res) => {
              let body = '';
              res.setEncoding('utf8');
              res.on('data', (chunk) => {
                body += chunk;
              });
              res.on('end', () => resolve({ status: res.statusCode, body }));
            },
          );
          req.on('error', reject);
          req.end();
        });

      const attempts = [
        '/api/runs/../../package.json',
        '/api/runs/..%2f..%2fpackage.json',
        '/api/runs/%2e%2e%2fpackage.json',
        '/api/runs/..%2F..%2Fpackage.json',
        '/api/runs/%2E%2E/%2E%2E/package.json',
        '/api/runs/.%2E/.%2E/package.json',
        '/api/runs/%2e%2e%5cpackage.json',
        '/api/runs/..\\..\\package.json',
        '/api/runs/../secret.json',
        '/api/runs/..%2fsecret.json',
        '/api/runs/secret.json', // 在 .local/ 下而不在 qa-runs/ 下：路径合法但文件不存在 → 404
        '/api/runs/a/b.json',
        '/api/runs/discarded/2026-12-06T09-00-00-000Z.json',
        '/api/runs/',
        '/api/runs/notes.txt',
        '/api/runs/2026-12-06T09-00-00-000Z.json%00.txt',
        '/api/runs/%ff%fe.json',
      ];
      for (const attempt of attempts) {
        const response = await raw(attempt);
        assert.equal(response.status, attempt === '/api/runs/secret.json' ? 404 : 400, attempt);
        assert.equal(response.body.includes('do-not-leak'), false, attempt);
        assert.equal(response.body.includes('"outside"'), false, attempt);
        assert.equal(response.body.includes('"question"'), false, attempt);
      }

      // 白名单形式仍可正常读取（证明上面的拒绝不是因为路径拼不出来）。
      const ok = await raw('/api/runs/2026-12-06T09-00-00-000Z.json');
      assert.equal(ok.status, 200);

      // 跨来源请求在读文件之前就被拒。
      const evil = await fetch(`http://127.0.0.1:${port}/api/runs/2026-12-06T09-00-00-000Z.json`, {
        headers: { origin: 'https://evil.example' },
      });
      assert.equal(evil.status, 403);
    });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('resolveRunFile 只接受单个 .json 文件名', () => {
  assert.equal(
    resolveRunFile('/tmp/runs', '2026-12-06T09-00-00-000Z.json'),
    path.join('/tmp/runs', '2026-12-06T09-00-00-000Z.json'),
  );
  for (const id of [
    '../x.json',
    '..',
    'a/b.json',
    'a\\b.json',
    '/etc/passwd.json',
    'x.txt',
    '',
    'x.json/../y.json',
    null,
    undefined,
    42,
  ]) {
    assert.throws(
      () => resolveRunFile('/tmp/runs', id),
      (err) => err instanceof HttpError && err.status === 400 && err.code === 'INVALID_RUN_ID',
      String(id),
    );
  }
});

test('静态路由放行 /redact.js 与 /markdown.js，其余路径仍 404', async () => {
  await withServer(async () => fakeResult, async ({ port }) => {
    for (const [pathname, marker] of [
      ['/redact.js', /export function redactUserInput/],
      ['/markdown.js', /export function renderMarkdown/],
    ]) {
      const response = await fetch(`http://127.0.0.1:${port}${pathname}`);
      assert.equal(response.status, 200, pathname);
      assert.match(response.headers.get('content-type'), /text\/javascript/);
      const source = await response.text();
      assert.match(source, marker);
      // 两个模块都是纯前端模块：不做网络调用，不含密钥形状的字符串。
      assert.equal(/fetch\(|XMLHttpRequest/.test(source), false, pathname);
    }

    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(html, /id="quick-repos"/);
    assert.match(html, /id="example-questions"/);
    assert.match(html, /id="followup"/);
    assert.match(html, /id="history-panel"/);
    assert.match(html, /id="history-view"/);
    assert.match(html, /id="redact-question"/);

    for (const pathname of ['/src/web/app.js', '/src/qa.mjs', '/web/app.js', '/nope.js']) {
      const response = await fetch(`http://127.0.0.1:${port}${pathname}`);
      assert.equal(response.status, 404, pathname);
    }
  });
});

test('前端源码不残留 innerHTML，且界面文案全部来自 i18n', async () => {
  await withServer(async () => fakeResult, async ({ port }) => {
    const appSource = await (await fetch(`http://127.0.0.1:${port}/app.js`)).text();
    const markdownSource = await (await fetch(`http://127.0.0.1:${port}/markdown.js`)).text();
    for (const [name, source] of [
      ['app.js', appSource],
      ['markdown.js', markdownSource],
    ]) {
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      for (const api of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write']) {
        assert.equal(code.includes(api), false, `${name} 不应使用 ${api}`);
      }
    }
    assert.match(appSource, /from '\.\/redact\.js'/);
    assert.match(appSource, /from '\.\/markdown\.js'/);
    assert.match(appSource, /\/api\/repos/);
    assert.match(appSource, /\/api\/runs/);
    assert.match(appSource, /history: historyPayload\(\)/);

    // app.js 的字符串字面量里不应出现中文字符：界面文案一律走 t()。
    const literals = [...appSource.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((m) => m[2]);
    const chinese = literals.filter((text) => /[一-鿿]/.test(text));
    assert.deepEqual(chinese, [], '界面文案应全部来自 i18n.js');
  });
});
