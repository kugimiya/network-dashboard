import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { registerAdmin, type AdminSession } from '../../test-utils/auth.js';

const commandService = {
  slug: 'jellyfin',
  name: 'Jellyfin',
  description: 'Media server',
  kind: 'command',
  workdir: '/opt/jellyfin',
  startCommand: 'jellyfin --nowebclient',
  targetUrl: 'http://192.168.1.10:8096',
  healthcheckIntervalMs: 10_000,
};

const composeService = {
  slug: 'gitea',
  name: 'Gitea',
  kind: 'docker_compose',
  workdir: '/srv/gitea',
  composeService: 'server',
  targetUrl: 'http://192.168.1.10:3000',
};

const giteaStack = {
  slug: 'gitea-stack',
  name: 'Gitea stack',
  workdir: '/srv/gitea',
  composeFile: '/srv/gitea/docker-compose.yml',
  projectName: 'gitea',
};

describe('services API', () => {
  let app: FastifyInstance;
  let dir: string;
  let session: AdminSession;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nd-test-'));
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

  async function createStack(overrides: Record<string, unknown> = {}) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/stacks',
      payload: { ...giteaStack, ...overrides },
      headers: session.headers,
    });
    expect(response.statusCode).toBe(201);
    return response.json() as { id: string; composeFile: string };
  }

  it('reports health without authentication', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('creates, reads, lists, patches and deletes a command service', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: commandService,
      headers: session.headers,
    });
    expect(created.statusCode).toBe(201);
    const service = created.json();

    expect(service).toMatchObject({
      slug: 'jellyfin',
      kind: 'command',
      startCommand: 'jellyfin --nowebclient',
      stopCommand: null,
      composeFile: null,
      enabled: true,
    });
    expect(service.id).toEqual(expect.any(String));

    const fetched = await app.inject({
      method: 'GET',
      url: `/api/services/${service.id}`,
      headers: { cookie: session.cookie },
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json().name).toBe('Jellyfin');

    const list = await app.inject({
      method: 'GET',
      url: '/api/services',
      headers: { cookie: session.cookie },
    });
    expect(list.json()).toHaveLength(1);

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/services/${service.id}`,
      payload: { name: 'Jellyfin Media', enabled: false },
      headers: session.headers,
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ name: 'Jellyfin Media', enabled: false });

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/services/${service.id}`,
      headers: session.headers,
    });
    expect(deleted.statusCode).toBe(204);

    const missing = await app.inject({
      method: 'GET',
      url: `/api/services/${service.id}`,
      headers: { cookie: session.cookie },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('creates a docker compose service from a stack without duplicating compose fields', async () => {
    const stack = await createStack();

    const created = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: { ...composeService, composeStackId: stack.id },
      headers: session.headers,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      kind: 'docker_compose',
      showOnDashboard: true,
      composeStackId: stack.id,
      composeFile: '/srv/gitea/docker-compose.yml',
      composeProjectName: 'gitea',
      composeService: 'server',
      startCommand: null,
      stopCommand: null,
    });
  });

  it('rejects a compose service that references a missing stack', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: { ...composeService, composeStackId: 'does-not-exist' },
      headers: session.headers,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('STACK_NOT_FOUND');
  });

  it('can switch kind when the patch is complete', async () => {
    const stack = await createStack({ slug: 'jellyfin-stack', composeFile: '/srv/jellyfin/compose.yml' });
    const created = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: commandService,
      headers: session.headers,
    });
    const { id } = created.json();

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/services/${id}`,
      payload: { kind: 'docker_compose', composeStackId: stack.id },
      headers: session.headers,
    });

    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({
      kind: 'docker_compose',
      composeStackId: stack.id,
      composeFile: '/srv/jellyfin/compose.yml',
      startCommand: null,
    });
  });

  it('rejects invalid input and duplicate slugs', async () => {
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: { ...commandService, startCommand: undefined },
      headers: session.headers,
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('VALIDATION_ERROR');

    await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: commandService,
      headers: session.headers,
    });
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: commandService,
      headers: session.headers,
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('SLUG_TAKEN');
  });

  it('rejects unknown fields and invalid target URLs', async () => {
    const unknownField = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: { ...commandService, nope: true },
      headers: session.headers,
    });
    expect(unknownField.statusCode).toBe(400);

    const badUrl = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: { ...commandService, slug: 'other', targetUrl: 'ftp://example.com' },
      headers: session.headers,
    });
    expect(badUrl.statusCode).toBe(400);
  });

  it('requires authentication and a CSRF token for mutations', async () => {
    const anonymous = await app.inject({ method: 'GET', url: '/api/services' });
    expect(anonymous.statusCode).toBe(401);

    const noCsrf = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: commandService,
      headers: { cookie: session.cookie },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(noCsrf.json().error.code).toBe('CSRF_FAILED');

    const badCsrf = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: commandService,
      headers: { cookie: session.cookie, 'x-csrf-token': 'nope' },
    });
    expect(badCsrf.statusCode).toBe(403);
  });
});
