import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { registerAdmin, type AdminSession } from '../../test-utils/auth.js';

const baseMachine = {
  name: 'hidden-box',
  description: 'Not on dashboard by default',
  localIp: '127.0.0.1',
  username: 'root',
  sshPort: 1,
  authType: 'password',
  password: 'secret',
  labels: [],
  showOnDashboard: false,
  metrics: ['cpu', 'memory'],
};

describe('dashboard API', () => {
  let app: FastifyInstance;
  let dir: string;
  let session: AdminSession;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nd-dashboard-test-'));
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
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('requires authentication', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/dashboard' });
    expect(response.statusCode).toBe(401);
  });

  it('omits machines that are not pinned to the dashboard', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/machines',
      payload: baseMachine,
      headers: session.headers,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().showOnDashboard).toBe(false);

    const response = await app.inject({
      method: 'GET',
      url: '/api/dashboard',
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().machines).toEqual([]);
  });

  it('reports an unreachable pinned machine as offline without failing the page', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/machines',
      payload: { ...baseMachine, showOnDashboard: true },
      headers: session.headers,
    });
    const { id } = created.json();

    const response = await app.inject({
      method: 'GET',
      url: '/api/dashboard',
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(200);
    const [machine] = response.json().machines;
    expect(machine).toMatchObject({
      id,
      name: 'hidden-box',
      status: 'offline',
      liveMetrics: null,
      metrics: ['cpu', 'memory'],
    });
    expect(machine.metricsError).toEqual(expect.any(String));
  });
});
