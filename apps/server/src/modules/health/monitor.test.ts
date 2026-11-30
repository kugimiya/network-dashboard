import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServiceRuntimeDto } from '@nd/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { registerAdmin, type AdminSession } from '../../test-utils/auth.js';

describe('health monitor', () => {
  let app: FastifyInstance;
  let dir: string;
  let session: AdminSession;
  let server: Server;
  let healthUrl: string;
  let responseStatus: number;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nd-health-test-'));

    responseStatus = 200;
    server = createServer((_request, response) => {
      response.writeHead(responseStatus, { 'content-type': 'text/plain' });
      response.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    healthUrl = `http://127.0.0.1:${address.port}/health`;

    app = await buildApp({
      config: {
        databasePath: join(dir, 'test.db'),
        logLevel: 'silent',
        healthCheckEnabled: true,
        healthCheckTimeoutMs: 1_000,
        healthCheckConcurrency: 2,
      },
      logger: false,
    });
    session = await registerAdmin(app);
  });

  afterEach(async () => {
    await app.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  async function createService(slug: string, targetUrl: string, overrides = {}) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/services',
      headers: session.headers,
      payload: {
        slug,
        name: `Service ${slug}`,
        kind: 'command',
        workdir: process.cwd(),
        startCommand: 'sleep 30',
        targetUrl,
        healthcheckIntervalMs: 1_000,
        ...overrides,
      },
    });
    expect(response.statusCode).toBe(201);
    return response.json() as { id: string };
  }

  async function checkHealth(id: string): Promise<ServiceRuntimeDto> {
    const response = await app.inject({
      method: 'POST',
      url: `/api/services/${id}/check-health`,
      headers: session.headers,
    });
    expect(response.statusCode).toBe(200);
    return response.json() as ServiceRuntimeDto;
  }

  it('marks a 2xx endpoint healthy with latency and status message', async () => {
    const service = await createService('healthy-service', healthUrl);

    const runtime = await checkHealth(service.id);
    expect(runtime.health).toBe('healthy');
    expect(runtime.healthLatencyMs).toEqual(expect.any(Number));
    expect(runtime.healthMessage).toBe('HTTP 200');
    expect(runtime.healthCheckedAt).toEqual(expect.any(String));
  });

  it('marks a 5xx endpoint unhealthy', async () => {
    const service = await createService('failing-ui', healthUrl);
    responseStatus = 500;

    const runtime = await checkHealth(service.id);
    expect(runtime.health).toBe('unhealthy');
    expect(runtime.healthMessage).toBe('HTTP 500');
  });

  it('marks an unreachable endpoint unhealthy and surfaces the socket error', async () => {
    const service = await createService('unreachable', 'http://127.0.0.1:59999/');

    const runtime = await checkHealth(service.id);
    expect(runtime.health).toBe('unhealthy');
    expect(runtime.healthLatencyMs).toBeNull();
    expect(runtime.intranet.message).toContain('ECONNREFUSED');
  });

  it('probes intranet and internet URLs independently and aggregates the result', async () => {
    const service = await createService('dual-probe', healthUrl, {
      healthcheckIntranetUrl: healthUrl,
      healthcheckInternetUrl: 'http://127.0.0.1:1/',
    });

    const runtime = await checkHealth(service.id);
    expect(runtime.intranet).toMatchObject({ url: healthUrl, health: 'healthy' });
    expect(runtime.internet.health).toBe('unhealthy');
    expect(runtime.internet.url).toBe('http://127.0.0.1:1/');
    expect(runtime.health).toBe('unhealthy');
    expect(runtime.healthMessage).toContain('intranet');
    expect(runtime.healthMessage).toContain('internet');
  });

  it('stays healthy when both intranet and internet probes succeed', async () => {
    const service = await createService('dual-healthy', healthUrl, {
      healthcheckIntranetUrl: healthUrl,
      healthcheckInternetUrl: healthUrl,
    });

    const runtime = await checkHealth(service.id);
    expect(runtime.intranet.health).toBe('healthy');
    expect(runtime.internet.health).toBe('healthy');
    expect(runtime.health).toBe('healthy');
    expect(runtime.healthMessage).toBe('intranet: HTTP 200 · internet: HTTP 200');
  });

  it('polls automatically on the per-service interval', async () => {
    const service = await createService('auto-service', healthUrl);

    const deadline = Date.now() + 5_000;
    let runtime: ServiceRuntimeDto | undefined;

    while (Date.now() < deadline) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/services/${service.id}/runtime`,
        headers: { cookie: session.cookie },
      });
      runtime = response.json() as ServiceRuntimeDto;
      if (runtime.health === 'healthy') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    expect(runtime?.health).toBe('healthy');
    expect(runtime?.healthCheckedAt).toEqual(expect.any(String));
  });
});
