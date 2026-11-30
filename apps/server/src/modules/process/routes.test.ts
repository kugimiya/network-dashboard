import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProcessEvent, ServiceDto, ServiceRuntimeDto, ServiceStatus } from '@nd/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { registerAdmin, type AdminSession } from '../../test-utils/auth.js';
import { listServices } from '../services/repository.js';

const SERVICE_COMMAND = `node -e "console.log('booted'); setInterval(() => {}, 1000)"`;

describe('process manager API', () => {
  let app: FastifyInstance;
  let dir: string;
  let session: AdminSession;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nd-process-test-'));
    app = await buildApp({
      config: {
        databasePath: join(dir, 'test.db'),
        logLevel: 'silent',
        healthCheckEnabled: false,
      },
      logger: false,
    });
    session = await registerAdmin(app);
  });

  afterEach(async () => {
    for (const service of listServices(app.db)) {
      try {
        if (app.processManager.getRuntime(service.id).status !== 'stopped') {
          await app.processManager.stop(service);
        }
      } catch {
        app.processManager.forget(service.id);
      }
    }
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function createService(overrides: Partial<ServiceDto> = {}): Promise<ServiceDto> {
    const response = await app.inject({
      method: 'POST',
      url: '/api/services',
      headers: session.headers,
      payload: {
        slug: 'test-service',
        name: 'Test service',
        kind: 'command',
        workdir: process.cwd(),
        startCommand: SERVICE_COMMAND,
        ...overrides,
      },
    });
    expect(response.statusCode).toBe(201);
    return response.json();
  }

  async function runtime(id: string): Promise<ServiceRuntimeDto> {
    const response = await app.inject({
      method: 'GET',
      url: `/api/services/${id}/runtime`,
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(200);
    return response.json();
  }

  async function waitForStatus(
    id: string,
    expected: ServiceStatus,
    timeoutMs = 8_000,
  ): Promise<ServiceRuntimeDto> {
    const deadline = Date.now() + timeoutMs;
    let last: ServiceRuntimeDto | undefined;

    while (Date.now() < deadline) {
      last = await runtime(id);
      if (last.status === expected) {
        return last;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    throw new Error(`Timed out waiting for "${expected}", last state: ${JSON.stringify(last)}`);
  }

  async function action(id: string, name: 'start' | 'stop' | 'restart') {
    return app.inject({
      method: 'POST',
      url: `/api/services/${id}/${name}`,
      headers: session.headers,
    });
  }

  it('starts and stops a command service, buffering its logs', async () => {
    const service = await createService();

    const started = await action(service.id, 'start');
    expect(started.statusCode).toBe(202);
    expect(['starting', 'running']).toContain(started.json().status);

    const running = await waitForStatus(service.id, 'running');
    expect(running.pid).toEqual(expect.any(Number));
    expect(running.startedAt).toEqual(expect.any(String));

    const logsResponse = await app.inject({
      method: 'GET',
      url: `/api/services/${service.id}/logs`,
      headers: { cookie: session.cookie },
    });
    expect(logsResponse.statusCode).toBe(200);
    const logs = logsResponse.json().logs as Array<{ line: string; stream: string }>;
    expect(logs.some((l) => l.line.includes('booted'))).toBe(true);
    expect(logs.some((l) => l.line.includes('setInterval'))).toBe(true);

    const duplicate = await action(service.id, 'start');
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('INVALID_STATE');

    const stopping = await action(service.id, 'stop');
    expect(stopping.statusCode).toBe(202);

    const stopped = await waitForStatus(service.id, 'stopped');
    expect(stopped.pid).toBeNull();
    expect(stopped.startedAt).toBeNull();
    expect(stopped.stoppedAt).toEqual(expect.any(String));

    const stopAgain = await action(service.id, 'stop');
    expect(stopAgain.statusCode).toBe(409);
  });

  it('reports a non-zero exit as an error state', async () => {
    const service = await createService({
      slug: 'failing-service',
      startCommand: 'node -e "process.exit(3)"',
    });

    const started = await action(service.id, 'start');
    expect(started.statusCode).toBe(202);

    const failed = await waitForStatus(service.id, 'error');
    expect(failed.lastExitCode).toBe(3);
    expect(failed.pid).toBeNull();
    expect(failed.message).toContain('code 3');
  });

  it('refuses to start a disabled service', async () => {
    const service = await createService({ slug: 'disabled-service', enabled: false });

    const response = await action(service.id, 'start');
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('SERVICE_DISABLED');
    expect(app.processManager.getRuntime(service.id).status).toBe('stopped');
  });

  it('emits status and log events for subscribers', async () => {
    const service = await createService({ slug: 'events-service' });
    const events: ProcessEvent[] = [];
    const unsubscribe = app.processManager.subscribe((event) => events.push(event));

    try {
      await action(service.id, 'start');
      await waitForStatus(service.id, 'running');

      expect(
        events.some((e) => e.type === 'status' && e.runtime.status === 'running'),
      ).toBe(true);
      expect(
        events.some((e) => e.type === 'log' && e.line.line.includes('booted')),
      ).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it('restarts a running service', async () => {
    const service = await createService({ slug: 'restart-service' });

    await action(service.id, 'start');
    await waitForStatus(service.id, 'running');

    const restarted = await action(service.id, 'restart');
    expect(restarted.statusCode).toBe(202);
    await waitForStatus(service.id, 'running');

    expect(app.processManager.getRuntime(service.id).status).toBe('running');
  });

  it('honours the logs limit and returns an empty list for untouched services', async () => {
    const service = await createService({ slug: 'limit-service' });

    const empty = await app.inject({
      method: 'GET',
      url: `/api/services/${service.id}/logs`,
      headers: { cookie: session.cookie },
    });
    expect(empty.json().logs).toEqual([]);

    await action(service.id, 'start');
    await waitForStatus(service.id, 'running');

    const limited = await app.inject({
      method: 'GET',
      url: `/api/services/${service.id}/logs?limit=1`,
      headers: { cookie: session.cookie },
    });
    expect(limited.statusCode).toBe(200);
    expect(limited.json().logs).toHaveLength(1);
  });

  it('rejects container log streaming for command services', async () => {
    const service = await createService({ slug: 'no-container-logs' });

    const response = await app.inject({
      method: 'GET',
      url: `/api/services/${service.id}/docker-logs/stream`,
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('NOT_COMPOSE');
  });

  it('returns 404 for unknown services', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/services/does-not-exist/start',
      headers: session.headers,
    });
    expect(response.statusCode).toBe(404);
  });
});
