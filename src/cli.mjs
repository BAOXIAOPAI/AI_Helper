#!/usr/bin/env node
// CLI 入口：node src/cli.mjs ask --repo <url-or-local-path> [--ref <ref>] [--mode ...] [--save] --question "<问题>"
import { pathToFileURL } from 'node:url';
import { loadDotEnv, readConfig, describeConfig, askQuestion, saveFailedRun } from './qa.mjs';
import { DEFAULT_MODE, MODES } from './tools.mjs';

const USAGE = `AI Helper 源码问答原型（验证阶段，只读）

用法：
  node src/cli.mjs ask --repo <GitHub 仓库链接或本地目录> [--ref <tag|branch|commit>] \\
      [--mode docs-and-source|docs-only] [--save] --question "<问题>"
  node src/cli.mjs config
  node src/cli.mjs --help

选项：
  --repo <值>       必填。https://github.com/<owner>/<repo>（可选 .git），或本地仓库目录
  --ref <值>        可选。tag / branch / commit；本地目录必须已检出该版本
  --mode <值>       默认 ${DEFAULT_MODE}；${MODES.join(' | ')}
  --question <值>   必填。用大白话描述问题
  --save            可选。把本次问答与引用归档到 .local/qa-runs/<时间戳>.json
  --max-rounds <n>  可选。工具循环轮数上限（不填时按模式取默认：docs-and-source 20、docs-only 12；
                     AI_HELPER_MAX_ROUNDS 优先于按模式默认值）
  --json            可选。输出 JSON 而不是文本
  --help            显示本说明

环境变量（参考 .env.example）：
  AI_HELPER_API_BASE / OPENAI_BASE_URL   OpenAI 兼容接口地址
  AI_HELPER_API_KEY  / OPENAI_API_KEY    接口密钥
  AI_HELPER_MODEL    / OPENAI_MODEL      模型名
  AI_HELPER_MAX_ROUNDS / AI_HELPER_TIMEOUT_MS  可选覆盖

本原型只读：只列目录、读文件、在仓库内搜索文本；不写入目标仓库，不执行其中任何代码。
`;

class CliError extends Error {
  constructor(message, code = 'CLI_USAGE') {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}

const FLAGS_WITH_VALUE = new Set(['--repo', '--ref', '--mode', '--question', '--max-rounds']);
const BOOLEAN_FLAGS = new Set(['--save', '--json', '--help', '-h']);

export function parseArgs(argv) {
  const options = { save: false, json: false, help: false };
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (BOOLEAN_FLAGS.has(arg)) {
      const key = arg.replace(/^--/, '');
      options[key] = true;
      continue;
    }
    if (FLAGS_WITH_VALUE.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new CliError(`${arg} 需要一个值`);
      }
      options[arg.slice(2)] = value;
      i += 1;
      continue;
    }
    const inline = /^(--[a-z-]+)=(.*)$/.exec(arg);
    if (inline) {
      if (!FLAGS_WITH_VALUE.has(inline[1]) && !BOOLEAN_FLAGS.has(inline[1])) {
        throw new CliError(`未知选项：${inline[1]}`);
      }
      if (BOOLEAN_FLAGS.has(inline[1])) {
        if (inline[2] !== 'true' && inline[2] !== 'false') {
          throw new CliError(`${inline[1]} 不接受取值`);
        }
        options[inline[1].slice(2)] = inline[2] === 'true';
      } else {
        options[inline[1].slice(2)] = inline[2];
      }
      continue;
    }
    if (arg.startsWith('-')) throw new CliError(`未知选项：${arg}`);
    positionals.push(arg);
  }
  return { options, positionals };
}

function formatRepoLine(result) {
  const parts = [`仓库：${result.repo.display}`];
  if (result.repo.refRequested) {
    parts.push(`ref：${result.repo.refRequested}（${result.repo.refKind}）`);
  } else {
    parts.push('ref：未指定（默认分支最新提交）');
  }
  if (result.repo.commit) parts.push(`提交：${result.repo.commit}`);
  parts.push(`模式：${result.mode}`);
  return parts.join(' · ');
}

