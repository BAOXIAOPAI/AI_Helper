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
  const development = !app.isPackaged && !smoke;
  // Packaged builds have no repo checkout: repos, archives and settings live in userData.
  const cwd = development ? repoRoot : app.getPath('userData');
  if (development) loadDotEnv(path.join(repoRoot, '.env'));
  const adapter = smoke
    ? createKeychainAdapter({ forceAvailable: false })
    : createSafeStorageAdapter({ safeStorage, directory: app.getPath('userData') });
  const configStore = createConfigStore({
    cwd,
    env: smoke ? {} : process.env,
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

launch().catch(() => {
  process.exitCode = 1;
  process.stderr.write('Desktop startup failed\n');
  void shutdown();
});
