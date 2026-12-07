// 配置存储的单元测试：全程离线，注入 mock keystore，绝不碰开发者真实钥匙串。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createConfigStore,
  validateConfigInput,
  maskApiKey,
  createKeychainAdapter,
  API_BASE_PRESETS,
  CONFIG_LIMITS,
  ConfigStoreError,
} from '../src/config-store.mjs';

/** 内存里的假钥匙串；available=false 用来模拟非 macOS / 调用失败。 */
function fakeKeychain({ available = true, failOnSet = false } = {}) {
  let secret = null;
  const calls = { get: 0, set: 0, clear: 0 };
  return {
    available,
    calls,
    peek: () => secret,
    async get() {
      calls.get += 1;
      if (!available) throw new ConfigStoreError('KEYCHAIN_UNAVAILABLE', '本机钥匙串不可用');
      return secret;
    },
    async set(value) {
      calls.set += 1;
      if (!available || failOnSet) throw new ConfigStoreError('KEYCHAIN_WRITE_FAILED', '写入失败');
      secret = value;
    },
    async clear() {
      calls.clear += 1;
      const had = secret !== null;
      secret = null;
      return had;
    },
  };
}

const ENV = {
  AI_HELPER_API_BASE: 'https://env.example/v1',
  AI_HELPER_API_KEY: 'env-key-123456',
  AI_HELPER_MODEL: 'env-model',
};

