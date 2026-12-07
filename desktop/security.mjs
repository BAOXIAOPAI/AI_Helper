import fsp from 'node:fs/promises';
import path from 'node:path';
import { createKeychainAdapter } from '../src/config-store.mjs';

function parseWebUrl(value) {
  if (typeof value !== 'string' || /[\s\p{Cc}]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

export function isAllowedExternalUrl(value) {
  return parseWebUrl(value) !== null;
}

export function isAllowedNavigationUrl(value, serverOrigin) {
  const url = parseWebUrl(value);
  const origin = parseWebUrl(serverOrigin);
  return Boolean(url && origin && origin.protocol === 'http:' && origin.hostname === '127.0.0.1' &&
    url.origin === origin.origin);
}

export function createSafeStorageAdapter({ safeStorage, directory, fallback = createKeychainAdapter({
  service: 'ai-helper-desktop',
}) }) {
  // Linux basic_text is not an OS-protected secret store.
  const available = () => safeStorage.isEncryptionAvailable() &&
    safeStorage.getSelectedStorageBackend?.() !== 'basic_text';
  if (!available()) return fallback;
  const file = path.join(directory, 'model-key.encrypted');
  return {
    get available() { return available(); },
    storageMode: 'safeStorage',
    async get() {
      let encrypted;
      try {
        encrypted = await fsp.readFile(file);
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw new Error('Encrypted key could not be read');
      }
      if (!available()) throw new Error('OS encryption is unavailable');
      try {
        return safeStorage.decryptString(encrypted);
      } catch {
        throw new Error('Encrypted key could not be decrypted');
      }
    },
    async set(secret) {
      if (!available()) throw new Error('OS encryption is unavailable');
      let encrypted;
      try {
        encrypted = safeStorage.encryptString(secret);
      } catch {
        throw new Error('OS key encryption failed');
      }
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = `${file}.tmp`;
      try {
        await fsp.writeFile(temporary, encrypted, { mode: 0o600 });
        await fsp.rename(temporary, file);
      } finally {
        await fsp.rm(temporary, { force: true });
      }
    },
    async clear() {
      try {
        await fsp.unlink(file);
        return true;
      } catch (err) {
        if (err.code === 'ENOENT') return false;
        throw new Error('Encrypted key could not be deleted');
      }
    },
  };
}
