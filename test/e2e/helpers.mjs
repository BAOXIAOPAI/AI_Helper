// E2E 共用夹具：只造临时数据，模型协议走真实回环 HTTP；不替换 QA / 工具实现。
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
export const WEB_KEY = 'sk-e2e-web-fake-12345678';
export const DESKTOP_KEY = 'sk-e2e-desk-fake-8888';
export const LEAKED_KEY = 'sk-e2e-leaked-secret-9999';
export const MODEL = 'e2e-local-model';
export const QUESTION = '示例端口在哪里设置？';
export const ANSWER = [
  '## 1. 下一步怎么做',
  '打开 **端口设置**，检查 `port`。',
  '<script>window.__xss=1</script>',
  '<img src=x onerror="window.__xss=2">',
  '[bad](javascript:alert(1))',
  '```js',
  'const port = 4321;',
  '```',
  '## 2. 依据',
  '默认端口见 `src/settings.js:1-3`。',
  '## 3. 源码能确定的与仍缺的现场证据',
  '源码确定默认值；仍需用户提供脱敏后的报错。',
].join('\n');
export const FOLLOWUP_ANSWER = ANSWER.replace('打开 **端口设置**', '第二轮：再次打开 **端口设置**');
const exec = promisify(execFile);

export async function eventually(check, label, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail(`等待超时：${label}`);
}

export async function closeServer(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

export async function fixture(t) {
  const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-helper-e2e-')));
  const cwd = path.join(root, 'workspace');
  const repo = path.join(cwd, '.local', 'repos', 'e2e-fixtures__local-demo');
  const userData = path.join(root, 'user-data');
  const cleanups = [];
  const oldCwd = process.cwd();
  const oldEnv = { ...process.env };
  t.after(async () => {
    const errors = [];
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    process.chdir(oldCwd);
    for (const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env, oldEnv);
    try { await fsp.rm(root, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'E2E 清理失败');
  });
  const home = path.join(root, 'home');
  await Promise.all([repo, userData, home, path.join(repo, 'src')].map((dir) => fsp.mkdir(dir, { recursive: true })));
  // 不继承模型凭据、代理、NODE_OPTIONS、Electron 开关或用户 git 配置。
  const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'DISPLAY', 'WAYLAND_DISPLAY', 'TMPDIR', 'TMP', 'TEMP']
    .filter((key) => oldEnv[key] !== undefined).map((key) => [key, oldEnv[key]]));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'empty-gitconfig'),
    GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'E2E Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'E2E Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  });
  await fsp.writeFile(env.GIT_CONFIG_GLOBAL, '');
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, env);
  process.chdir(cwd); // saveRun 默认使用进程 cwd；不能只注入 startServer.cwd。
  const git = async (...args) => (await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, env })).stdout.trim();
  await fsp.writeFile(path.join(repo, 'README.md'), '# 人工 E2E 夹具\n端口设置见 src/settings.js。\n');
  await fsp.writeFile(path.join(repo, 'src', 'settings.js'), 'export const port = 4321;\nexport const host = "127.0.0.1";\nexport const enabled = true;\n');
  await git('init', '--quiet', '--template=', '--initial-branch=main');
  await git('add', 'README.md', 'src/settings.js');
  // 只为临时夹具建立固定提交；不对工作项目执行 git commit。
  const commit = await git('commit-tree', await git('write-tree'), '-m', 'Synthetic E2E fixture');
  await git('update-ref', 'refs/heads/main', commit);
  const webUrl = 'https://github.com/e2e-fixtures/local-demo';
  await git('remote', 'add', 'origin', `${webUrl}.git`); // 仅元数据，GIT_ALLOW_PROTOCOL 禁止远程连接。
  return {
    root, cwd, repo, userData, env, git,
    citation: `${webUrl}/blob/${commit}/src/settings.js#L1-L3`, webUrl,
    cleanup: (fn) => cleanups.push(fn),
  };
}

