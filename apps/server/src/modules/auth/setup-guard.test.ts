import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { registerAdmin } from '../../test-utils/auth.js';

describe('setup closure', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nd-setup-test-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function build(overrides: Record<string, unknown> = {}) {
    return buildApp({
      config: {
        databasePath: join(dir, 'test.db'),
        logLevel: 'silent',
        healthCheckEnabled: false,
        ...overrides,
      },
      logger: false,
    });
  }

  it('hard-closes setup when SETUP_DISABLED is set', async () => {
    const app: FastifyInstance = await build({ setupDisabled: true });
    try {
      const status = await app.inject({ method: 'GET', url: '/api/auth/setup-status' });
      expect(status.json()).toEqual({ needsSetup: false });

      const setup = await app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { username: 'owner', password: 'a-strong-password' },
      });
      expect(setup.statusCode).toBe(403);
      expect(setup.json().error.code).toBe('SETUP_DISABLED');
    } finally {
      await app.close();
    }
  });

  it('refuses a second registration once an account exists', async () => {
    const app = await build();
    try {
      await registerAdmin(app, 'owner', 'test-password');
      const second = await app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { username: 'intruder', password: 'another-password' },
      });
      expect(second.statusCode).toBe(409);
      expect(second.json().error.code).toBe('SETUP_COMPLETE');
    } finally {
      await app.close();
    }
  });
});
