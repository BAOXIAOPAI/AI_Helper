import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import path from 'node:path';
import os from 'node:os';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startServer } from '../src/server.mjs';
import { createConfigStore, createKeychainAdapter } from '../src/config-store.mjs';
import { loadDotEnv, readConfig } from '../src/qa.mjs';
import { createSafeStorageAdapter, isAllowedExternalUrl, isAllowedNavigationUrl } from './security.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(here);
const smoke = process.env.AI_HELPER_DESKTOP_SMOKE === '1';
// E2E 只在未打包开发态显式启用；缺少合法临时目录时直接失败，绝不退回日常数据。
const e2e = !app.isPackaged && process.env.AI_HELPER_DESKTOP_E2E === '1';
let e2eCwd = null;
if (e2e) {
  const root = await fsp.realpath(process.env.AI_HELPER_DESKTOP_E2E_DIR ?? '');
  const temporary = await fsp.realpath(os.tmpdir());
  if (path.dirname(root) !== temporary || !path.basename(root).startsWith('ai-helper-e2e-')) {
    throw new Error('E2E requires its own mkdtemp directory');
  }
  e2eCwd = path.join(root, 'workspace');
  const userData = path.join(root, 'user-data');
  await fsp.mkdir(e2eCwd, { recursive: true });
  await fsp.mkdir(userData, { recursive: true });
  process.chdir(e2eCwd);
  app.setPath('userData', userData);
  app.setPath('sessionData', userData);
  app.setPath('crashDumps', path.join(root, 'crashes'));
  app.setAppLogsPath(path.join(root, 'logs'));
  // Chromium 的测试钥匙串，不读写 macOS 上 Electron 的真实 Safe Storage 条目。
  app.commandLine.appendSwitch('use-mock-keychain');
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost');
  const modelOrigin = new URL(process.env.AI_HELPER_E2E_MODEL_ORIGIN);
  if (modelOrigin.protocol !== 'http:' || modelOrigin.hostname !== '127.0.0.1' || !modelOrigin.port) {
    throw new Error('E2E model must be a local loopback mock');
  }
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = (input, options) => {
    if (new URL(typeof input === 'string' || input instanceof URL ? input : input.url).origin !== modelOrigin.origin) {
      throw new Error('E2E blocked a non-mock model request');
    }
    return nativeFetch(input, { ...options, redirect: 'error' });
  };
}
const exec = promisify(execFile);
let embedded = null;
let window = null;
let quitting = false;
let smokeDirectory = null;
let smokeTimer = null;

if (smoke) {
  smokeDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-helper-desktop-smoke-'));
  app.setPath('userData', smokeDirectory);
}

async function shutdown() {
  if (quitting) return;
  quitting = true;
  clearTimeout(smokeTimer);
  try {
    window?.destroy();
    if (embedded) {
      await new Promise((resolve, reject) => {
        embedded.server.close((err) => err ? reject(err) : resolve());
        // Destroying the renderer first disconnects SSE and cancels in-flight model work.
        embedded.server.closeAllConnections();
      });
      if (embedded.server.listening) throw new Error('Embedded service did not stop');
    }
    if (smokeDirectory) await fsp.rm(smokeDirectory, { recursive: true, force: true });
    if (smoke && !process.exitCode) process.stdout.write('DESKTOP_SMOKE shutdown=closed\n');
  } catch {
    process.exitCode = 1;
    process.stderr.write('Desktop shutdown failed\n');
  }
  app.exit(process.exitCode ?? 0);
}