function makeStore({ keychain = fakeKeychain(), env = ENV, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-cfg-')) } = {}) {
  const filePath = path.join(dir, '.local', 'config.json');
  const store = createConfigStore({ cwd: dir, env, keychain, filePath });
  return { store, dir, filePath, keychain };
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('validateConfigInput 校验字段：只允许 http(s) 的 apiBase、合法长度的 model / apiKey', () => {
  const ok = validateConfigInput({
    apiBase: 'https://api.xiaomimimo.com/v1/',
    model: '  mimo-v2.6-flash  ',
    apiKey: '  sk-abcdefgh1234  ',
  });
  // 结尾斜杠被规整、空白被去掉。
  assert.equal(ok.apiBase, 'https://api.xiaomimimo.com/v1');
  assert.equal(ok.model, 'mimo-v2.6-flash');
  assert.equal(ok.apiKey, 'sk-abcdefgh1234');

  // 只传部分字段是允许的（apiKey 省略表示沿用当前密钥）。
  assert.deepEqual(validateConfigInput({ model: 'gpt-x' }), { model: 'gpt-x' });
  assert.deepEqual(validateConfigInput({ apiKey: null, model: 'm' }), { model: 'm' });

  const rejected = [
    [{ apiBase: 'ftp://example.com/v1' }, 'INVALID_API_BASE'],
    [{ apiBase: 'file:///etc/passwd' }, 'INVALID_API_BASE'],
    [{ apiBase: 'javascript:alert(1)' }, 'INVALID_API_BASE'],
    [{ apiBase: 'not-a-url' }, 'INVALID_API_BASE'],
    [{ apiBase: 'https://user:pass@example.com/v1' }, 'INVALID_API_BASE'],
    [{ apiBase: 'https://example.com/\u0000' }, 'INVALID_API_BASE'],
    [{ apiBase: 'x'.repeat(CONFIG_LIMITS.apiBaseMaxLength + 1) }, 'INVALID_API_BASE'],
    [{ apiBase: '' }, 'INVALID_API_BASE'],
    [{ apiBase: 42 }, 'INVALID_API_BASE'],
    [{ model: '' }, 'INVALID_MODEL'],
    [{ model: 'm'.repeat(CONFIG_LIMITS.modelMaxLength + 1) }, 'INVALID_MODEL'],
    [{ model: 'bad\nmodel' }, 'INVALID_MODEL'],
    [{ model: 7 }, 'INVALID_MODEL'],
    [{ apiKey: 'short' }, 'INVALID_API_KEY'],
    [{ apiKey: 'k'.repeat(CONFIG_LIMITS.apiKeyMaxLength + 1) }, 'INVALID_API_KEY'],
    [{ apiKey: 'has\ttab' }, 'INVALID_API_KEY'],
    [{ apiKey: 12345 }, 'INVALID_API_KEY'],
    [{ repo: 'https://github.com/a/b' }, 'UNKNOWN_FIELD'],
    [{}, 'EMPTY_UPDATE'],
    [null, 'INVALID_BODY'],
    [['a'], 'INVALID_BODY'],
  ];
  for (const [body, code] of rejected) {
    assert.throws(
      () => validateConfigInput(body),
      (err) => err instanceof ConfigStoreError && err.code === code,
      `应拒绝：${JSON.stringify(body)?.slice(0, 60)}（期望 ${code}）`,
    );
  }
  // http（非 https）也允许：本机代理场景常见。
  assert.equal(validateConfigInput({ apiBase: 'http://127.0.0.1:1234/v1' }).apiBase, 'http://127.0.0.1:1234/v1');
});

test('maskApiKey 只留首 3 尾 4，绝不返回完整密钥', () => {
  assert.equal(maskApiKey('sk-abcdefghijklmgg4'), 'sk-***mgg4');
  assert.equal(maskApiKey('12345678'), '***', '不超过 8 个字符时完全遮蔽');
  assert.equal(maskApiKey('short'), '***');
  assert.equal(maskApiKey(''), null);
  assert.equal(maskApiKey(null), null);
  // 掩码里不能出现密钥的中间部分。
  const key = 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';
  const masked = maskApiKey(key);
  assert.equal(masked.includes('ABCDEFGHIJ'), false);
  assert.ok(masked.length < key.length);
});

test('界面保存的配置覆盖环境基准，密钥进钥匙串、文件里只有非敏感字段', async () => {
  const { store, dir, filePath, keychain } = makeStore();
  try {
    const before = await store.view();
    assert.equal(before.storageMode, 'env');
    assert.equal(before.hasOverride, false);
    assert.equal(before.apiBase, 'https://env.example/v1');
    assert.equal(before.model, 'env-model');

    const outcome = await store.save({
      apiBase: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-secret-value-9999',
    });
    assert.equal(outcome.storageMode, 'keychain');
    assert.equal(keychain.peek(), 'sk-secret-value-9999');

    const after = await store.view();
    assert.equal(after.storageMode, 'keychain');
    assert.equal(after.hasOverride, true);
    assert.equal(after.apiBase, 'https://api.deepseek.com/v1');
    assert.equal(after.model, 'deepseek-chat');
    assert.equal(after.hasApiKey, true);
    assert.equal(after.maskedApiKey, 'sk-***9999');
    // 视图里绝不能出现完整密钥。
    assert.equal(JSON.stringify(after).includes('sk-secret-value-9999'), false);

    // 落盘文件只有 apiBase / model / 时间戳。
    const onDisk = fs.readFileSync(filePath, 'utf8');
    assert.equal(onDisk.includes('sk-secret-value-9999'), false);
    assert.equal(onDisk.includes('apiKey'), false);
    const parsed = JSON.parse(onDisk);
    assert.deepEqual(Object.keys(parsed).sort(), ['apiBase', 'model', 'savedAt', 'version']);
    assert.equal(parsed.apiBase, 'https://api.deepseek.com/v1');
    // 文件权限收紧到仅属主可读写。
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);

    const effective = await store.effectiveConfig();
    assert.equal(effective.apiBase, 'https://api.deepseek.com/v1');
    assert.equal(effective.model, 'deepseek-chat');
    assert.equal(effective.apiKey, 'sk-secret-value-9999');
  } finally {
    cleanup(dir);
  }
});

test('重启后从磁盘与钥匙串恢复配置；清除后回到环境基准', async () => {
  const keychain = fakeKeychain();
  const first = makeStore({ keychain });
  try {
    await first.store.save({ apiBase: 'https://api.openai.com/v1', model: 'gpt-x', apiKey: 'sk-persisted-1111' });

    // 模拟重启：新建 store，同一份文件与钥匙串。
    const second = createConfigStore({
      cwd: first.dir,
      env: ENV,
      keychain,
      filePath: first.filePath,
    });
    const view = await second.view();
    assert.equal(view.storageMode, 'keychain');
    assert.equal(view.model, 'gpt-x');
    assert.equal(view.hasApiKey, true);
    assert.equal(view.maskedApiKey, 'sk-***1111');
    assert.equal((await second.effectiveConfig()).apiKey, 'sk-persisted-1111');

    // 清除：文件删除、钥匙串条目删除、回到 env。
    const cleared = await second.clear();
    assert.equal(cleared.storageMode, 'env');
    assert.equal(cleared.keychainRemoved, true);
    assert.equal(fs.existsSync(first.filePath), false);
    assert.equal(keychain.peek(), null);

    const afterClear = await second.view();
    assert.equal(afterClear.storageMode, 'env');
    assert.equal(afterClear.hasOverride, false);
    assert.equal(afterClear.apiBase, 'https://env.example/v1');
    assert.equal(afterClear.model, 'env-model');
    assert.equal((await second.effectiveConfig()).apiKey, 'env-key-123456');
  } finally {
    cleanup(first.dir);
  }
});

test('钥匙串不可用时只保留在进程内存，不落盘，并明确告知', async () => {
  for (const keychain of [fakeKeychain({ available: false }), fakeKeychain({ available: true, failOnSet: true })]) {
    const { store, dir, filePath } = makeStore({ keychain });
    try {
      const outcome = await store.save({ model: 'memory-model', apiKey: 'sk-memory-only-8888' });
      assert.equal(outcome.storageMode, 'memory');
      assert.ok(outcome.notes.some((note) => /不落盘/.test(note)), '必须明确说明不落盘');
      assert.ok(outcome.notes.some((note) => /钥匙串不可用/.test(note)));

      // 没有任何文件被写出来。
      assert.equal(fs.existsSync(filePath), false);
      assert.equal(fs.existsSync(path.dirname(filePath)), false);

      const view = await store.view();
      assert.equal(view.storageMode, 'memory');
      assert.equal(view.hasApiKey, true);
      assert.equal(view.keychainAvailable, keychain.available);
      assert.equal(JSON.stringify(view).includes('sk-memory-only-8888'), false);
      assert.equal((await store.effectiveConfig()).apiKey, 'sk-memory-only-8888');

      // 「重启」后内存覆盖消失，回到环境基准：这是明说的行为，不是悄悄丢配置。
      const restarted = createConfigStore({ cwd: dir, env: ENV, keychain, filePath });
      assert.equal((await restarted.view()).storageMode, 'env');
      assert.equal((await restarted.effectiveConfig()).model, 'env-model');
    } finally {
      cleanup(dir);
    }
  }
});

test('保存时可省略 apiKey：沿用当前已生效的密钥', async () => {
  const { store, dir, keychain } = makeStore();
  try {
    // 环境里已有密钥：只改 model 不需要重输密钥。
    const outcome = await store.save({ model: 'renamed-model' });
    assert.equal(outcome.storageMode, 'keychain');
    assert.equal(keychain.peek(), 'env-key-123456');
    const view = await store.view();
    assert.equal(view.model, 'renamed-model');
    assert.equal(view.hasApiKey, true);
    // apiBase 未覆盖，仍用环境基准。
    assert.equal(view.apiBase, 'https://env.example/v1');

    // 环境里没有密钥、又没传 apiKey：明确报错，不伪造成功。
    const noKey = makeStore({ env: {} });
    await assert.rejects(
      () => noKey.store.save({ model: 'x' }),
      (err) => err instanceof ConfigStoreError && err.code === 'MISSING_API_KEY',
    );
    cleanup(noKey.dir);
  } finally {
    cleanup(dir);
  }
});

test('配置文件里若混入明文 apiKey：忽略、不回显、并提示重设', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-cfg-leak-'));
  const filePath = path.join(dir, 'config.json');
  try {
    fs.writeFileSync(
      filePath,
      JSON.stringify({ version: 1, apiBase: 'https://leak.example/v1', model: 'leak-model', apiKey: 'sk-leaked-7777' }),
    );
    const store = createConfigStore({ cwd: dir, env: ENV, keychain: fakeKeychain(), filePath });
    const view = await store.view();
    assert.equal(JSON.stringify(view).includes('sk-leaked-7777'), false, '绝不能回显文件里的明文密钥');
    assert.equal(view.hasApiKey, true, '实际生效的是环境变量里的密钥');
    assert.equal(view.maskedApiKey, 'env***3456');
    assert.ok(view.notes.some((note) => /明文 apiKey/.test(note)));
    // 生效配置里不能出现泄漏的密钥。
    assert.equal((await store.effectiveConfig()).apiKey, 'env-key-123456');
  } finally {
    cleanup(dir);
  }
});

