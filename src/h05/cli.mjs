#!/usr/bin/env node
// H05 实验命令行（通用）：
//   node src/h05/cli.mjs isolate      --source <实现文件> --config <隔离配置.json> --out <目录>
//   node src/h05/cli.mjs isolate-html --source <HTML 文件> [--config <隔离配置.json>] --out <目录>
//   node src/h05/cli.mjs run          --config <隔离配置.json> --samples <样本.json> --out <目录> [--only ID,ID] [--force]
//   node src/h05/cli.mjs stats        --audit <audit.json> --runs <目录>
//   node src/h05/cli.mjs verify       --config <隔离配置.json> --runs <目录>
// 所有路径都指向仓库外（.local/）的文件；本命令只读上游源码，不执行其中任何代码。
import fs from 'node:fs';
import path from 'node:path';
import { H05Error } from './errors.mjs';
import { loadJsonFile, normalizeSamples } from './config.mjs';
import { isolateHtml, isolateText, readIsolated, verifyEvidence, writeIsolated } from './isolate.mjs';
import { DEFAULT_RUN_OPTIONS, loadDotEnv, runSamples, verifyEvidenceRefs } from './run.mjs';
import { normalizeAudit, renderSummaryMarkdown, summarize } from './stats.mjs';
import { readConfig } from '../qa.mjs';

const USAGE = `H05 源码知识生成对照实验工具

用法：
  node src/h05/cli.mjs isolate      --source <文件> --config <隔离配置.json> --out <目录>
  node src/h05/cli.mjs isolate-html --source <HTML 文件> [--config <隔离配置.json>] --out <目录>
  node src/h05/cli.mjs run          --config <隔离配置.json> --samples <样本.json> --out <目录> [--only ID,ID] [--force]
  node src/h05/cli.mjs stats        --audit <audit.json> --runs <目录>
  node src/h05/cli.mjs verify       --config <隔离配置.json> --runs <目录>
  node src/h05/cli.mjs --help

选项：
  --source <值>    isolate / isolate-html：上游实现文件或 HTML 模板路径（只读）
  --config <值>    隔离配置 JSON：{ source, exclude, excludeSectionPatterns, ... }
  --samples <值>   样本清单 JSON：{ fields: [...], troubleshooting: [...], uiActions: [...], configIo: [...] }
  --out <值>       输出目录（隔离输入或模型原始输出）
  --runs <值>      模型原始输出目录
  --audit <值>     人工核对记录 JSON
  --only <值>      只跑这些样本 id（逗号分隔）
  --force          覆盖已存在的原始输出（默认跳过，便于中断后续跑）
`;

const FLAGS_WITH_VALUE = new Set(['--source', '--config', '--samples', '--out', '--runs', '--audit', '--only']);

export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--force') {
      options.force = true;
      continue;
    }
    if (FLAGS_WITH_VALUE.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new H05Error('CLI_USAGE', `${arg} 缺少取值`);
      }
      options[arg.slice(2)] = value;
      i += 1;
      continue;
    }
    throw new H05Error('CLI_USAGE', `未知参数：${arg}`);
  }
  return options;
}