export async function mockModel(f) {
  const requests = [];
  const steps = [];
  const errors = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      const step = steps.shift();
      assert.ok(step, '模型收到计划外请求');
      const record = { body: JSON.parse(raw), raw, authorization: req.headers.authorization };
      requests.push(record);
      res.on('close', () => { if (!res.writableEnded) step.aborted.resolve(true); });
      step.received.resolve(record);
      await step.release.promise;
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: step.message, finish_reason: step.message.tool_calls ? 'tool_calls' : 'stop' }] }));
    })().catch((error) => {
      errors.push(error);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'E2E mock protocol failure' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const allSteps = [];
  f.cleanup(async () => {
    for (const step of allSteps) step.release.resolve();
    await closeServer(server);
  });
  function enqueue(message, held) {
    const step = { message, received: Promise.withResolvers(), release: Promise.withResolvers(), aborted: Promise.withResolvers() };
    steps.push(step);
    allSteps.push(step);
    if (!held) step.release.resolve();
    return step;
  }
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    get apiBase() { return `${this.origin}/v1`; }, requests,
    turn({ answer = ANSWER, held = false } = {}) {
      const tool = enqueue({ role: 'assistant', content: null, tool_calls: [{
        id: `read-${allSteps.length}`, type: 'function',
        function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/settings.js', startLine: 1, endLine: 3 }) },
      }] }, held);
      const final = enqueue({ role: 'assistant', content: answer }, held);
      return { tool, final };
    },
    slow() { return enqueue({ role: 'assistant', content: ANSWER }, true); },
    assertClean(key) {
      assert.deepEqual(errors, []);
      assert.equal(steps.length, 0, '所有计划的模型请求均已发生');
      assert.ok(requests.length > 0);
      for (const record of requests) {
        assert.equal(record.authorization, `Bearer ${key}`); // 虚构 BYOK 只应出现在回环鉴权头。
        for (const secret of [WEB_KEY, DESKTOP_KEY, LEAKED_KEY]) assert.ok(!record.raw.includes(secret), '模型正文不得含虚构明文密钥');
        assert.equal(record.body.model, MODEL);
      }
    },
  };
}

export function guardFetch(f, origins) {
  const nativeFetch = globalThis.fetch;
  const blocked = [];
  globalThis.fetch = (input, options) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!origins.has(url.origin)) {
      blocked.push(url.origin);
      throw new Error('E2E 禁止非白名单网络请求');
    }
    return nativeFetch(input, { ...options, redirect: 'error' });
  };
  f.cleanup(() => { globalThis.fetch = nativeFetch; assert.deepEqual(blocked, []); });
}

export async function guardBrowser(context, origin) {
  const blocked = [];
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    blocked.push(url.href);
    return route.abort('blockedbyclient');
  });
  return blocked;
}

export function observePage(page) {
  page.setDefaultTimeout(10_000);
  const errors = [];
  const asks = [];
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('dialog', (dialog) => { errors.push(`意外脚本对话框：${dialog.type()}`); void dialog.dismiss(); });
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/ask/stream') asks.push(request.postDataJSON());
  });
  return { errors, asks };
}

export async function ready(page) {
  await page.waitForFunction(() => document.documentElement.dataset.appReady === 'true');
  assert.equal(await page.locator('#sidebar').isVisible(), true);
}

export async function configView(page) {
  return page.evaluate(async () => (await (await fetch('/api/config')).json()).config);
}

export async function saveSettings(page, mock, key) {
  await page.locator('#open-settings').click();
  await page.locator('#cfg-api-base').fill(mock.apiBase);
  await page.locator('#cfg-api-key').fill(key);
  await page.locator('#cfg-model').fill(MODEL);
  const response = page.waitForResponse((r) => r.url().endsWith('/api/config') && r.request().method() === 'POST');
  await page.locator('#cfg-save').click();
  const body = await (await response).json();
  assert.equal(body.ok, true);
  await assertConfigured(page, key);
  return body;
}