function formatAnswer(result) {
  const lines = [];
  lines.push(formatRepoLine(result));
  lines.push(`轮数：${result.rounds} · 工具调用：${result.toolUsage.toolCalls} 次 · 模型：${result.model}`);
  for (const note of result.repo.notes ?? []) lines.push(`注意：${note}`);
  lines.push('');
  if (result.structured) {
    for (const section of result.sections) {
      lines.push(`## ${section.index}. ${section.title}`);
      lines.push(section.body);
      lines.push('');
    }
  } else {
    lines.push(result.answer);
    lines.push('');
  }
  if (result.citations.length > 0) {
    lines.push('已核实的引用：');
    for (const citation of result.citations) {
      const range =
        citation.startLine === null
          ? ''
          : `:${citation.startLine}${citation.endLine ? `-${citation.endLine}` : ''}`;
      const link = citation.url ? `  ${citation.url}` : '';
      lines.push(`- ${citation.path}${range}${link}`);
    }
    lines.push('');
  }
  if (result.unverifiedCitations.length > 0) {
    lines.push('无法核实的引用（未生成链接）：');
    for (const item of result.unverifiedCitations) {
      const range = item.startLine === null ? '' : `:${item.startLine}`;
      lines.push(`- ${item.path}${range} — ${item.reason}：${item.message}`);
    }
    lines.push('');
  }
  for (const warning of result.warnings) lines.push(`警告：${warning}`);
  if (result.savedTo) lines.push(`已归档：${result.savedTo}`);
  return lines.join('\n');
}

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    stderr.write(`${err.message}\n\n${USAGE}`);
    return 2;
  }
  const { options, positionals } = parsed;
  const command = positionals[0] ?? 'ask';

  if (options.help || command === 'help') {
    stdout.write(USAGE);
    return 0;
  }
  if (command === 'config') {
    loadDotEnv();
    stdout.write(`${JSON.stringify(describeConfig(readConfig()), null, 2)}\n`);
    return 0;
  }
  if (command !== 'ask') {
    stderr.write(`未知子命令：${command}\n\n${USAGE}`);
    return 2;
  }

  const repo = options.repo;
  const question = options.question;
  if (!repo) {
    stderr.write(`缺少 --repo\n\n${USAGE}`);
    return 2;
  }
  if (!question || !question.trim()) {
    stderr.write(`缺少 --question\n\n${USAGE}`);
    return 2;
  }
  const mode = options.mode ?? DEFAULT_MODE;
  if (!MODES.includes(mode)) {
    stderr.write(`--mode 只能是 ${MODES.join(' 或 ')}，收到：${mode}\n`);
    return 2;
  }
  let maxRounds;
  if (options['max-rounds'] !== undefined) {
    maxRounds = Number(options['max-rounds']);
    if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 40) {
      stderr.write(`--max-rounds 必须是 1～40 的整数，收到：${options['max-rounds']}\n`);
      return 2;
    }
  }

  loadDotEnv();
  const config = readConfig();
  try {
    const result = await askQuestion({
      repo,
      ref: options.ref ?? null,
      mode,
      question,
      config,
      maxRounds,
      save: Boolean(options.save),
      onEvent: options.json
        ? null
        : (event) => {
            if (event.type === 'tool') {
              stderr.write(`[第 ${event.round} 轮] ${event.tool} ${JSON.stringify(event.args)}\n`);
            }
          },
    });
    if (options.json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      stdout.write(`${formatAnswer(result)}\n`);
    }
    return 0;
  } catch (err) {
    const code = err.code ?? 'ERROR';
    stderr.write(`失败（${code}）：${err.message}\n`);
    if (err.details?.trace) {
      stderr.write(`已执行的工具调用：${err.details.trace.length} 次\n`);
    }
    // --save 的承诺是「把本次问答归档」：失败也是一次问答，且往往最需要复盘。
    // 归档失败不应该盖掉原始错误，所以这里单独兜住。
    if (options.save) {
      try {
        const savedTo = saveFailedRun(err, { question, mode, model: config?.model ?? null });
        stderr.write(`失败记录已归档：${savedTo}\n`);
      } catch (saveErr) {
        stderr.write(`失败记录归档失败：${saveErr.message}\n`);
      }
    }
    return 1;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`失败（${err.code ?? 'ERROR'}）：${err.message}\n`);
      process.exitCode = 1;
    },
  );
}
