import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const lab = fileURLToPath(new URL('../../../.local/lab/', import.meta.url));
if (await fs.realpath(lab) !== path.resolve(lab)) throw new Error('实验路径不能包含符号链接。');
const profile = path.join(lab, 'browser-manual');
await fs.mkdir(profile, { recursive: true });
if (await fs.realpath(profile) !== profile) throw new Error('浏览器配置目录不能包含符号链接。');
const { port } = JSON.parse(await fs.readFile(path.join(lab, 'instance.json'), 'utf8'));
if (!Number.isInteger(port) || port < 18123 || port > 18133) throw new Error('无效实验端口。');
const context = await chromium.launchPersistentContext(profile, { headless: false, viewport: { width: 1320, height: 900 } });
const page = context.pages()[0] || await context.newPage();
await page.goto(`http://127.0.0.1:${port}`);
console.log('已打开专用实验浏览器。API 地址和密钥请只在酒馆原生连接设置中填写；此脚本不读取输入内容。');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => context.close());