export async function assertConfigured(page, key) {
  await page.waitForFunction((model) => document.querySelector('#model-status').textContent === model, MODEL);
  const view = await configView(page);
  assert.equal(view.model, MODEL);
  assert.equal(view.hasApiKey, true);
  assert.equal(view.maskedApiKey, `sk-***${key.slice(-4)}`);
  assert.match(await page.locator('#settings-status').textContent(), /已配置模型/);
  assert.ok((await page.locator('#settings-status').textContent()).includes(view.maskedApiKey));
  assert.equal(await page.locator('#cfg-api-key').inputValue(), '');
  assert.ok(!(await page.content()).includes(key));
  assert.ok(!JSON.stringify(view).includes(key));
  assert.equal(await page.evaluate(() => localStorage.length), 0);
}

export async function resetSettings(page) {
  if (!(await page.locator('#settings-panel').isVisible())) await page.locator('#open-settings').click();
  const response = page.waitForResponse((r) => r.url().endsWith('/api/config') && r.request().method() === 'DELETE');
  await page.locator('#cfg-reset').click();
  const body = await (await response).json();
  assert.equal(body.ok, true);
  await page.waitForFunction(() => document.querySelector('#cfg-model').value === '' && document.querySelector('#cfg-api-key').value === '');
  assert.equal(body.config.storageMode, 'env');
  assert.equal(body.config.hasOverride, false);
  assert.equal(body.config.hasApiKey, false);
  assert.equal(body.config.model, null);
  assert.equal(await page.locator('#settings-dot').evaluate((node) => node.classList.contains('configured')), false);
}

export async function assertAnswer(page, container, citation, expected = ANSWER) {
  const scope = page.locator(container);
  assert.equal(await scope.locator('.section').count(), 3);
  assert.deepEqual(await scope.locator('.section > h2').allTextContents(), [
    '1. 下一步怎么做', '2. 依据', '3. 源码能确定的与仍缺的现场证据',
  ]);
  const text = await scope.textContent();
  for (const payload of ['<script>window.__xss=1</script>', '<img src=x onerror="window.__xss=2">', '[bad](javascript:alert(1))']) assert.ok(text.includes(payload));
  if (expected === FOLLOWUP_ANSWER) assert.ok(text.includes('第二轮：'));
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  assert.equal(await scope.locator('script, img, [onerror], a[href^="javascript:"]').count(), 0);
  assert.equal(await scope.locator('.md-code pre code').textContent(), 'const port = 4321;');
  assert.equal(await scope.locator('.md-copy').textContent(), '复制'); // 不操作用户系统剪贴板。
  const link = scope.locator('a.citation-badge');
  assert.equal(await link.count(), 1);
  assert.equal(await link.getAttribute('href'), citation);
  assert.equal(await link.getAttribute('target'), '_blank');
  assert.match(await link.getAttribute('rel'), /noopener/);
}