function requireOption(options, name) {
  const value = options[name];
  if (typeof value !== 'string' || !value) throw new H05Error('CLI_USAGE', `缺少 --${name}`);
  return value;
}

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    stdout.write(USAGE);
    return 0;
  }
  const options = parseArgs(rest);

  if (command === 'isolate') {
    const sourcePath = path.resolve(requireOption(options, 'source'));
    const config = loadJsonFile(requireOption(options, 'config'), '隔离配置');
    config.source = config.source ?? path.basename(sourcePath);
    const text = fs.readFileSync(sourcePath, 'utf8');
    const isolated = isolateText(text, config);
    const { textPath, jsonPath } = writeIsolated(isolated, path.resolve(requireOption(options, 'out')));
    stdout.write(
      [
        `隔离完成：总 ${isolated.totalLines} 行，保留 ${isolated.lines.length} 行，剥离整行注释 ${isolated.manifest.strippedComments} 行，剔除 ${isolated.manifest.excludedLines} 行`,
        `含中文指引字面量的存疑行：${isolated.manifest.flaggedGuidanceLines} 行`,
        `文本：${textPath}`,
        `JSON：${jsonPath}`,
        '',
      ].join('\n'),
    );
    return 0;
  }

  if (command === 'isolate-html') {
    const sourcePath = path.resolve(requireOption(options, 'source'));
    const raw = options.config ? loadJsonFile(options.config, '隔离配置') : {};
    // HTML 隔离不需要 JS 侧的剔除范围；带过来的字段一律忽略，避免误用。
    const config = {
      stripComments: raw.stripComments,
      stripAttributes: raw.stripAttributes,
      keepAttributePatterns: raw.keepAttributePatterns,
      stripClassPatterns: raw.stripClassPatterns,
      flagGuidanceText: raw.flagGuidanceText,
      guidanceMinCjk: raw.guidanceMinCjk,
      maxLineLength: raw.maxLineLength,
    };
    for (const key of Object.keys(config)) {
      if (config[key] === undefined) delete config[key];
    }
    config.source = path.basename(sourcePath);
    const text = fs.readFileSync(sourcePath, 'utf8');
    const isolated = isolateHtml(text, config);
    const { textPath, jsonPath } = writeIsolated(isolated, path.resolve(requireOption(options, 'out')));
    stdout.write(
      [
        `HTML 隔离完成：总 ${isolated.totalLines} 行，保留 ${isolated.lines.length} 行，剥离注释 ${isolated.manifest.strippedComments} 段，剥离属性 ${isolated.manifest.strippedAttributeCount} 个，剥离帮助文本元素 ${isolated.manifest.strippedElementCount} 个`,
        `含中文指引文本的存疑行：${isolated.manifest.flaggedGuidanceLines} 行`,
        `文本：${textPath}`,
        `JSON：${jsonPath}`,
        '',
      ].join('\n'),
    );
    return 0;
  }

  if (command === 'run') {
    const config = loadJsonFile(requireOption(options, 'config'), '隔离配置');
    const samples = normalizeSamples(loadJsonFile(requireOption(options, 'samples'), '样本清单'));
    const outDir = path.resolve(requireOption(options, 'out'));
    const isolated = readIsolated(outDir, config.source);
    // 界面控件来源：样本用 htmlSources 按名字引用；来源名就是隔离时用的文件名。
    const htmlIsolated = {};
    for (const group of ['uiActions', 'configIo', 'fields', 'troubleshooting']) {
      for (const sample of samples[group] ?? []) {
        for (const name of sample.htmlSources ?? []) {
          if (htmlIsolated[name]) continue;
          htmlIsolated[name] = readIsolated(outDir, name);
        }
      }
    }
    loadDotEnv();
    const modelConfig = readConfig(process.env);
    const only = options.only ? options.only.split(',').map((id) => id.trim()).filter(Boolean) : null;
    const results = await runSamples({
      samples,
      isolated,
      htmlIsolated,
      config: modelConfig,
      outDir,
      only,
      force: options.force === true,
      options: DEFAULT_RUN_OPTIONS,
      onEvent: (event) => {
        if (event.type === 'done') {
          const status = event.error ? `失败(${event.error})` : event.parsed ? '完成' : '完成但未解析出 JSON';
          stderr.write(`[h05] ${event.id} ${status}${event.truncated ? '（输出被 max_tokens 截断）' : ''}\n`);
        } else {
          stderr.write(`[h05] ${event.id} 已存在，跳过\n`);
        }
      },
    });
    const failed = results.filter((item) => item.error);
    stdout.write(`共 ${results.length} 个样本，失败 ${failed.length} 个，跳过 ${results.filter((item) => item.skipped).length} 个\n`);
    return failed.length > 0 ? 1 : 0;
  }

  if (command === 'stats') {
    const audit = normalizeAudit(loadJsonFile(requireOption(options, 'audit'), '核对记录'));
    const summary = summarize({ audit, runsDir: path.resolve(requireOption(options, 'runs')) });
    stdout.write(`${renderSummaryMarkdown(summary)}\n`);
    return 0;
  }

  if (command === 'verify') {
    const config = loadJsonFile(requireOption(options, 'config'), '隔离配置');
    const runsDir = path.resolve(requireOption(options, 'runs'));
    const isolated = readIsolated(runsDir, config.source);
    // 记录里带 htmlBlocks 时，界面控件引用按各自来源核实；否则只核实实现文件引用。
    const htmlCache = new Map();
    const loadHtml = (name) => {
      if (!htmlCache.has(name)) htmlCache.set(name, readIsolated(runsDir, name));
      return htmlCache.get(name);
    };
    const files = fs.readdirSync(runsDir).filter((name) => name.endsWith('.json') && !name.includes('.isolated.'));
    let valid = 0;
    let invalid = 0;
    for (const name of files.sort()) {
      const record = JSON.parse(fs.readFileSync(path.join(runsDir, name), 'utf8'));
      const refs = record.evidenceRefs ?? [];
      const plainRefs = refs.filter((ref) => !/^[^#\s]+#L/.test(ref));
      // 记录里带 shownLines 时，同时核实引用是否真的给模型看过；老记录没有该字段，就只按隔离输入核实。
      let check = verifyEvidence(isolated, plainRefs, { shown: record.shownLines ?? null });
      // 只要这次给模型看过界面控件片段，就按来源核实全部引用：
      // 裸 `L<行号>` 可能指控件而不是实现文件，只按实现文件核实会把「来源没写」误报成 STRIPPED。
      if (Object.keys(record.shownHtmlLines ?? {}).length > 0) {
        // 每个来源都要带完整隔离对象：靠它的 strippedRanges / shown 精确分辨
        // 「来源没写」与「引用了被剥离的作者解释」。
        const blocks = Object.keys(record.shownHtmlLines).map((source) => {
          try {
            const html = loadHtml(source);
            const shown = new Set(record.shownHtmlLines[source]);
            return { source, isolated: html, lines: html.lines.filter((line) => shown.has(line.n)) };
          } catch {
            return {
              source,
              lines: [],
              isolated: { lines: [], totalLines: 0, manifest: { excludedRanges: [], strippedRanges: [] } },
            };
          }
        });
        check = verifyEvidenceRefs({ refs, isolated, htmlBlocks: blocks, shown: record.shownLines ?? null });
      }
      valid += check.valid.length;
      invalid += check.invalid.length;
      for (const item of check.invalid) stdout.write(`${record.id} 不通过 ${item.ref} ${item.reason}\n`);
    }
    stdout.write(`证据行号：通过 ${valid} 条，不通过 ${invalid} 条\n`);
    return 0;
  }

  throw new H05Error('CLI_USAGE', `未知子命令：${command}`);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (invokedDirectly) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`[h05] ${err.code ?? 'ERROR'}：${err.message}\n`);
      process.exitCode = 1;
    },
  );
}
