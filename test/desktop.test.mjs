import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createSafeStorageAdapter, isAllowedNavigationUrl, isAllowedExternalUrl } from '../desktop/security.mjs';
import { createConfigStore } from '../src/config-store.mjs';

const origin = 'http://127.0.0.1:54321';

test('desktop navigation only allows the exact embedded loopback origin', () => {
  for (const url of [origin, `${origin}/`, `${origin}/index.html?q=1#answer`]) {
    assert.equal(isAllowedNavigationUrl(url, origin), true, url);
  }
  for (const url of ['http://localhost:54321', 'http://127.0.0.1:54322', 'https://127.0.0.1:54321',
    'http://127.0.0.1:54321.evil.example', 'https://github.com/a/b', 'http://user@127.0.0.1:54321',
    'file:///tmp/test', 'javascript:alert(1)', 'data:text/html,test', '/index.html', '', null]) {
    assert.equal(isAllowedNavigationUrl(url, origin), false, String(url));
  }
  assert.equal(isAllowedNavigationUrl('https://github.com', 'https://github.com'), false);
  assert.equal(isAllowedNavigationUrl(origin, 'not-a-url'), false);
});

test('desktop external links allow only http(s), without credentials or control characters', () => {
  for (const url of ['https://github.com/a/b/blob/abc/test.js#L1-L4', 'http://example.com/path']) {
    assert.equal(isAllowedExternalUrl(url), true);
  }
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,test', 'ftp://example.com',
    '//example.com', '/local', 'http://user:password@example.com', 'https://github.com/\nfoo', '', null, 42]) {
    assert.equal(isAllowedExternalUrl(url), false, String(url));
  }
});

function mockSafeStorage() {
  const key = randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    encryptString(secret) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
    },
    decryptString(buffer) {
      const decipher = createDecipheriv('aes-256-gcm', key, buffer.subarray(0, 12));
      decipher.setAuthTag(buffer.subarray(12, 28));
      return Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

async function temporary(t) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-helper-desktop-test-'));
  t.after(() => fsp.rm(directory, { recursive: true, force: true }));
  return directory;
}

function noKeychain() {
  return { available: false, get: async () => null, set: async () => { throw new Error('unavailable'); }, clear: async () => false };
}

test('safeStorage encrypts on disk, restores across adapters and removes ciphertext', async (t) => {
  const directory = await temporary(t);
  const safeStorage = mockSafeStorage();
  const adapter = createSafeStorageAdapter({ safeStorage, directory });
  const secret = 'fictional-desktop-key-1234';
  assert.equal(await adapter.get(), null);
  await adapter.set(secret);
  const file = path.join(directory, 'model-key.encrypted');
  const bytes = await fsp.readFile(file);
  assert.equal(bytes.includes(Buffer.from(secret)), false);
  assert.equal((await fsp.stat(file)).mode & 0o777, 0o600);
  assert.equal(await createSafeStorageAdapter({ safeStorage, directory }).get(), secret);
  assert.deepEqual(await fsp.readdir(directory), ['model-key.encrypted']);
  assert.equal(await adapter.clear(), true);
  assert.equal(await adapter.clear(), false);
  assert.equal(await adapter.get(), null);
});

test('safeStorage unavailable and Linux basic_text use the injected fallback without writing files', async (t) => {
  const directory = await temporary(t);
  for (const safeStorage of [
    { isEncryptionAvailable: () => false },
    { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'basic_text' },
  ]) {
    const fallback = noKeychain();
    assert.equal(createSafeStorageAdapter({ safeStorage, directory, fallback }), fallback);
  }
  assert.deepEqual(await fsp.readdir(directory), []);
});

test('safeStorage integrates with config store without exposing keys, and reset clears files', async (t) => {
  const directory = await temporary(t);
  const safeStorage = mockSafeStorage();
  const keychain = createSafeStorageAdapter({ safeStorage, directory });
  const options = { cwd: directory, env: {}, keychain };
  const store = createConfigStore(options);
  const secret = 'fictional-integrated-key-1234';
  assert.equal((await store.save({ apiBase: 'https://example.com/v1', model: 'test', apiKey: secret })).storageMode, 'safeStorage');
  const restarted = createConfigStore(options);
  assert.equal((await restarted.effectiveConfig()).apiKey, secret);
  assert.equal((await restarted.view()).storageMode, 'safeStorage');
  assert.equal(JSON.stringify(await restarted.view()).includes(secret), false);
  assert.equal((await fsp.readFile(store.configFile, 'utf8')).includes(secret), false);
  await restarted.clear();
  assert.equal(await keychain.get(), null);
  await assert.rejects(fsp.stat(store.configFile), { code: 'ENOENT' });
});

test('encryption failure or loss of availability falls back to memory, never plaintext', async (t) => {
  for (const fails of ['encryption', 'availability']) {
    const directory = path.join(await temporary(t), fails);
    const safeStorage = mockSafeStorage();
    const keychain = createSafeStorageAdapter({ safeStorage, directory, fallback: noKeychain() });
    if (fails === 'encryption') safeStorage.encryptString = () => { throw new Error('contains-secret'); };
    else safeStorage.isEncryptionAvailable = () => false;
    const store = createConfigStore({ cwd: directory, env: {}, keychain });
    const outcome = await store.save({ model: 'test', apiKey: 'fictional-memory-key-1234' });
    assert.equal(outcome.storageMode, 'memory');
    assert.equal(JSON.stringify(outcome).includes('contains-secret'), false);
    await assert.rejects(fsp.stat(directory), { code: 'ENOENT' });
  }
});

test('corrupt ciphertext is reported without exposing decryptor errors or corrupting files', async (t) => {
  const directory = await temporary(t);
  const safeStorage = mockSafeStorage();
  const adapter = createSafeStorageAdapter({ safeStorage, directory });
  await fsp.writeFile(path.join(directory, 'model-key.encrypted'), 'corrupt');
  await assert.rejects(adapter.get(), /could not be decrypted/);
  assert.equal(await fsp.readFile(path.join(directory, 'model-key.encrypted'), 'utf8'), 'corrupt');
});
