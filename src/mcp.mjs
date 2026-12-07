// 零依赖 stdio MCP Server：把 src/repo.mjs + src/tools.mjs 的只读检索能力
// 通过 MCP JSON-RPC 2.0（行分隔 JSON）暴露给 Cherry Studio / Jan 等宿主客户端。
//
// 硬约束：
// - process.stdout 只能输出合法的 JSON-RPC 消息行；所有日志写 process.stderr。
// - 只读：全部工具都走 tools.mjs 的路径穿越、符号链接、core.fsmonitor=false 与 docs-only 校验。
// - 同一进程内缓存同一 repo + ref + mode 的已解析仓库与工具箱，避免重复克隆。
//
// 验证范围：本地协议与冒烟测试已完成；宿主客户端真实 UI 尚未实测。
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { resolveRepo, buildBlobUrl } from './repo.mjs';
import { createToolbox, DEFAULT_MODE, MODES } from './tools.mjs';

export const SERVER_NAME = 'ai-helper-mcp';
export const SERVER_VERSION = '0.1.0';
// 客户端请求的版本在支持的列表里就原样确认，否则回落到最新支持版本。
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

// JSON-RPC 标准错误码。
export const JSONRPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
};

export class McpError extends Error {
  constructor(code, message, data = undefined) {
    super(message);
    this.name = 'McpError';
    this.code = code;
    this.data = data;
  }
}

const TOOL_NAMES = [
  'resolve_repo',
  'find_docs',
  'list_files',
  'search_text',
  'read_file',
  'verify_citation',
];

const REPO_SCHEMA = {
  repo: { type: 'string', description: 'GitHub 仓库根链接，或本机已检出的仓库目录' },
  ref: { type: 'string', description: '可选。tag / branch / commit；本地目录必须已检出该版本' },
};
const MODE_SCHEMA = {
  type: 'string',
  enum: MODES,
  description: `检索范围，默认 ${DEFAULT_MODE}；docs-only 只允许文档类文件`,
};

