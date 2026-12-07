import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const extension = fileURLToPath(new URL('../extension/', import.meta.url));
const lab = path.join(root, '.local/lab');
const host = path.join(lab, 'SillyTavern');
const data = path.join(lab, 'data');
const configPath = path.join(lab, 'config.yaml');
const statePath = path.join(lab, 'instance.json');

// Refuse linked ancestors: all mutable lab paths must belong to this project.
async function insideLab(target) {
    const relative = path.relative(lab, target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('路径超出实验目录。');
    for (const base of [path.join(root, '.local'), lab]) {
        await fs.mkdir(base, { recursive: true });
        if ((await fs.lstat(base)).isSymbolicLink()) throw new Error('实验目录不能是符号链接。');
    }
    let cursor = lab;
    for (const part of relative.split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, part);
        try {
            if ((await fs.lstat(cursor)).isSymbolicLink()) throw new Error(`实验路径含符号链接：${part}`);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
}

async function portAvailable(port) {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', error => error.code === 'EADDRINUSE' ? resolve(false) : reject(error));
        server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
}

await insideLab(host);
const pkg = JSON.parse(await fs.readFile(path.join(host, 'package.json'), 'utf8'));
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: host, encoding: 'utf8' }).trim();
if (pkg.version !== '1.19.0' || commit !== '7e8663cd9c184a550b37238218bdd32c6efc68e9') throw new Error('测试宿主必须是已核对的官方 1.19.0 提交。');
for (const required of ['public/lib/jquery-3.5.1.min.js', 'default/content/index.json', 'default/content/settings.json']) {
    try { await fs.access(path.join(host, required)); }
    catch { throw new Error(`官方运行资源未完整取得，拒绝启动实验：${required}`); }
}
const { default: YAML } = await import(pathToFileURL(path.join(host, 'node_modules/yaml/dist/index.js')).href);

if (process.argv[2] === 'prepare') {
    for (const target of [data, configPath, statePath]) await insideLab(target);
    await fs.mkdir(data, { recursive: true });
    let config;
    try { config = YAML.parse(await fs.readFile(configPath, 'utf8')); }
    catch (error) {
        if (error.code !== 'ENOENT') throw error;
        config = YAML.parse(await fs.readFile(path.join(host, 'default/config.yaml'), 'utf8'));
        config.dataRoot = data;
        config.listen = false;
        config.browserLaunch.enabled = false;
        config.port = 18123;
        config.extensions.autoUpdate = false;
        config.extensions.models.autoDownload = false;
        config.enableDownloadableTokenizers = false;
        config.enableServerPlugins = false;
        config.enableServerPluginsAutoUpdate = false;
        config.logging.minLogLevel = 2;
        config.logging.enableAccessLog = false;
        while (!(await portAvailable(config.port))) {
            if (++config.port > 18133) throw new Error('实验端口范围已被占用；不会停止现有进程。');
        }
        await fs.writeFile(configPath, YAML.stringify(config), { flag: 'wx', mode: 0o600 });
    }
    if (config.dataRoot !== data || config.listen !== false || config.browserLaunch.enabled !== false) {
        throw new Error('现有实验配置不满足隔离约束；拒绝覆盖。');
    }
    const target = path.join(host, 'public/scripts/extensions/third-party/ai-helper');
    await insideLab(target);
    await fs.mkdir(target, { recursive: true });
    for (const name of ['manifest.json', 'index.js', 'style.css', 'sillytavern.js', 'diagnosis.js']) {
        await insideLab(path.join(target, name));
        await fs.copyFile(path.join(extension, name), path.join(target, name));
    }
    await fs.writeFile(statePath, JSON.stringify({ version: pkg.version, commit, port: config.port, data, configPath }, null, 2), { mode: 0o600 });
    console.log(`实验插件已复制到独立宿主；端口 ${config.port}，尚未启动。`);
} else if (process.argv[2] === 'start') {
    for (const target of [data, configPath, statePath, path.join(lab, 'server.log')]) await insideLab(target);
    const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
    const config = YAML.parse(await fs.readFile(configPath, 'utf8'));
    if (state.commit !== commit || state.data !== data || config.dataRoot !== data || config.listen !== false
        || config.browserLaunch.enabled !== false || config.enableServerPlugins !== false
        || config.extensions.autoUpdate !== false || config.extensions.models.autoDownload !== false
        || config.enableDownloadableTokenizers !== false
        || !Number.isInteger(state.port) || state.port < 18123 || state.port > 18133 || config.port !== state.port) {
        throw new Error('实验配置已改变或不满足隔离约束，拒绝启动。');
    }
    if (!(await portAvailable(state.port))) throw new Error('实验端口已占用，未停止任何进程。');
    const log = await fs.open(path.join(lab, 'server.log'), 'w', 0o600);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SILLYTAVERN_') && key !== 'NODE_OPTIONS'));
    const child = spawn(process.execPath, ['server.js', '--configPath', configPath, '--dataRoot', data,
        '--port', String(state.port), '--listen', 'false', '--browserLaunchEnabled', 'false'], {
        cwd: host, env, stdio: ['ignore', log.fd, log.fd],
    });
    child.on('error', error => { console.error(error.message); process.exitCode = 1; });
    console.log(`实验酒馆 PID ${child.pid}，地址 http://127.0.0.1:${state.port}；Ctrl+C 仅停止本次启动的子进程。`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
    child.on('exit', async (code, signal) => {
        await log.close();
        console.log(`实验酒馆已停止（${signal || code}）。`);
        process.exitCode = signal === 'SIGINT' || signal === 'SIGTERM' ? 0 : code ?? 1;
    });
} else {
    throw new Error('用法：node scripts/lab.mjs prepare|start');
}
