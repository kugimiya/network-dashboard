import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { registerAdmin, type AdminSession } from '../../test-utils/auth.js';

const passwordMachine = {
  name: 'nas',
  description: 'NAS in the basement',
  localIp: '192.168.1.20',
  username: 'admin',
  sshPort: 22,
  authType: 'password',
  password: 'secret-password',
  sudoPassword: 'sudo-pass',
  labels: ['storage', 'home'],
};

const keyMachine = {
  name: 'mini',
  description: 'Mac mini',
  localIp: '192.168.1.30',
  username: 'deploy',
  authType: 'key',
  privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n-----END OPENSSH PRIVATE KEY-----',
  labels: ['compute'],
};

describe('machines API', () => {
  let app: FastifyInstance;
  let dir: string;
  let session: AdminSession;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nd-machines-test-'));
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

  async function createMachine(overrides: Record<string, unknown> = {}) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/machines',
      payload: { ...passwordMachine, ...overrides },
      headers: session.headers,
    });
    expect(response.statusCode).toBe(201);
    return response.json() as { id: string; name: string };
  }

  it('creates password and key machines without leaking secrets', async () => {
    const password = await createMachine();
    const key = await createMachine({ ...keyMachine, name: 'mini' });

    expect(password).toMatchObject({
      name: 'nas',
      localIp: '192.168.1.20',
      os: 'linux',
      authType: 'password',
      labels: ['storage', 'home'],
      showOnDashboard: true,
      metrics: ['cpu', 'memory', 'load', 'storage', 'temperature', 'uptime'],
      hasPassword: true,
      hasPrivateKey: false,
      hasSudoPassword: true,
    });
    expect(key).toMatchObject({ authType: 'key', hasPrivateKey: true, hasPassword: false });

    const list = await app.inject({
      method: 'GET',
      url: '/api/machines',
      headers: { cookie: session.cookie },
    });
    expect(list.statusCode).toBe(200);
    const body = list.body;
    expect(body).not.toContain('secret-password');
    expect(body).not.toContain('sudo-pass');
    expect(body).not.toContain('BEGIN OPENSSH');
  });

  it('requires the secret that matches the auth type', async () => {
    const noPassword = await app.inject({
      method: 'POST',
      url: '/api/machines',
      payload: { ...passwordMachine, password: null },
      headers: session.headers,
    });
    expect(noPassword.statusCode).toBe(400);
    expect(noPassword.json().error.code).toBe('VALIDATION_ERROR');

    const noKey = await app.inject({
      method: 'POST',
      url: '/api/machines',
      payload: { ...keyMachine, name: 'no-key', privateKey: null },
      headers: session.headers,
    });
    expect(noKey.statusCode).toBe(400);
  });

  it('updates fields, preserves untouched secrets and switches auth type', async () => {
    const machine = await createMachine();

    const renamed = await app.inject({
      method: 'PATCH',
      url: `/api/machines/${machine.id}`,
      payload: { name: 'nas-2', labels: ['storage'] },
      headers: session.headers,
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({
      name: 'nas-2',
      labels: ['storage'],
      authType: 'password',
      hasPassword: true,
    });

    const switched = await app.inject({
      method: 'PATCH',
      url: `/api/machines/${machine.id}`,
      payload: {
        authType: 'key',
        privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nnew\n-----END OPENSSH PRIVATE KEY-----',
      },
      headers: session.headers,
    });
    expect(switched.statusCode).toBe(200);
    expect(switched.json()).toMatchObject({
      authType: 'key',
      hasPassword: false,
      hasPrivateKey: true,
    });

    const missingKey = await app.inject({
      method: 'PATCH',
      url: `/api/machines/${machine.id}`,
      payload: { authType: 'password' },
      headers: session.headers,
    });
    expect(missingKey.statusCode).toBe(400);
  });

  it('rejects duplicate names and unknown machines on relations', async () => {
    await createMachine();

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/machines',
      payload: { ...passwordMachine, localIp: '192.168.1.21' },
      headers: session.headers,
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('NAME_TAKEN');

    const stack = await app.inject({
      method: 'POST',
      url: '/api/stacks',
      payload: {
        slug: 'missing-machine-stack',
        name: 'Missing machine',
        workdir: '/srv/app',
        composeFile: '/srv/app/docker-compose.yml',
        machineId: 'nope',
      },
      headers: session.headers,
    });
    expect(stack.statusCode).toBe(400);
    expect(stack.json().error.code).toBe('MACHINE_NOT_FOUND');
  });

  it('accepts the OS field and reports a failed restart on an unreachable host', async () => {
    const machine = await createMachine({
      name: 'win-box',
      os: 'windows',
      localIp: '127.0.0.1',
      sshPort: 1,
    });
    expect(machine).toMatchObject({ os: 'windows' });

    const restart = await app.inject({
      method: 'POST',
      url: `/api/machines/${machine.id}/restart`,
      headers: session.headers,
    });
    expect(restart.statusCode).toBe(502);
    expect(restart.json().error.code).toBe('RESTART_FAILED');
  });

  it('links a stack to a machine and exposes it through its compose services', async () => {
    const machine = await createMachine();

    const stack = await app.inject({
      method: 'POST',
      url: '/api/stacks',
      payload: {
        slug: 'nas-stack',
        name: 'NAS stack',
        workdir: '/srv/nas',
        composeFile: '/srv/nas/docker-compose.yml',
        machineId: machine.id,
      },
      headers: session.headers,
    });
    expect(stack.statusCode).toBe(201);
    expect(stack.json()).toMatchObject({ machineId: machine.id });

    const service = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: {
        slug: 'nas-web',
        name: 'NAS web',
        kind: 'docker_compose',
        workdir: '/srv/nas',
        composeStackId: stack.json().id,
        composeService: 'web',
        targetUrl: 'http://192.168.1.20:8080',
      },
      headers: session.headers,
    });
    expect(service.statusCode).toBe(201);
    expect(service.json()).toMatchObject({ machineId: machine.id, composeStackId: stack.json().id });
  });

  it('links command services to a machine and refuses to delete a used machine', async () => {
    const machine = await createMachine();

    const service = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: {
        slug: 'nas-agent',
        name: 'NAS agent',
        kind: 'command',
        workdir: '/srv/agent',
        startCommand: 'sleep 30',
        targetUrl: 'http://192.168.1.20:9000',
        machineId: machine.id,
      },
      headers: session.headers,
    });
    expect(service.statusCode).toBe(201);
    expect(service.json()).toMatchObject({ machineId: machine.id });

    const blocked = await app.inject({
      method: 'DELETE',
      url: `/api/machines/${machine.id}`,
      headers: session.headers,
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('MACHINE_IN_USE');

    await app.inject({
      method: 'DELETE',
      url: `/api/services/${service.json().id}`,
      headers: session.headers,
    });

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/machines/${machine.id}`,
      headers: session.headers,
    });
    expect(deleted.statusCode).toBe(204);
  });
});