export const TOOL_DEFINITIONS = [
  {
    name: 'resolve_repo',
    description:
      '定位仓库与版本，返回固定提交 SHA、ref、ref 类型、工作区是否干净，以及按该提交拼装的 GitHub blob 基准链接。' +
      '这是只读操作：不修改目标仓库，不执行其中任何代码。',
    inputSchema: {
      type: 'object',
      properties: { ...REPO_SCHEMA },
      required: ['repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_docs',
    description:
      '查找仓库里的 README 与文档入口（docs/、用户手册、指南、CHANGELOG、安装与排障说明等）。' +
      '结果按「新手入口优先」排序：根目录 README、用户手册/指南/快速开始/FAQ/配置文档在前，更新日志与归档类在后。' +
      '文档数超过上限时返回值带 directorySummary（按前两级目录统计文档分布）。',
    inputSchema: {
      type: 'object',
      properties: {
        ...REPO_SCHEMA,
        mode: MODE_SCHEMA,
        maxResults: { type: 'integer', minimum: 1, maximum: 40, description: '最多返回多少条，默认 40' },
      },
      required: ['repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_files',
    description: '列出仓库内某个目录的文件与子目录（已过滤 .git、node_modules 等噪音）。',
    inputSchema: {
      type: 'object',
      properties: {
        ...REPO_SCHEMA,
        mode: MODE_SCHEMA,
        path: { type: 'string', description: '仓库内相对目录，默认 "." 表示仓库根' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 4, description: '递归深度，默认 2' },
        maxEntries: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回多少条，默认 200' },
      },
      required: ['repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_text',
    description:
      '在仓库内按关键字或正则搜索文本，返回文件路径、行号、该行内容与固定提交 GitHub 链接。' +
      'pattern 含 | ( ) [ ] \\s \\d \\w \\b 等正则元字符时应传 regex: true。' +
      'glob 支持一层无嵌套的花括号展开（如 "*.{md,txt}"）。' +
      '命中被 maxMatches 截断时返回值带 hitsByDir（按前两级目录统计命中分布）。' +
      '1MB～8MB 的纯文本文件照常搜索；超过 8MB 或含 NUL 字节的二进制文件一律跳过。',
    inputSchema: {
      type: 'object',
      properties: {
        ...REPO_SCHEMA,
        mode: MODE_SCHEMA,
        pattern: { type: 'string', description: '要搜索的关键字（默认按字面量）或正则表达式' },
        path: { type: 'string', description: '限定搜索范围到某个目录或文件，默认整个仓库' },
        glob: { type: 'string', description: '限定文件名，例如 "*.js"、"src/**/*.js" 或 "*.{md,txt}"' },
        regex: { type: 'boolean', description: 'pattern 是否按正则表达式解释，默认 false（字面量）' },
        caseSensitive: { type: 'boolean', description: '是否区分大小写，默认 false' },
        maxMatches: { type: 'integer', minimum: 1, maximum: 40, description: '最多返回多少条匹配，默认 40' },
      },
      required: ['repo', 'pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_file',
    description:
      '读取仓库内文本文件的指定行范围，输出带行号的内容与固定提交 GitHub 链接。docs-only 只允许文档类文件。' +
      '1MB～8MB 的大文本文件按流式逐行读取，只返回目标区间；超过 8MB 或含 NUL 字节的二进制文件一律拒绝。',
    inputSchema: {
      type: 'object',
      properties: {
        ...REPO_SCHEMA,
        mode: MODE_SCHEMA,
        path: { type: 'string', description: '仓库内相对文件路径' },
        startLine: { type: 'integer', minimum: 1, description: '起始行，默认 1' },
        endLine: { type: 'integer', minimum: 1, description: '结束行，默认读到单次行数上限' },
      },
      required: ['repo', 'path'],
      additionalProperties: false,
    },
  },
  {
    name: 'verify_citation',
    description:
      '核实一条引用：文件是否在仓库范围内、行号是否在文件行数范围内。返回 verified 与固定提交链接。' +
      'docs-only 下不允许核实源码文件。',
    inputSchema: {
      type: 'object',
      properties: {
        ...REPO_SCHEMA,
        mode: MODE_SCHEMA,
        path: { type: 'string', description: '仓库内相对文件路径' },
        startLine: { type: 'integer', minimum: 1, description: '起始行' },
        endLine: { type: 'integer', minimum: 1, description: '结束行，可省略' },
      },
      required: ['repo', 'path', 'startLine'],
      additionalProperties: false,
    },
  },
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 按声明的 inputSchema 校验参数；不合法抛 McpError(INVALID_PARAMS)。 */
export function validateArgs(toolName, schema, args) {
  if (!isPlainObject(args)) {
    throw new McpError(JSONRPC_ERRORS.INVALID_PARAMS, `工具 ${toolName} 的参数必须是对象`);
  }
  const properties = schema.properties ?? {};
  const required = schema.required ?? [];
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(properties, key)) {
      throw new McpError(JSONRPC_ERRORS.INVALID_PARAMS, `工具 ${toolName} 不接受参数 ${key}`);
    }
  }
  for (const key of required) {
    if (args[key] === undefined || args[key] === null) {
      throw new McpError(JSONRPC_ERRORS.INVALID_PARAMS, `工具 ${toolName} 缺少必填参数 ${key}`);
    }
  }
  const out = {};
  for (const [key, spec] of Object.entries(properties)) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (spec.type === 'string') {
      if (typeof value !== 'string') {
        throw new McpError(JSONRPC_ERRORS.INVALID_PARAMS, `参数 ${key} 必须是字符串`);
      }
      if (value.length > 500) {
        throw new McpError(JSONRPC_ERRORS.INVALID_PARAMS, `参数 ${key} 超过 500 字符`);
      }
      if (spec.enum && !spec.enum.includes(value)) {
        throw new McpError(JSONRPC_ERRORS.INVALID_PARAMS, `参数 ${key} 只能是 ${spec.enum.join(' 或 ')}`);
      }
    } else if (spec.type === 'integer') {
      if (!Number.isInteger(value)) {
        throw new McpError(JSONRPC_ERRORS.INVALID_PARAMS, `参数 ${key} 必须是整数`);
      }
      if (spec.minimum !== undefined && value < spec.minimum) {
        throw new McpError(JSONRPC_ERRORS.INVALID_PARAMS, `参数 ${key} 不能小于 ${spec.minimum}`);
      }
      if (spec.maximum !== undefined && value > spec.maximum) {
        throw new McpError(JSONRPC_ERRORS.INVALID_PARAMS, `参数 ${key} 不能大于 ${spec.maximum}`);
      }
    } else if (spec.type === 'boolean') {
      if (typeof value !== 'boolean') {
        throw new McpError(JSONRPC_ERRORS.INVALID_PARAMS, `参数 ${key} 必须是布尔值`);
      }
    }
    out[key] = value;
  }
  return out;
}

/** 给每条匹配补上按固定提交拼装的 GitHub 链接（本地仓库没有 webUrl 时为 null）。 */
function withUrls(repoInfo, matches) {
  return (matches ?? []).map((match) => ({
    ...match,
    url: buildBlobUrl(repoInfo, match.path, match.line, match.line),
  }));
}

/**
 * 创建 MCP server 的核心逻辑（与 stdio 解耦，便于单元测试）。
 * @param {object} [options]
 * @param {(message: object) => void} [options.send] 发送一条 JSON-RPC 消息
 * @param {(text: string) => void} [options.log] 写日志（必须走 stderr）
 * @param {string} [options.cwd]
 * @param {string|null} [options.cacheDir] 克隆缓存目录，默认 <cwd>/.local/repos
 * @param {Function} [options.resolveRepoImpl]
 * @param {Function} [options.createToolboxImpl]
 * @param {number} [options.maxCachedRepos]
 */
export function createMcpServer({
  send = () => {},
  log = (text) => process.stderr.write(`${text}\n`),
  cwd = process.cwd(),
  cacheDir = null,
  resolveRepoImpl = resolveRepo,
  createToolboxImpl = createToolbox,
  maxCachedRepos = 8,
} = {}) {
  // repo + ref + mode → { repoInfo, toolbox }；同一进程内复用，避免重复克隆。
  const cache = new Map();

  function cacheKey(repo, ref, mode) {
    return `${JSON.stringify([repo, ref ?? null, mode])}`;
  }

  function remember(key, value) {
    cache.set(key, value);
    while (cache.size > maxCachedRepos) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
    return value;
  }

  async function getRepo(repo, ref) {
    const key = cacheKey(repo, ref, 'resolve');
    if (cache.has(key)) return cache.get(key).repoInfo;
    const repoInfo = await resolveRepoImpl({
      repo,
      ref: ref ?? null,
      cacheDir: cacheDir ?? path.join(cwd, '.local', 'repos'),
      cwd,
    });
    remember(key, { repoInfo, toolbox: null });
    return repoInfo;
  }

  async function getToolbox(repo, ref, mode) {
    const key = cacheKey(repo, ref, mode);
    if (cache.has(key) && cache.get(key).toolbox) return cache.get(key);
    const repoInfo = await getRepo(repo, ref);
    const toolbox = createToolboxImpl({ root: repoInfo.root, mode });
    return remember(key, { repoInfo, toolbox });
  }

  function repoSummary(repoInfo) {
    return {
      kind: repoInfo.kind,
      display: repoInfo.display,
      commit: repoInfo.commit ?? null,
      ref: repoInfo.refRequested ?? null,
      refKind: repoInfo.refKind ?? null,
      tagAtHead: repoInfo.tagAtHead ?? null,
      dirty: repoInfo.dirty ?? null,
      webUrl: repoInfo.webUrl ?? null,
      notes: repoInfo.notes ?? [],
    };
  }

  async function callTool(name, args) {
    const definition = TOOL_DEFINITIONS.find((item) => item.name === name);
    if (!definition) {
      throw new McpError(JSONRPC_ERRORS.INVALID_PARAMS, `未知工具：${name}`);
    }
    const validated = validateArgs(name, definition.inputSchema, args);
    const { repo, ref = null, mode = DEFAULT_MODE } = validated;

    if (name === 'resolve_repo') {
      const repoInfo = await getRepo(repo, ref);
      const baseUrl = repoInfo.webUrl && repoInfo.commit ? `${repoInfo.webUrl}/blob/${repoInfo.commit}/` : null;
      return {
        ...repoSummary(repoInfo),
        // 固定提交基准链接：后续每个文件链接都在它后面接 <path>#L<行号>。
        blobBaseUrl: baseUrl,
      };
    }

    const { repoInfo, toolbox } = await getToolbox(repo, ref, mode);
    const base = {
      repo: repoSummary(repoInfo),
      mode: toolbox.mode,
    };

    switch (name) {
      case 'find_docs': {
        const result = await toolbox.call('find_docs', { maxResults: validated.maxResults });
        return { ...base, ...result };
      }
      case 'list_files': {
        const result = await toolbox.call('list_files', {
          path: validated.path ?? '.',
          depth: validated.maxDepth ?? 2,
          maxEntries: validated.maxEntries,
        });
        return { ...base, ...result };
      }
      case 'search_text': {
        const result = await toolbox.call('search_text', {
          pattern: validated.pattern,
          path: validated.path ?? '.',
          glob: validated.glob ?? null,
          regex: validated.regex ?? false,
          caseSensitive: validated.caseSensitive ?? false,
          maxMatches: validated.maxMatches,
        });
        // 触发正则回退时把 fallbackUsed / fallbackNote 一起带出，宿主侧能看到「为什么 0 条」。
        return {
          ...base,
          ...result,
          matches: withUrls(repoInfo, result.matches),
        };
      }
      case 'read_file': {
        const result = await toolbox.call('read_file', {
          path: validated.path,
          startLine: validated.startLine ?? 1,
          endLine: validated.endLine ?? null,
        });
        return {
          ...base,
          ...result,
          url: buildBlobUrl(repoInfo, result.path, result.startLine, result.endLine),
        };
      }
      case 'verify_citation': {
        const check = await toolbox.verifyCitation(validated.path, validated.startLine, validated.endLine ?? null);
        const rel = check.rel ?? validated.path;
        return {
          ...base,
          verified: check.ok,
          path: rel,
          startLine: validated.startLine,
          endLine: validated.endLine ?? null,
          totalLines: check.totalLines ?? null,
          reason: check.reason ?? null,
          message: check.message ?? null,
          url: check.ok ? buildBlobUrl(repoInfo, rel, validated.startLine, validated.endLine ?? null) : null,
        };
      }
      default:
        throw new McpError(JSONRPC_ERRORS.METHOD_NOT_FOUND, `未实现的工具：${name}`);
    }
  }

  function negotiateProtocolVersion(requested) {
    if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) return requested;
    return LATEST_PROTOCOL_VERSION;
  }

  /**
   * 处理一条 JSON-RPC 消息。
   * @returns {Promise<object|null>} 需要回响应时返回响应对象；通知返回 null。
   */
  async function handleMessage(message) {
    if (!isPlainObject(message) || message.jsonrpc !== '2.0') {
      return {
        jsonrpc: '2.0',
        id: isPlainObject(message) && 'id' in message ? message.id : null,
        error: { code: JSONRPC_ERRORS.INVALID_REQUEST, message: '不是合法的 JSON-RPC 2.0 请求' },
      };
    }
    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;

    switch (method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          },
        };
      case 'notifications/initialized':
      case 'initialized':
        // 通知：不回响应。
        return null;
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } };
      case 'tools/call': {
        const toolName = params?.name;
        if (typeof toolName !== 'string' || !TOOL_NAMES.includes(toolName)) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: JSONRPC_ERRORS.INVALID_PARAMS, message: `未知工具：${toolName ?? '(未提供)'}` },
          };
        }
        const progressToken = params?._meta?.progressToken;
        const sendProgress = (progress, total = undefined, message_ = undefined) => {
          if (progressToken === undefined || progressToken === null) return;
          send({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: {
              progressToken,
              progress,
              ...(total === undefined ? {} : { total }),
              ...(message_ === undefined ? {} : { message: message_ }),
            },
          });
        };

        try {
          sendProgress(0, 1, `开始：${toolName}`);
          const result = await callTool(toolName, params?.arguments ?? {});
          sendProgress(1, 1, `完成：${toolName}`);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
              isError: false,
            },
          };
        } catch (err) {
          if (err instanceof McpError) {
            // 参数错误属于协议层错误：走 JSON-RPC error。
            if (err.code === JSONRPC_ERRORS.INVALID_PARAMS) {
              return { jsonrpc: '2.0', id, error: { code: err.code, message: err.message } };
            }
          }
          // 工具执行失败（仓库不存在、路径越界、docs-only 违规等）按 MCP 约定返回 isError，
          // 让模型能读到真实原因后决定下一步，而不是整轮协议失败。
          const code = err.code ?? 'TOOL_FAILED';
          const text = JSON.stringify(
            { ok: false, error: { code, message: err.message, ...(err.details ? { details: err.details } : {}) } },
            null,
            2,
          );
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text }], isError: true },
          };
        }
      }
      default:
        if (isNotification) return null; // 未知通知静默忽略。
        return {
          jsonrpc: '2.0',
          id,
          error: { code: JSONRPC_ERRORS.METHOD_NOT_FOUND, message: `未知方法：${method ?? '(未提供)'}` },
        };
    }
  }

  /**
   * 处理一行输入。解析失败返回 -32700；进程不会因一条坏行而退出。
   * @returns {Promise<object|null>}
   */
  async function handleLine(line) {
    if (typeof line !== 'string' || line.trim() === '') return null;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log(`无法解析输入行（已忽略）：${line.slice(0, 120)}`);
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: JSONRPC_ERRORS.PARSE_ERROR, message: '输入不是合法 JSON' },
      };
    }
    try {
      return await handleMessage(message);
    } catch (err) {
      log(`处理消息时出错：${err.stack ?? err.message}`);
      return {
        jsonrpc: '2.0',
        id: isPlainObject(message) && 'id' in message ? message.id : null,
        error: { code: JSONRPC_ERRORS.INTERNAL_ERROR, message: err.message },
      };
    }
  }

  return { handleMessage, handleLine, callTool, TOOL_DEFINITIONS, cache };
}

/** 启动 stdio 服务：stdin 行 → handleLine → stdout 行。 */
export function startStdioServer({ input = process.stdin, output = process.stdout, ...options } = {}) {
  const write = (message) => {
    if (message === null || message === undefined) return;
    output.write(`${JSON.stringify(message)}\n`);
  };
  const server = createMcpServer({ send: write, log: (text) => process.stderr.write(`${text}\n`), ...options });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  // 逐行串行处理：保证响应顺序与请求顺序一致。
  let queue = Promise.resolve();
  rl.on('line', (line) => {
    queue = queue.then(async () => {
      const response = await server.handleLine(line);
      write(response);
    });
  });
  rl.on('close', () => {
    queue.then(() => {
      output.end();
    });
  });
  return { server, rl };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  process.stderr.write(
    `${SERVER_NAME} ${SERVER_VERSION} 已启动（stdio）。` +
      `支持协议版本：${SUPPORTED_PROTOCOL_VERSIONS.join(' / ')}；工具：${TOOL_NAMES.join('、')}。\n`,
  );
  startStdioServer();
}
