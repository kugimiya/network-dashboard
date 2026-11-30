import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serviceInputSchema } from '@nd/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { composeServiceStates, isComposeRunning } from './manager.js';
import { createService } from '../services/repository.js';

describe('boot reconciliation', () => {
  let dir: string;
  let databasePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nd-reconcile-test-'));
    databasePath = join(dir, 'test.db');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('parses compose ps output in both array and NDJSON formats', () => {
    expect(isComposeRunning('')).toBe(false);
    expect(isComposeRunning('[{"State":"running"}]')).toBe(true);
    expect(isComposeRunning('[{"State":"exited","Status":"Exited (0)"}]')).toBe(false);
    expect(isComposeRunning('{"State":"exited"}\n{"State":"running"}')).toBe(true);
    expect(isComposeRunning('{"Status":"Up 2 minutes"}')).toBe(true);
    expect(isComposeRunning('not json')).toBe(false);
  });

  it('maps each compose service name to its running state', () => {
    const output = [
      '{"Service":"homeassistant","State":"running","Status":"Up 5 minutes"}',
      '{"Service":"worker","State":"exited","Status":"Exited (0)"}',
    ].join('\n');

    const states = composeServiceStates(output);
    expect(states.get('homeassistant')).toBe(true);
    expect(states.get('worker')).toBe(false);
  });

  it('keeps command services stopped after a restart', async () => {
    const config = {
      databasePath,
      logLevel: 'silent' as const,
      healthCheckEnabled: false,
    };

    const first = await buildApp({ config, logger: false });
    const service = createService(
      first.db,
      serviceInputSchema.parse({
        slug: 'persisted-service',
        name: 'Persisted',
        kind: 'command',
        workdir: process.cwd(),
        startCommand: 'sleep 30',
        targetUrl: 'http://127.0.0.1:1/',
      }),
    );
    await first.close();

    const second = await buildApp({ config, logger: false });
    try {
      const runtime = second.processManager.getRuntime(service.id);
      expect(runtime.status).toBe('stopped');
      expect(runtime.pid).toBeNull();
      expect(runtime.health).toBe('unknown');
    } finally {
      await second.close();
    }
  });
});
