import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const PREFIX = 'enc:v1:';
const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;

let activeKey: Buffer | null = null;

function parseKey(raw: string): Buffer {
  const value = raw.trim();
  const fromBase64 = Buffer.from(value, 'base64');
  if (fromBase64.length === KEY_BYTES) {
    return fromBase64;
  }
  const fromHex = Buffer.from(value, 'hex');
  if (fromHex.length === KEY_BYTES) {
    return fromHex;
  }
  throw new Error('Secret key must be 32 bytes (base64 or hex encoded)');
}

/**
 * Loads the encryption key from disk, generating one with 0600 permissions on first run.
 * Keeping the key outside the database means a leaked DB (backup, snapshot) is not enough
 * to recover SSH credentials.
 */
function loadOrCreateKey(keyPath: string): Buffer {
  const absolute = resolve(keyPath);
  if (existsSync(absolute)) {
    return parseKey(readFileSync(absolute, 'utf8'));
  }

  mkdirSync(dirname(absolute), { recursive: true });
  const key = randomBytes(KEY_BYTES);
  writeFileSync(absolute, key.toString('base64'), { mode: 0o600 });
  return key;
}

/** Must be called once during startup before any repository touches machine secrets. */
export function initSecrets(keyPath: string): void {
  activeKey = loadOrCreateKey(keyPath);
}

export function getSecretKey(): Buffer | null {
  return activeKey;
}

export function isEncrypted(value: string): boolean {
  return value.startsWith(PREFIX);
}

export function encryptSecret(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  // Legacy/plaintext tests run without an initialized key; keep the value readable.
  if (!activeKey) {
    return value;
  }
  if (isEncrypted(value)) {
    return value;
  }

  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, activeKey, iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

export function decryptSecret(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isEncrypted(value)) {
    // Rows written before encryption was introduced stay readable until re-saved.
    return value;
  }
  if (!activeKey) {
    throw new Error('Cannot decrypt stored secret: secret key is not initialized');
  }

  const payload = value.slice(PREFIX.length);
  const [ivPart, tagPart, dataPart] = payload.split(':');
  if (!ivPart || !tagPart || !dataPart) {
    throw new Error('Stored secret is malformed');
  }

  const decipher = createDecipheriv(ALGORITHM, activeKey, Buffer.from(ivPart, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(dataPart, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}
