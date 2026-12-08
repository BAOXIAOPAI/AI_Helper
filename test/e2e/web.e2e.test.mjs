import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { startServer } from '../../src/server.mjs';
import { createConfigStore } from '../../src/config-store.mjs';
import { readConfig } from '../../src/qa.mjs';
import {
  fixture, mockModel, guardFetch, guardBrowser, observePage, ready, closeServer,
  saveSettings, assertConfigured, resetSettings, conversation, stopRequest,
  assertAnswer, assertNoPlaintext, WEB_KEY, QUESTION,
} from './helpers.mjs';

// 在 HOME 隔离前定位已有浏览器二进制；不安装依赖，不下载浏览器。
const expectedExecutable = chromium.executablePath();
// 优先匹配 Playwright 版本；本机已有其它 revision 时可复用，绝不隐式联网下载。
async function installedChromium() {
  const override = process.env.AI_HELPER_E2E_CHROMIUM_EXECUTABLE;
  if (override) { await fsp.access(override); return override; }
  try { await fsp.access(expectedExecutable); return expectedExecutable; } catch { /* 检查已有缓存。 */ }
  const match = /^(.*[/\\\\])(chromium-\d+)([/\\\\].+)$/.exec(expectedExecutable);
  if (match) {
    const revisions = (await fsp.readdir(match[1])).filter((name) => /^chromium-\d+$/.test(name)).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const revision of revisions) {
      const candidate = `${match[1]}${revision}${match[3]}`;
      try { await fsp.access(candidate); return candidate; } catch { /* 尝试下一个已安装版本。 */ }
    }
  }
  throw new Error('未找到已安装的 Chromium；请预先准备 Playwright 浏览器或设置 AI_HELPER_E2E_CHROMIUM_EXECUTABLE');
}
const executablePath = await installedChromium();
const screenshots = process.env.AI_HELPER_E2E_SCREENSHOTS;

test('Web E2E：隔离 BYOK、SSE、XSS、多轮脱敏、停止与只读历史回看', { timeout: 90_000 }, async (t) => {
  const f = await fixture(t);
  const mock = await mockModel(f);
  // 注入内存保险箱：模拟配置适配器跨页面刷新，不访问系统钥匙串，不落明文。
  let secret = null;
  const tempStore = createConfigStore({
    cwd: f.cwd, env: {}, readEnvConfig: readConfig,
    keychain: {
      available: true,
      get: async () => secret,
      set: async (value) => { secret = value; },
      clear: async () => { const had = secret !== null; secret = null; return had; },
    },
  });
  const { server, url } = await startServer({ port: 0, host: '127.0.0.1', cwd: f.cwd, configStore: tempStore });
  f.cleanup(() => closeServer(server));
  guardFetch(f, new Set([mock.origin]));
  const context = await chromium.launchPersistentContext(path.join(f.root, 'chromium-profile'), {
    executablePath, headless: true, env: f.env, viewport: { width: 1280, height: 900 },
    serviceWorkers: 'block', args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'],
  });
  f.cleanup(() => context.close());
  t.diagnostic(`Chromium ${context.browser().version()}（复用已有可执行文件）`);
  const blocked = await guardBrowser(context, url);
  const page = context.pages()[0];
  const observed = observePage(page);
  await page.goto(url);
  await ready(page);
  assert.equal(await page.evaluate(() => window.aiHelperDesktop), undefined);
  assert.equal(await page.locator('#pick-folder').isVisible(), false);
  assert.equal(await page.locator('#onboarding').isVisible(), true);
  await page.locator('#quick-repos button').click();
  assert.equal(await page.locator('#repo').inputValue(), f.webUrl);
  assert.equal(await page.locator('#ref').inputValue(), 'main');
  // 快捷项是合成 GitHub 元数据，只检查填入，实际问答使用本地路径，绝不克隆。

  await saveSettings(page, mock, WEB_KEY);
  assert.ok(!(await fsp.readFile(tempStore.configFile, 'utf8')).includes(WEB_KEY));
  await page.reload();
  await ready(page);
  await page.locator('#open-settings').click();
  await assertConfigured(page, WEB_KEY);
  assert.equal(await page.locator('#cfg-api-base').inputValue(), mock.apiBase);
  await resetSettings(page);
  assert.equal(secret, null);
  await assert.rejects(fsp.stat(tempStore.configFile), { code: 'ENOENT' });
  await page.locator('#close-settings').click();
  await saveSettings(page, mock, WEB_KEY);
  await page.locator('#close-settings').click();

  await conversation(page, mock, f, observed);
  const asksBefore = observed.asks.length;
  const modelBefore = mock.requests.length;
  await page.locator('#repo').fill(path.join(f.cwd, 'different-repository'));
  await page.locator('#question').fill('切换仓库后继续追问');
  await page.locator('#submit').click();
  await page.locator('#error').waitFor();
  assert.match(await page.locator('#error-code').textContent(), /CONTEXT_CHANGED/);
  assert.match(await page.locator('#error-message').textContent(), /新建提问/);
  assert.equal(observed.asks.length, asksBefore);
  assert.equal(mock.requests.length, modelBefore);
  await page.locator('#repo').fill(f.repo);
  await stopRequest(page, mock);

  const runsDir = path.join(f.cwd, '.local', 'qa-runs');
  const archives = await fsp.readdir(runsDir);
  assert.equal(archives.length, 1);
  const archive = path.join(runsDir, archives[0]);
  const bytesBefore = await fsp.readFile(archive);
  const statBefore = await fsp.stat(archive);
  const callsBeforeHistory = mock.requests.length;
  await page.locator('#history-list .history-open').click();
  await page.locator('#history-sections .section').first().waitFor();
  assert.equal(await page.locator('#history-question').textContent(), QUESTION);
  assert.equal(await page.locator('#ask-form').isVisible(), false);
  await assertAnswer(page, '#history-view', f.citation);
  assert.equal(await page.locator('#history-trace-card').evaluate((node) => node.open), false);
  await page.locator('#history-trace-card > summary').click();
  assert.match(await page.locator('#history-trace').innerText(), /read_file/);
  assert.match(await page.locator('#history-trace').innerText(), /src\/settings\.js/);
  assert.equal(mock.requests.length, callsBeforeHistory);
  assert.deepEqual(await fsp.readFile(archive), bytesBefore);
  assert.equal((await fsp.stat(archive)).mtimeMs, statBefore.mtimeMs);
  if (screenshots) await page.screenshot({ path: path.join(screenshots, 'web-e2e.png'), fullPage: true });
  await resetSettings(page);
  mock.assertClean(WEB_KEY);
  assert.deepEqual(blocked, []);
  assert.deepEqual(observed.errors, []);
  await context.close();
  await assertNoPlaintext(f);
});
