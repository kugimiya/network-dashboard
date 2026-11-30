import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { machines } from '../../db/schema.js';
import { getMachineRowById } from './repository.js';
import { registerAdmin, type AdminSession } from '../../test-utils/auth.js';

describe('machine secrets at rest', () => {
  let app: FastifyInstance;
  let dir: string;
  let session: AdminSession;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nd-secrets-test-'));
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

  it('encrypts SSH and sudo secrets in the database but decrypts them internally', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/machines',
      payload: {
        name: 'nas',
        localIp: '192.168.1.20',
        username: 'admin',
        authType: 'password',
        password: 'secret-password',
        sudoPassword: 'sudo-pass',
      },
      headers: session.headers,
    });
    expect(response.statusCode).toBe(201);
    const id = response.json().id as string;

    const [raw] = app.db.select().from(machines).all();
    expect(raw?.password).toMatch(/^enc:v1:/);
    expect(raw?.password).not.toContain('secret-password');
    expect(raw?.sudoPassword).toMatch(/^enc:v1:/);

    const decrypted = getMachineRowById(app.db, id);
    expect(decrypted?.password).toBe('secret-password');
    expect(decrypted?.sudoPassword).toBe('sudo-pass');

    const list = await app.inject({
      method: 'GET',
      url: '/api/machines',
      headers: { cookie: session.cookie },
    });
    expect(list.body).not.toContain('secret-password');
    expect(list.body).not.toContain('enc:v1:');
  });
});
