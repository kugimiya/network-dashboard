import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export type HostKeyPolicy = 'strict' | 'accept-new';

interface HostKeyConfig {
  path: string;
  policy: HostKeyPolicy;
}

let config: HostKeyConfig | null = null;
let cache: Map<string, string> | null = null;

/** Called once during startup. When not configured (unit tests), verification is skipped. */
export function configureHostKeys(options: HostKeyConfig): void {
  config = { ...options, path: resolve(options.path) };
  cache = null;
}

function load(): Map<string, string> {
  if (cache) {
    return cache;
  }
  cache = new Map();
  if (!config || !existsSync(config.path)) {
    return cache;
  }
  try {
    const parsed = JSON.parse(readFileSync(config.path, 'utf8')) as Record<string, unknown>;
    for (const [host, fingerprint] of Object.entries(parsed)) {
      if (typeof fingerprint === 'string') {
        cache.set(host, fingerprint);
      }
    }
  } catch {
    // A corrupted cache must not silently trust keys: start empty and let policy decide.
    cache = new Map();
  }
  return cache;
}

function save(map: Map<string, string>): void {
  if (!config) {
    return;
  }
  mkdirSync(dirname(config.path), { recursive: true });
  writeFileSync(config.path, JSON.stringify(Object.fromEntries(map), null, 2), {
    mode: 0o600,
  });
}

export function hostKeyFingerprint(key: Buffer): string {
  return `sha256:${createHash('sha256').update(key).digest('base64')}`;
}

/**
 * Trust-on-first-use (or strict) verification for the ssh2 client. A changed key for an
 * already-known host is always rejected, which closes the "accept any key" MITM hole.
 */
export function verifyHostKey(host: string, port: number, key: Buffer): boolean {
  if (!config) {
    return true;
  }

  const id = `${host}:${port}`;
  const actual = hostKeyFingerprint(key);
  const map = load();
  const known = map.get(id);

  if (known) {
    const expected = Buffer.from(known);
    const received = Buffer.from(actual);
    return expected.length === received.length && timingSafeEqual(expected, received);
  }

  if (config.policy === 'accept-new') {
    map.set(id, actual);
    save(map);
    return true;
  }

  return false;
}