app.on('before-quit', (event) => {
  event.preventDefault();
  void shutdown();
});
app.on('window-all-closed', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

async function commandAvailable(command) {
  // A packaged app inherits a minimal PATH, so check the usual install locations too.
  for (const candidate of [command, `/usr/bin/${command}`, `/opt/homebrew/bin/${command}`, `/usr/local/bin/${command}`]) {
    try {
      await exec(candidate, ['--version'], { timeout: 3000, maxBuffer: 8192 });
      return true;
    } catch {
      // Try the next location.
    }
  }
  return false;
}

async function openExternal(url) {
  if (!isAllowedExternalUrl(url)) return false;
  try {
    await shell.openExternal(new URL(url).href);
    return true;
  } catch {
    return false;
  }
}

function trustedSender(event) {
  return event.sender === window?.webContents && event.senderFrame === window.webContents.mainFrame &&
    isAllowedNavigationUrl(event.senderFrame?.url ?? '', embedded.url);
}

function installIpc(info) {
  ipcMain.handle('desktop:pick-repo-folder', async (event) => {
    if (!trustedSender(event)) throw new Error('Untrusted sender');
    const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  ipcMain.handle('desktop:open-external', (event, url) => {
    if (!trustedSender(event)) throw new Error('Untrusted sender');
    return openExternal(url);
  });
  ipcMain.handle('desktop:app-info', (event) => {
    if (!trustedSender(event)) throw new Error('Untrusted sender');
    return info;
  });
}

async function launch() {
  await app.whenReady();
  const development = !app.isPackaged && !smoke && !e2e;
  // Packaged builds have no repo checkout: repos, archives and settings live in userData.
  const cwd = e2eCwd ?? (development ? repoRoot : app.getPath('userData'));
  if (development) loadDotEnv(path.join(repoRoot, '.env'));
  const adapter = smoke
    ? createKeychainAdapter({ forceAvailable: false })
    : createSafeStorageAdapter({
      safeStorage, directory: app.getPath('userData'),
      ...(e2e ? { fallback: createKeychainAdapter({ forceAvailable: false }) } : {}),
    });
  const configStore = createConfigStore({
    cwd,
    env: smoke || e2e ? {} : process.env,
    keychain: adapter,
    readEnvConfig: readConfig,
  });
  embedded = await startServer({ port: 0, host: '127.0.0.1', cwd, configStore });
  const [git, rg] = await Promise.all([commandAvailable('git'), commandAvailable('rg')]);
  installIpc({ version: app.getVersion(), platform: process.platform, git, rg });
  window = new BrowserWindow({
    title: 'AI Helper',
    width: 1160,
    height: 780,
    minWidth: 880,
    minHeight: 620,
    backgroundColor: '#fafaf9',
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' } : {}),
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.webContents.session.setPermissionCheckHandler(() => false);
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(({ url }) => {
    void openExternal(url);
    return { action: 'deny' };
  });
  const guardNavigation = (event, url) => {
    if (isAllowedNavigationUrl(url, embedded.url)) return;
    event.preventDefault();
    void openExternal(url);
  };
  window.webContents.on('will-navigate', guardNavigation);
  window.webContents.on('will-redirect', guardNavigation);
  const consoleErrors = [];
  // E2E 专用（仅开发态开关）：在首屏加载前挂好渲染进程错误监听。
  // Playwright 指定 executablePath 时不加载其 loader，窗口一创建首屏就开始执行，
  // 测试侧监听器可能装晚；这里记录到的 console.error 与未捕获异常才是完整首屏记录。
  // 只在主进程存在，不暴露给 preload / renderer，生产与打包态不走此分支。
  if (e2e) {
    const record = (kind, message) => consoleErrors.push(`${kind}: ${message}`);
    window.webContents.on('console-message', (details) => {
      if (details.level === 'error') record('console', details.message);
    });
    window.webContents.on('preload-error', (_event, _preloadPath, error) => record('preload-error', error.message));
    window.webContents.on('render-process-gone', () => record('render-process-gone', 'renderer exited'));
    globalThis.__aiHelperE2eRendererErrors = consoleErrors;
  }
  if (smoke) {
    smokeTimer = setTimeout(() => {
      process.exitCode = 1;
      process.stderr.write('DESKTOP_SMOKE timeout\n');
      void shutdown();
    }, 30_000);
    window.webContents.on('console-message', (details) => {
      if (details.level === 'error') consoleErrors.push(details.message);
    });
    window.webContents.on('preload-error', (_event, _preloadPath, error) => consoleErrors.push(`preload-error: ${error.message}`));
    window.webContents.on('render-process-gone', () => consoleErrors.push('render-process-gone'));
  }
  await window.loadURL(`${embedded.url}/`);
  if (smoke) {
    const result = await window.webContents.executeJavaScript(`(async () => {
      if (!document.documentElement.dataset.appReady) await new Promise(resolve => {
        const observer = new MutationObserver(() => {
          if (document.documentElement.dataset.appReady) { observer.disconnect(); resolve(); }
        });
        observer.observe(document.documentElement, { attributes: true });
      });
      const response = await fetch('/api/health');
      const info = await window.aiHelperDesktop.appInfo();
      return {
        ready: document.documentElement.dataset.appReady === 'true',
        desktop: window.aiHelperDesktop.isDesktop === true,
        health: response.status,
        bridge: Object.keys(window.aiHelperDesktop).sort(),
        info: typeof info.git === 'boolean' && typeof info.rg === 'boolean',
        rendered: !!document.querySelector('#sidebar') && !document.querySelector('#pick-folder').hidden,
        nodeHidden: typeof window.require === 'undefined' && typeof window.process === 'undefined',
        linkTargets: [...document.querySelectorAll('#example-questions a, #citations a')].every((a) => a.target === '_blank')
      };
    })()`);
    const renderer = app.getAppMetrics().find((metric) => metric.pid === window.webContents.getOSProcessId());
    const sandboxed = process.platform === 'darwin' || process.platform === 'win32' ? renderer?.sandboxed : undefined;
    const expectedBridge = ['appInfo', 'isDesktop', 'openExternal', 'pickRepoFolder', 'platform'];
    if (!result.ready || !result.desktop || result.health !== 200 || !result.info || !result.rendered ||
        !result.nodeHidden || !result.linkTargets || JSON.stringify(result.bridge) !== JSON.stringify(expectedBridge) ||
        consoleErrors.length || sandboxed === false) {
      throw new Error('Desktop smoke verification failed');
    }
    process.stdout.write(`DESKTOP_SMOKE ${JSON.stringify({ ...result, consoleErrors: consoleErrors.length, sandboxed, port: embedded.port })}\n`);
    await shutdown();
  }
}

launch().catch((error) => {
  process.exitCode = 1;
  process.stderr.write(`Desktop startup failed${e2e ? `: ${error.message}` : ''}\n`);
  void shutdown();
});
