import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { _electron } from 'playwright';
import {
  fixture, mockModel, guardBrowser, observePage, ready, eventually,
  saveSettings, assertConfigured, resetSettings, configView, conversation,
  stopRequest, assertNoPlaintext, DESKTOP_KEY, MODEL, projectRoot,
} from './helpers.mjs';

const require = createRequire(import.meta.url);
const executablePath = require(path.join(projectRoot, 'desktop/node_modules/electron'));
const screenshots = process.env.AI_HELPER_E2E_SCREENSHOTS;
const exec = promisify(execFile);

function bounded(promise, milliseconds, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时`)), milliseconds);
  })]).finally(() => clearTimeout(timer));
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function processTree(pid) {
  if (process.platform === 'win32') return [pid];
  const { stdout } = await exec('ps', ['-axo', 'pid=,ppid='], { timeout: 2000, killSignal: 'SIGKILL' });
  const rows = stdout.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number));
  const owned = new Set([pid]);
  let size;
  do {
    size = owned.size;
    for (const [id, parent] of rows) if (owned.has(parent)) owned.add(id);
  } while (owned.size !== size);
  return [...owned];
}

async function forceReap(pid, known = []) {
  const pids = [...new Set([...known, ...await processTree(pid)])];
  if (process.platform === 'win32' && alive(pid)) {
    await exec('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 5000, killSignal: 'SIGKILL' });
  } else {
    for (const id of pids.reverse()) {
      try { process.kill(id, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
  try {
    await eventually(() => pids.every((id) => !alive(id)), '强制回收本次 Electron 进程树', 5000);
  } catch (error) {
    throw new AggregateError([error], `已向本次启动的进程 ${pids.join(', ')} 发送 SIGKILL，但部分仍未退出`);
  }
}

async function reapApplication(application, known = []) {
  const pid = application.process().pid;
  const pids = [...new Set([...known, ...await processTree(pid)])];
  try {
    await bounded(application.close(), 4000, 'Electron 优雅退出');
    await eventually(() => pids.every((id) => !alive(id)), 'Electron 子进程退出', 3000);
  } catch (error) {
    await forceReap(pid, pids);
    // 强制回收只保障隔离，不把异常退出伪装成成功。
    throw new Error('Electron 未优雅退出，已强制回收本次进程树', { cause: error });
  }
}

async function launchDesktop(f, mock) {
  const application = await _electron.launch({
    executablePath, args: [path.join(projectRoot, 'desktop/main.mjs')], cwd: f.cwd,
    env: {
      ...f.env, AI_HELPER_DESKTOP_E2E: '1', AI_HELPER_DESKTOP_E2E_DIR: f.root,
      AI_HELPER_E2E_MODEL_ORIGIN: mock.origin,
    }, timeout: 30_000,
  });
  const child = application.process();
  let startupOutput = '';
  child.stderr.on('data', (chunk) => { startupOutput += chunk.toString(); });
  let exited = false;
  child.once('exit', () => { exited = true; });
  const owned = new Set([child.pid]);
  f.cleanup(async () => {
    if (!exited) await reapApplication(application, [...owned]);
    try { await eventually(() => [...owned].every((pid) => !alive(pid)), '清理 Electron 子进程', 3000); } catch (error) {
      await forceReap(child.pid, [...owned]);
      throw error;
    }
  });
  // 首屏由开发态主进程的显式屏障暂停；不加桥、不改 IPC 校验、不弹原生对话框。
  await application.evaluate(({ dialog, shell }, repo) => {
    globalThis.__e2eCalls = { folders: 0, external: [] };
    dialog.showOpenDialog = async () => {
      globalThis.__e2eCalls.folders += 1;
      return { canceled: false, filePaths: [repo] };
    };
    shell.openExternal = async (url) => { globalThis.__e2eCalls.external.push(url); };
  }, f.repo);
  // 首屏脚本在 firstWindow() 返回前就可能执行：主进程自加载前挂的监听才是完整记录，
  // 这里的页面监听只覆盖之后的交互，两份都要核对（见 main.mjs 的 E2E 分支）。
  const page = await application.firstWindow();
  const observed = observePage(page);
  const origin = page.url();
  const url = new URL(origin);
  assert.equal(url.protocol, 'http:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.ok(Number(url.port) > 0);
  let blocked = [];
  try { await ready(page); } catch (error) {
    const rendered = await page.evaluate(() => ({
      url: location.href, readyState: document.readyState, appReady: document.documentElement.dataset.appReady ?? null,
      status: document.querySelector('#status')?.textContent ?? null, error: document.querySelector('#error-message')?.textContent ?? null,
    })).catch(() => null);
    const recorded = await application.evaluate(() => globalThis.__aiHelperE2eRendererErrors ?? null).catch(() => null);
    throw new Error(`Electron 未就绪：${JSON.stringify({ startupOutput, rendered, recorded })}`, { cause: error });
  }
  // 路由拦截只在首屏就绪后启用：在加载中途开启会让页面模块脚本被挂起。
  // 首屏期间的网络隔离由主进程注入的 DNS 规则（MAP * ~NOTFOUND）与页面 CSP（connect-src 'self'）保证。
  blocked = await guardBrowser(application.context(), url.origin);
  assert.equal(page.url(), origin);
  const info = await application.evaluate(({ app, BrowserWindow, safeStorage }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const prefs = window.webContents.getLastWebPreferences();
    return {
      cwd: process.cwd(), userData: app.getPath('userData'),
      safeStorage: safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== 'basic_text',
      mockKeychain: app.commandLine.hasSwitch('use-mock-keychain'),
      prefs: Object.fromEntries(['contextIsolation', 'nodeIntegration', 'sandbox', 'webSecurity'].map((key) => [key, prefs[key]])),
      pids: app.getAppMetrics().map((metric) => metric.pid),
    };
  });
  for (const pid of info.pids) owned.add(pid);
  assert.equal(info.cwd, f.cwd);
  assert.equal(info.userData, f.userData);
  assert.equal(info.mockKeychain, true);
  assert.deepEqual(info.prefs, { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true });
  assert.deepEqual(await page.evaluate(() => ({
    desktop: window.aiHelperDesktop.isDesktop, require: typeof window.require, process: typeof window.process,
    bridge: Object.keys(window.aiHelperDesktop).sort(),
  })), {
    desktop: true, require: 'undefined', process: 'undefined',
    bridge: ['appInfo', 'isDesktop', 'openExternal', 'pickRepoFolder', 'platform'],
  });
  return { application, page, observed, blocked, origin, info, child, exited: () => exited, pids: [...owned] };
}

async function closeWindow(instance) {
  const { application, origin, child } = instance;
  const pids = [...new Set([...instance.pids, ...await processTree(child.pid)])];
  // 启动以来完整的主进程错误记录在关窗前最后读一次；关窗之后连接已关闭无法再取。
  const mainErrors = await application.evaluate(() => globalThis.__aiHelperE2eRendererErrors);
  const closed = application.waitForEvent('close');
  // 真实关闭 BrowserWindow，覆盖 window-all-closed → shutdown → server.close。
  await bounded(application.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].close(); }).catch((error) => {
    if (!/closed|destroyed/i.test(error.message)) throw error;
  }), 5000, '关闭窗口');
  await bounded(closed, 5000, '关闭应用');
  await eventually(instance.exited, 'Electron 主进程退出');
  assert.equal(child.exitCode, 0);
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
  await eventually(() => pids.every((pid) => !alive(pid)), 'Electron 全部子进程退出');
  await assert.rejects(fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(2000) }), /fetch failed/);
  assert.deepEqual(mainErrors, []);
  // 页面监听在测试进程里，关窗后仍可核对：覆盖最后的请求、取消及整个关窗过程。
  assert.deepEqual(instance.observed.errors, []);
  assert.deepEqual(instance.blocked, []);
}

async function assertNoErrors(instance) {
  assert.deepEqual(instance.observed.errors, []);
  assert.deepEqual(instance.blocked, []);
  // 首屏起的完整渲染进程错误记录（主进程在 loadURL 前挂好监听）。
  assert.deepEqual(await instance.application.evaluate(() => globalThis.__aiHelperE2eRendererErrors), []);
}

test('Electron E2E：隔离启动、safeStorage 重启恢复、IPC 与全链路问答', { timeout: 120_000 }, async (t) => {
  const f = await fixture(t);
  const mock = await mockModel(f);
  let instance = await launchDesktop(f, mock);
  let { page } = instance;
  assert.equal(await page.locator('#pick-folder').isVisible(), true);
  await page.locator('#pick-folder').click();
  await page.waitForFunction((repo) => document.querySelector('#repo').value === repo, f.repo);
  assert.equal(await instance.application.evaluate(() => globalThis.__e2eCalls.folders), 1);
  const saved = await saveSettings(page, mock, DESKTOP_KEY);
  const configFile = path.join(f.cwd, '.local', 'config.json');
  const encryptedFile = path.join(f.userData, 'model-key.encrypted');
  const persistent = instance.info.safeStorage;
  if (persistent) {
    assert.equal(saved.storageMode, 'safeStorage');
    assert.match(await page.locator('#settings-source').textContent(), /安全存储/);
    assert.deepEqual(Object.keys(JSON.parse(await fsp.readFile(configFile, 'utf8'))).sort(), ['apiBase', 'model', 'savedAt', 'version']);
    const encrypted = await fsp.readFile(encryptedFile);
    assert.ok(encrypted.length > 0);
    assert.ok(!encrypted.includes(Buffer.from(DESKTOP_KEY)));
    // 调用真实 safeStorage 解密验证，而非仅断言文件名。
    assert.equal(await instance.application.evaluate(({ safeStorage }, bytes) =>
      safeStorage.decryptString(Buffer.from(bytes)), [...encrypted]), DESKTOP_KEY);
  } else {
    assert.equal(saved.storageMode, 'memory');
    assert.match(await page.locator('#settings-source').textContent(), /内存/);
    assert.match(await page.locator('#cfg-notes').textContent(), /重启服务后需要重新填写/);
    await assert.rejects(fsp.stat(configFile), { code: 'ENOENT' });
    await assert.rejects(fsp.stat(encryptedFile), { code: 'ENOENT' });
  }
  t.diagnostic(`safeStorage=${persistent ? '可用（Chromium mock keychain，非真实系统钥匙串）' : '不可用，验证内存模式'}`);
  await assertNoErrors(instance);
  await closeWindow(instance);
  await assertNoPlaintext(f);

  instance = await launchDesktop(f, mock);
  page = instance.page;
  assert.equal(instance.info.safeStorage, persistent);
  await page.locator('#open-settings').click();
  if (persistent) {
    await assertConfigured(page, DESKTOP_KEY);
    assert.equal((await configView(page)).storageMode, 'safeStorage');
    assert.equal(await page.locator('#cfg-model').inputValue(), MODEL);
    assert.equal(await page.locator('#cfg-api-base').inputValue(), mock.apiBase);
  } else {
    assert.equal((await configView(page)).hasApiKey, false);
    assert.equal((await configView(page)).model, null);
  }
  await resetSettings(page);
  await assert.rejects(fsp.stat(configFile), { code: 'ENOENT' });
  await assert.rejects(fsp.stat(encryptedFile), { code: 'ENOENT' });
  await page.locator('#close-settings').click();
  await saveSettings(page, mock, DESKTOP_KEY);
  await page.locator('#close-settings').click();
  await conversation(page, mock, f, instance.observed);

  const windowUrl = page.url();
  await page.locator('#turns > .turn:first-child a.citation-badge').click();
  await eventually(async () => (await instance.application.evaluate(() => globalThis.__e2eCalls.external)).length === 1, '外链经主进程拦截');
  assert.deepEqual(await instance.application.evaluate(() => globalThis.__e2eCalls.external), [f.citation]);
  assert.equal(page.url(), windowUrl);
  for (const url of ['file:///tmp/e2e', 'javascript:alert(1)', 'data:text/html,e2e']) {
    assert.equal(await page.evaluate((value) => window.aiHelperDesktop.openExternal(value), url), false);
  }
  assert.deepEqual(await instance.application.evaluate(() => globalThis.__e2eCalls.external), [f.citation]);
  if (screenshots) await page.screenshot({ path: path.join(screenshots, 'desktop-e2e.png') });
  await stopRequest(page, mock);
  await resetSettings(page);
  await assertNoErrors(instance);
  // 关闭窗口也须取消在途工作，不能仅在空闲时测试退出。
  await page.locator('#close-settings').click();
  await page.locator('#new-question').click();
  await saveSettings(page, mock, DESKTOP_KEY);
  await page.locator('#close-settings').click();
  const closing = mock.slow();
  await page.locator('#question').fill('关闭窗口时中止');
  await page.locator('#submit').click();
  await closing.received.promise;
  await closeWindow(instance);
  let aborted = false;
  closing.aborted.promise.then(() => { aborted = true; });
  await eventually(() => aborted, '关闭窗口后模型连接中止');
  closing.release.resolve();
  mock.assertClean(DESKTOP_KEY);
  await assertNoPlaintext(f);
});

// 现有 smoke 模式本身隔离 userData、禁用钥匙串、不读 .env；也给它干净 cwd/HOME。
async function smoke(t, executable, args) {
  const f = await fixture(t);
  const child = spawn(executable, [
    '--use-mock-keychain', '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost', ...args,
  ], { cwd: f.cwd, env: { ...f.env, AI_HELPER_DESKTOP_SMOKE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => code === 0 ? resolve() : reject(new Error(`Smoke 退出异常 (${code ?? signal}): ${stderr}`)));
  });
  f.cleanup(async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) await forceReap(child.pid);
  });
  try { await bounded(finished, 45_000, 'Electron smoke'); } catch (error) {
    if (child.pid && child.exitCode === null && child.signalCode === null) await forceReap(child.pid);
    throw error;
  }
  const line = stdout.split('\n').find((value) => value.startsWith('DESKTOP_SMOKE {'));
  assert.ok(line, '真实 Electron 必须报告已渲染的启动检查');
  const result = JSON.parse(line.slice('DESKTOP_SMOKE '.length));
  assert.equal(result.ready, true);
  assert.equal(result.rendered, true);
  assert.equal(result.nodeHidden, true);
  assert.equal(result.health, 200);
  assert.equal(result.consoleErrors, 0);
  assert.notEqual(result.sandboxed, false);
  assert.match(stdout, /DESKTOP_SMOKE shutdown=closed/);
  await assert.rejects(fetch(`http://127.0.0.1:${result.port}/api/health`, { signal: AbortSignal.timeout(2000) }), /fetch failed/);
}

test('Electron 开发态现有启动冒烟', { timeout: 60_000 }, async (t) => {
  await smoke(t, executablePath, [path.join(projectRoot, 'desktop/main.mjs')]);
});

const packagedApp = path.join(projectRoot, 'desktop/dist/mac-arm64/AI Helper.app');
const hasPackagedApp = process.platform === 'darwin' && await fsp.access(packagedApp).then(() => true, () => false);
test('Electron 打包态 .app 现有启动冒烟（产物存在时）', {
  timeout: 60_000, skip: hasPackagedApp ? false : '本机没有 mac-arm64 打包产物；不自动构建或下载',
}, async (t) => {
  // electron-builder 的可执行文件名不一定等于 productName，以 bundle 声明为准。
  const { stdout } = await exec('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleExecutable', path.join(packagedApp, 'Contents/Info.plist')]);
  const name = stdout.trim();
  assert.ok(name && path.basename(name) === name);
  const executable = path.join(packagedApp, 'Contents/MacOS', name);
  await fsp.access(executable); // bundle 存在但残缺时必须失败，不能误报成「没有产物」跳过。
  await smoke(t, executable, []);
});
