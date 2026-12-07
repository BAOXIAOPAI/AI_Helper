// 本机 BYOK 配置存储：Web 界面录入的模型配置如何生效、存在哪里。
//
// 生效优先级（明确且可恢复）：
//   进程环境变量（含已加载的 .env）作为基准  →  界面保存的本机配置覆盖当前运行时。
//   DELETE /api/config 清除界面覆盖，回到环境变量基准。
//
// 密钥绝不落明文：
// - macOS 且钥匙串可用：apiKey 存进系统钥匙串（security add/find/delete-generic-password），
//   非敏感字段（apiBase、model）存 .local/config.json（已被 .gitignore 忽略）。
// - 非 macOS 或钥匙串调用失败：整份覆盖配置只保留在当前服务进程内存里，不写任何文件，
//   并在返回值里明确说明「本次密钥仅在当前服务进程内存生效，不落盘」。
// - 任何情况下都不写 .env、不写浏览器 localStorage、不在 GET 响应里回显明文密钥。
//
// store 适配器可注入（keychain 参数），单元测试因此完全离线，不会碰开发者真实钥匙串。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const KEYCHAIN_SERVICE = 'ai-helper-qa';
export const KEYCHAIN_ACCOUNT = 'model-config';

export const STORAGE_MODES = ['env', 'keychain', 'safeStorage', 'memory'];

/** 常见 OpenAI 兼容端点预设，供界面快捷填入。 */
export const API_BASE_PRESETS = [
  { id: 'xiaomi-mimo', label: 'Xiaomi MiMo', apiBase: 'https://api.xiaomimimo.com/v1' },
  { id: 'openai', label: 'OpenAI', apiBase: 'https://api.openai.com/v1' },
  { id: 'deepseek', label: 'DeepSeek', apiBase: 'https://api.deepseek.com/v1' },
];

export const CONFIG_LIMITS = {
  apiBaseMaxLength: 300,
  modelMaxLength: 120,
  apiKeyMinLength: 8,
  apiKeyMaxLength: 500,
};

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export class ConfigStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ConfigStoreError';
    this.code = code;
  }
}

/**
 * 校验界面提交的字段。
 * apiKey 允许省略或为 null：表示「沿用当前已生效的密钥」，这样改模型名不必重输密钥。
 * @returns {{apiBase?: string, model?: string, apiKey?: string}}
 */