export async function conversation(page, mock, f, observed) {
  await page.locator('#repo').fill(f.repo);
  await page.locator('#ref').fill('');
  await page.locator('#save-run').check();
  const first = mock.turn({ held: true });
  await page.locator('#question').fill(QUESTION);
  const stream = page.waitForResponse((r) => r.url().endsWith('/api/ask/stream'));
  await page.locator('#submit').click();
  assert.match((await stream).headers()['content-type'], /text\/event-stream/);
  await first.tool.received.promise;
  await page.waitForFunction(() => document.querySelector('#progress-log').textContent.includes('第 1/'));
  assert.equal(await page.locator('#progress').isVisible(), true);
  assert.equal(await page.locator('#submit').isDisabled(), true);
  await page.locator('#progress details > summary').click();
  assert.equal(await page.locator('#progress-log').isVisible(), true);
  const before = await page.locator('#progress-log').innerText();
  first.tool.release.resolve();
  const request = await first.final.received.promise;
  assert.ok(request.body.messages.some((m) => m.role === 'tool' && m.content.includes('export const port = 4321;')));
  await page.waitForFunction(() => document.querySelector('#progress-log').textContent.includes('src/settings.js'));
  assert.notEqual(await page.locator('#progress-log').innerText(), before);
  assert.match(await page.locator('#progress-log').innerText(), /src\/settings\.js/);
  assert.ok(Number(await page.locator('#progress-bar').getAttribute('aria-valuenow')) > 0);
  assert.equal(await page.locator('#turns > .turn').count(), 0, '最终响应释放前，不得提前渲染结果');
  first.final.release.resolve();
  await page.locator('#turns > .turn').waitFor();
  await page.locator('#stop').waitFor({ state: 'hidden' });
  await assertAnswer(page, '#turns > .turn', f.citation);
  assert.equal(await page.locator('#progress-bar').getAttribute('aria-valuenow'), '100');

  // 真实粘贴顺序：先派发含 clipboardData 的 paste，再模拟未被取消的默认插入。
  // 不用系统剪贴板；若应用错误地同步扫描旧输入，下面的脱敏断言必须失败。
  await page.locator('#question').fill('还是报错 ');
  await page.locator('#question').evaluate((input, secret) => {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', `Bearer ${secret}`);
    const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData });
    if (input.dispatchEvent(paste)) {
      const text = clipboardData.getData('text/plain');
      input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: text }));
    }
  }, LEAKED_KEY);
  await page.locator('#question-redact-notice').waitFor();
  assert.match(await page.locator('#question-redact-notice').textContent(), /脱敏/);
  const redacted = await page.locator('#question').inputValue();
  assert.ok(redacted.includes('[已脱敏]'));
  assert.ok(!redacted.includes(LEAKED_KEY));
  await page.locator('#save-run').uncheck();
  const second = mock.turn({ answer: FOLLOWUP_ANSWER });
  await page.locator('#submit').click();
  const followup = await second.tool.received.promise;
  const history = followup.body.messages.find((m) => m.role === 'user' && m.content.includes('<上一轮 1 用户问题>'));
  assert.ok(history?.content.includes(QUESTION));
  assert.ok(history?.content.includes(ANSWER));
  assert.ok(followup.body.messages.some((m) => m.role === 'user' && m.content === redacted));
  await page.waitForFunction(() => document.querySelectorAll('#turns > .turn').length === 2);
  await page.locator('#stop').waitFor({ state: 'hidden' });
  await assertAnswer(page, '#turns > .turn:nth-child(2)', f.citation, FOLLOWUP_ANSWER);
  assert.deepEqual(observed.asks[1].history, [{ question: QUESTION, answer: ANSWER }]);
  assert.equal(observed.asks[1].question, redacted);
  assert.ok(!JSON.stringify(observed.asks).includes(LEAKED_KEY));
}

export async function stopRequest(page, mock) {
  await page.locator('#new-question').click();
  const slow = mock.slow();
  await page.locator('#question').fill('等待慢速请求，然后停止');
  await page.locator('#submit').click();
  await slow.received.promise;
  await page.locator('#stop').click();
  await page.locator('#stop').waitFor({ state: 'hidden', timeout: 3000 });
  assert.equal(await page.locator('#submit').isEnabled(), true);
  assert.match(await page.locator('#status').textContent(), /已停止回答/);
  // 真正观察模型 HTTP socket 被服务端的 AbortController 关闭，而不只看前端文案。
  let aborted = false;
  slow.aborted.promise.then(() => { aborted = true; });
  await eventually(() => aborted, '在途模型连接中止', 3000);
  assert.equal(await page.locator('#turns > .turn').count(), 0);
  slow.release.resolve();
}

export async function assertNoPlaintext(f) {
  // 只扫描本轮临时应用数据；不读取用户的任何真实配置或历史。
  async function visit(dir) {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) {
        const data = await fsp.readFile(file);
        for (const secret of [WEB_KEY, DESKTOP_KEY, LEAKED_KEY]) assert.ok(!data.includes(Buffer.from(secret)), `临时文件含明文测试凭据：${entry.name}`);
      }
    }
  }
  await visit(f.root);
  assert.equal(await f.git('status', '--porcelain'), '', '目标夹具仓库保持只读');
}