test('有保存的配置但钥匙串里没有密钥时如实提示，而不是假装已配置', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-cfg-nokey-'));
  const filePath = path.join(dir, 'config.json');
  try {
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, apiBase: 'https://x.example/v1', model: 'm' }));
    const store = createConfigStore({ cwd: dir, env: {}, keychain: fakeKeychain(), filePath });
    const view = await store.view();
    assert.equal(view.hasApiKey, false);
    assert.equal(view.maskedApiKey, null);
    assert.ok(view.notes.some((note) => /没有对应密钥/.test(note)));
  } finally {
    cleanup(dir);
  }
});

test('view 返回常见供应商预设，且永远不含 apiKey 字段', async () => {
  const { store, dir } = makeStore();
  try {
    const view = await store.view();
    assert.deepEqual(
      view.presets.map((preset) => preset.id),
      API_BASE_PRESETS.map((preset) => preset.id),
    );
    assert.ok(view.presets.every((preset) => /^https:\/\//.test(preset.apiBase)));
    assert.equal(Object.hasOwn(view, 'apiKey'), false);
    const keys = Object.keys(view);
    assert.equal(keys.includes('apiKey'), false);
    assert.equal(keys.includes('secret'), false);
  } finally {
    cleanup(dir);
  }
});

test('钥匙串读取失败时如实降级，不让整次配置读取抛错', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-helper-cfg-readfail-'));
  const filePath = path.join(dir, 'config.json');
  try {
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, apiBase: 'https://x.example/v1', model: 'm' }));
    const broken = {
      available: true,
      async get() {
        throw new ConfigStoreError('KEYCHAIN_READ_FAILED', '读取钥匙串失败（退出码 1）');
      },
      async set() {},
      async clear() {
        return false;
      },
    };
    const store = createConfigStore({ cwd: dir, env: ENV, keychain: broken, filePath });
    const view = await store.view();
    assert.equal(view.hasApiKey, true, '回落环境变量里的密钥');
    assert.ok(view.notes.some((note) => /读取本机钥匙串失败/.test(note)));
  } finally {
    cleanup(dir);
  }
});

test('createKeychainAdapter 可注入 service/account，且可用性探测不触发任何钥匙串调用', () => {
  // 只探测可用性：不读、不写、不删。
  const probe = createKeychainAdapter({ service: 'ai-helper-test-never-used', account: 'probe' });
  assert.equal(typeof probe.available, 'boolean');
  assert.equal(probe.service, 'ai-helper-test-never-used');
  assert.equal(probe.account, 'probe');
  // forceAvailable 让单元测试能覆盖两条分支，而不必真的换平台。
  const forced = createKeychainAdapter({ service: 'x', account: 'y', forceAvailable: false });
  assert.equal(forced.available, false);
  return forced
    .get()
    .then(
      () => assert.fail('不可用时 get 必须抛错'),
      (err) => assert.equal(err.code, 'KEYCHAIN_UNAVAILABLE'),
    );
});
