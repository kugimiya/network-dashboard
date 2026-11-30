import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { registerAdmin, type AdminSession } from '../../test-utils/auth.js';

const stackInput = {
  slug: 'home-stack',
  name: 'Home stack',
  description: 'Two web services in one compose file',
  workdir: '/srv/home',
  composeFile: '/srv/home/docker-compose.yml',
  projectName: 'home',
};

describe('compose stacks API', () => {
  let app: FastifyInstance;
  let dir: string;
  let session: AdminSession;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nd-stacks-test-'));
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
      payload: { ...stackInput, ...overrides },
      headers: session.headers,
    });
    expect(response.statusCode).toBe(201);
    return response.json() as { id: string };
  }

  it('creates, lists, reads, patches and deletes an unused stack', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/stacks',
      payload: stackInput,
      headers: session.headers,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      ...stackInput,
      id: expect.any(String),
      createdAt: expect.any(String),
    });

    const { id } = created.json();

    const list = await app.inject({
      method: 'GET',
      url: '/api/stacks',
      headers: { cookie: session.cookie },
    });
    expect(list.json()).toHaveLength(1);

    const fetched = await app.inject({
      method: 'GET',
      url: `/api/stacks/${id}`,
      headers: { cookie: session.cookie },
    });
    expect(fetched.json().name).toBe('Home stack');

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/stacks/${id}`,
      payload: { name: 'Renamed stack', projectName: 'home-2' },
      headers: session.headers,
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ name: 'Renamed stack', projectName: 'home-2' });

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/stacks/${id}`,
      headers: session.headers,
    });
    expect(deleted.statusCode).toBe(204);

    const missing = await app.inject({
      method: 'GET',
      url: `/api/stacks/${id}`,
      headers: { cookie: session.cookie },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('rejects duplicate slugs and invalid project names', async () => {
    await createStack();

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/stacks',
      payload: stackInput,
      headers: session.headers,
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('SLUG_TAKEN');

    const badProject = await app.inject({
      method: 'POST',
      url: '/api/stacks',
      payload: { ...stackInput, slug: 'other', projectName: 'Bad Name!' },
      headers: session.headers,
    });
    expect(badProject.statusCode).toBe(400);
  });

  it('refuses to delete a stack that services were created from', async () => {
    const stack = await createStack();

    const service = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: {
        slug: 'home-web',
        name: 'Home web',
        kind: 'docker_compose',
        workdir: '/srv/home',
        composeStackId: stack.id,
        composeService: 'web',
        targetUrl: 'http://192.168.1.20:8080',
      },
      headers: session.headers,
    });
    expect(service.statusCode).toBe(201);

    const blocked = await app.inject({
      method: 'DELETE',
      url: `/api/stacks/${stack.id}`,
      headers: session.headers,
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('STACK_IN_USE');

    await app.inject({
      method: 'DELETE',
      url: `/api/services/${service.json().id}`,
      headers: session.headers,
    });

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/stacks/${stack.id}`,
      headers: session.headers,
    });
    expect(deleted.statusCode).toBe(204);
  });

  it('lets two web services share one stack and resolves its compose file', async () => {
    const stack = await createStack();

    const base = {
      kind: 'docker_compose',
      workdir: '/srv/home',
      composeStackId: stack.id,
      targetUrl: 'http://192.168.1.20:8080',
    };

    const web = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: { ...base, slug: 'home-web', name: 'Home web', composeService: 'web' },
      headers: session.headers,
    });
    const api = await app.inject({
      method: 'POST',
      url: '/api/services',
      payload: { ...base, slug: 'home-api', name: 'Home API', composeService: 'api' },
      headers: session.headers,
    });

    expect(web.statusCode).toBe(201);
    expect(api.statusCode).toBe(201);
    expect(web.json()).toMatchObject({
      composeStackId: stack.id,
      composeService: 'web',
      composeFile: '/srv/home/docker-compose.yml',
      composeProjectName: 'home',
    });
    expect(api.json()).toMatchObject({
      composeStackId: stack.id,
      composeService: 'api',
      composeFile: '/srv/home/docker-compose.yml',
    });
  });

  it('requires authentication and CSRF for stack mutations', async () => {
    const anonymous = await app.inject({ method: 'GET', url: '/api/stacks' });
    expect(anonymous.statusCode).toBe(401);

    const noCsrf = await app.inject({
      method: 'POST',
      url: '/api/stacks',
      payload: stackInput,
      headers: { cookie: session.cookie },
    });
    expect(noCsrf.statusCode).toBe(403);
  });
});