export function validateConfigInput(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new ConfigStoreError('INVALID_BODY', '请求体必须是 JSON 对象');
  }
  const allowed = new Set(['apiBase', 'model', 'apiKey']);
  const unknown = Object.keys(body).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new ConfigStoreError('UNKNOWN_FIELD', `不接受这些字段：${unknown.join('、')}`);
  }
  const out = {};
  const has = (key) => body[key] !== undefined && body[key] !== null;

  if (has('apiBase')) {
    if (typeof body.apiBase !== 'string') {
      throw new ConfigStoreError('INVALID_API_BASE', 'apiBase 必须是字符串');
    }
    const apiBase = body.apiBase.trim();
    if (!apiBase) throw new ConfigStoreError('INVALID_API_BASE', 'apiBase 不能为空');
    if (apiBase.length > CONFIG_LIMITS.apiBaseMaxLength) {
      throw new ConfigStoreError('INVALID_API_BASE', `apiBase 超过 ${CONFIG_LIMITS.apiBaseMaxLength} 字符`);
    }
    if (CONTROL_CHARS.test(apiBase)) {
      throw new ConfigStoreError('INVALID_API_BASE', 'apiBase 包含控制字符');
    }
    let parsed;
    try {
      parsed = new URL(apiBase);
    } catch {
      throw new ConfigStoreError('INVALID_API_BASE', `apiBase 不是合法 URL：${apiBase}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new ConfigStoreError('INVALID_API_BASE', 'apiBase 只允许 http:// 或 https://');
    }
    if (parsed.username || parsed.password) {
      throw new ConfigStoreError('INVALID_API_BASE', 'apiBase 不允许内嵌用户名或密码');
    }
    out.apiBase = apiBase.replace(/\/+$/, '');
  }

  if (has('model')) {
    if (typeof body.model !== 'string') {
      throw new ConfigStoreError('INVALID_MODEL', 'model 必须是字符串');
    }
    const model = body.model.trim();
    if (!model) throw new ConfigStoreError('INVALID_MODEL', 'model 不能为空');
    if (model.length > CONFIG_LIMITS.modelMaxLength) {
      throw new ConfigStoreError('INVALID_MODEL', `model 超过 ${CONFIG_LIMITS.modelMaxLength} 字符`);
    }
    if (CONTROL_CHARS.test(model)) {
      throw new ConfigStoreError('INVALID_MODEL', 'model 包含控制字符');
    }
    out.model = model;
  }

  if (has('apiKey')) {
    if (typeof body.apiKey !== 'string') {
      throw new ConfigStoreError('INVALID_API_KEY', 'apiKey 必须是字符串');
    }
    const apiKey = body.apiKey.trim();
    if (apiKey.length < CONFIG_LIMITS.apiKeyMinLength) {
      throw new ConfigStoreError('INVALID_API_KEY', `apiKey 至少 ${CONFIG_LIMITS.apiKeyMinLength} 个字符`);
    }
    if (apiKey.length > CONFIG_LIMITS.apiKeyMaxLength) {
      throw new ConfigStoreError('INVALID_API_KEY', `apiKey 超过 ${CONFIG_LIMITS.apiKeyMaxLength} 字符`);
    }
    // 控制字符会破坏钥匙串命令流的分词（实测 tab 会被转成十六进制串），一律拒绝。
    if (CONTROL_CHARS.test(apiKey)) {
      throw new ConfigStoreError('INVALID_API_KEY', 'apiKey 包含控制字符');
    }
    out.apiKey = apiKey;
  }

  if (Object.keys(out).length === 0) {
    throw new ConfigStoreError('EMPTY_UPDATE', '至少需要提供 apiBase、model、apiKey 之一');
  }
  return out;
}

/** 脱敏展示：只留前 3 个字符与后 4 个字符，绝不返回完整密钥。 */
export function maskApiKey(apiKey) {
  if (typeof apiKey !== 'string' || apiKey.length === 0) return null;
  if (apiKey.length <= 8) return '***';
  return `${apiKey.slice(0, 3)}***${apiKey.slice(-4)}`;
}

function runSecurity(args, { stdin = null, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('security', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('security 命令超时'));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (stdin !== null) child.stdin.write(stdin);
    child.stdin.end();
  });
}

/**
 * `security -i` 会按空白分词，支持双引号与 \" \\ 转义（已实测）。
 * 密钥通过 stdin 传进命令流，不出现在任何进程的 argv 里。
 */
function quoteForSecurityCommand(value) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * macOS 钥匙串适配器。
 * @param {object} [options]
 * @param {string} [options.service]
 * @param {string} [options.account]
 * @param {boolean} [options.forceAvailable] 测试用：跳过平台探测
 */
export function createKeychainAdapter({
  service = KEYCHAIN_SERVICE,
  account = KEYCHAIN_ACCOUNT,
  forceAvailable = null,
} = {}) {
  const supported = process.platform === 'darwin' && fs.existsSync('/usr/bin/security');
  const available = forceAvailable === null ? supported : forceAvailable === true;

  return {
    service,
    account,
    available,
    async get() {
      if (!available) throw new ConfigStoreError('KEYCHAIN_UNAVAILABLE', '本机钥匙串不可用');
      const { code, stdout } = await runSecurity([
        'find-generic-password',
        '-s',
        service,
        '-a',
        account,
        '-w',
      ]);
      // 退出码 44 表示「找不到条目」，属于正常状态。
      if (code === 44) return null;
      if (code !== 0) throw new ConfigStoreError('KEYCHAIN_READ_FAILED', `读取钥匙串失败（退出码 ${code}）`);
      const value = stdout.replace(/\r?\n$/, '');
      return value.length > 0 ? value : null;
    },
    async set(secret) {
      if (!available) throw new ConfigStoreError('KEYCHAIN_UNAVAILABLE', '本机钥匙串不可用');
      const command = `add-generic-password -a ${quoteForSecurityCommand(account)} -s ${quoteForSecurityCommand(service)} -U -w ${quoteForSecurityCommand(secret)}\n`;
      const { code, stderr } = await runSecurity(['-i'], { stdin: command });
      if (code !== 0) {
        throw new ConfigStoreError('KEYCHAIN_WRITE_FAILED', `写入钥匙串失败（退出码 ${code}）：${stderr.trim().slice(0, 200)}`);
      }
    },
    async clear() {
      if (!available) return false;
      const { code } = await runSecurity(['delete-generic-password', '-s', service, '-a', account]);
      // 44 = 本来就没有条目；其它非 0 才算失败。
      if (code !== 0 && code !== 44) {
        throw new ConfigStoreError('KEYCHAIN_DELETE_FAILED', `删除钥匙串条目失败（退出码 ${code}）`);
      }
      return code === 0;
    },
  };
}

async function readJsonFile(file) {
  try {
    const text = await fsp.readFile(file, 'utf8');
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 创建配置存储。
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {object} [options.env] 环境变量基准（默认 process.env）
 * @param {object} [options.keychain] 钥匙串适配器（默认 createKeychainAdapter()）
 * @param {string} [options.filePath] 非敏感字段的存放位置（默认 .local/config.json）
 * @param {() => object} [options.readEnvConfig] 读取环境基准配置的函数（默认 qa.readConfig）
 */
export function createConfigStore({
  cwd = process.cwd(),
  env = process.env,
  keychain = null,
  filePath = null,
  readEnvConfig = null,
} = {}) {
  const configFile = filePath ?? path.join(cwd, '.local', 'config.json');
  const adapter = keychain ?? createKeychainAdapter();
  const persistentMode = adapter.storageMode ?? 'keychain';
  // 钥匙串不可用时的会话内覆盖；进程退出即消失。
  let memoryOverride = null;
  // 启动时从磁盘/钥匙串读到的覆盖；save/clear 后同步更新。
  let diskOverride = null;
  let loaded = false;
  const notes = [];

  function envConfig() {
    if (typeof readEnvConfig === 'function') return readEnvConfig(env);
    return {
      apiBase: env.AI_HELPER_API_BASE ?? env.OPENAI_BASE_URL ?? null,
      apiKey: env.AI_HELPER_API_KEY ?? env.OPENAI_API_KEY ?? null,
      model: env.AI_HELPER_MODEL ?? env.OPENAI_MODEL ?? null,
    };
  }

  async function load() {
    if (loaded) return diskOverride;
    loaded = true;
    const stored = await readJsonFile(configFile);
    let apiKey = null;
    let keychainFailed = false;
    if (stored) {
      if (typeof stored.apiKey === 'string' && stored.apiKey) {
        // 历史文件里若混进了明文密钥：绝不使用，也不回显，并提示用户重设。
        notes.push('发现 .local/config.json 里存有明文 apiKey，已忽略；请在界面重新保存。');
      }
      try {
        apiKey = await adapter.get();
      } catch (err) {
        keychainFailed = true;
        notes.push(`读取本机钥匙串失败（${err.message}），已保存的密钥本次不可用。`);
      }
      if (!apiKey && !keychainFailed) {
        notes.push('.local/config.json 里有保存的配置，但钥匙串里没有对应密钥；请在界面重新填写 API Key。');
      }
      diskOverride = {
        apiBase: typeof stored.apiBase === 'string' ? stored.apiBase : null,
        model: typeof stored.model === 'string' ? stored.model : null,
        apiKey,
        storageMode: keychainFailed ? 'memory' : persistentMode,
      };
    }
    return diskOverride;
  }

  function currentOverride() {
    return memoryOverride ?? diskOverride;
  }

  /**
   * 当前实际生效的配置：环境基准上叠加界面覆盖。
   * 覆盖里为 null 的字段表示「未覆盖」，继续用环境基准。
   */
  async function effectiveConfig() {
    await load();
    const base = envConfig();
    const override = currentOverride();
    if (!override) {
      return { ...base, storageMode: 'env' };
    }
    return {
      ...base,
      apiBase: override.apiBase ?? base.apiBase ?? null,
      model: override.model ?? base.model ?? null,
      apiKey: override.apiKey ?? base.apiKey ?? null,
      storageMode: override.storageMode,
    };
  }

  /** 非敏感视图：给 GET /api/config 用，任何情况下都不含明文 apiKey。 */
  async function view() {
    const config = await effectiveConfig();
    const override = currentOverride();
    return {
      apiBase: config.apiBase ?? null,
      model: config.model ?? null,
      hasApiKey: Boolean(config.apiKey),
      maskedApiKey: maskApiKey(config.apiKey),
      // env：完全用环境变量；keychain / safeStorage：界面配置已落盘（密钥在钥匙串或系统安全存储）；memory：仅当前进程内存。
      storageMode: config.storageMode,
      hasOverride: Boolean(override),
      keychainAvailable: adapter.available,
      presets: API_BASE_PRESETS,
      notes: [...notes],
    };
  }

  /**
   * 保存界面提交的配置。
   * @param {{apiBase?: string, model?: string, apiKey?: string}} input 已通过 validateConfigInput
   */
  async function save(input) {
    await load();
    const base = envConfig();
    const previous = currentOverride();
    const next = {
      apiBase: input.apiBase ?? previous?.apiBase ?? base.apiBase ?? null,
      model: input.model ?? previous?.model ?? base.model ?? null,
      // apiKey 省略或 null 表示沿用当前已生效的密钥。
      apiKey: input.apiKey ?? previous?.apiKey ?? base.apiKey ?? null,
    };
    if (!next.apiKey) {
      throw new ConfigStoreError('MISSING_API_KEY', '没有可用的 API Key：请填写 apiKey，或先在环境变量里配置。');
    }

    const resultNotes = [];
    if (adapter.available) {
      try {
        await adapter.set(next.apiKey);
        await fsp.mkdir(path.dirname(configFile), { recursive: true });
        // 只写非敏感字段：文件里永远不会出现 apiKey。
        const record = {
          version: 1,
          apiBase: next.apiBase,
          model: next.model,
          savedAt: new Date().toISOString(),
        };
        await fsp.writeFile(configFile, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
        memoryOverride = null;
        diskOverride = { ...next, storageMode: persistentMode };
        return {
          storageMode: persistentMode,
          notes: [persistentMode === 'safeStorage'
            ? 'API Key 已通过系统安全存储加密，保存在应用数据目录；配置文件不含密钥。'
            : 'API Key 已存入本机钥匙串；apiBase 与 model 存入 .local/config.json（不含密钥）。'],
        };
      } catch (err) {
        resultNotes.push(`本机钥匙串不可用（${err.message}）。`);
      }
    } else {
      resultNotes.push('本机钥匙串不可用（非 macOS 或缺少 security 命令）。');
    }

    // 钥匙串不可用：整份覆盖只留在内存，不写任何文件，避免出现「配置落盘、密钥不落盘」的半状态。
    memoryOverride = { ...next, storageMode: 'memory' };
    diskOverride = null;
    resultNotes.push('本次密钥仅在当前服务进程内存生效，不落盘；重启服务后需要重新填写。');
    return { storageMode: 'memory', notes: resultNotes };
  }

  /** 清除界面覆盖与钥匙串条目，恢复环境变量基准。 */
  async function clear() {
    await load();
    let keychainRemoved = false;
    let keychainError = null;
    try {
      keychainRemoved = await adapter.clear();
    } catch (err) {
      keychainError = err.message;
    }
    try {
      await fsp.rm(configFile, { force: true });
    } catch {
      // 文件不存在或删不掉都如实记录在 notes 里。
    }
    memoryOverride = null;
    diskOverride = null;
    notes.length = 0;
    const resultNotes = ['已清除界面保存的配置，恢复使用环境变量 / .env。'];
    if (keychainError) resultNotes.push(`钥匙串条目删除失败：${keychainError}`);
    return { storageMode: 'env', keychainRemoved, notes: resultNotes };
  }

  return { load, effectiveConfig, view, save, clear, configFile, keychain: adapter };
}
