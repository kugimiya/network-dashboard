import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { sessions, users } from '../../db/schema.js';
import { createSession } from './repository.js';
import { hashToken, SESSION_COOKIE } from './service.js';
import { registerAdmin } from '../../test-utils/auth.js';

const PASSWORD = 'test-password';

describe('auth', () => {
  let app: FastifyInstance;
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nd-auth-test-'));
    app = await buildApp({
      config: {
        databasePath: join(dir, 'test.db'),
        logLevel: 'silent',
        healthCheckEnabled: false,
      },
      logger: false,
    });
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function setup(payload: unknown) {
    return app.inject({ method: 'POST', url: '/api/auth/setup', payload: payload as object });
  }

  function login(username: string, password: string) {
    return app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username, password },
    });
  }

  it('reports setup as required until the first account exists', async () => {
    const fresh = await app.inject({ method: 'GET', url: '/api/auth/setup-status' });
    expect(fresh.statusCode).toBe(200);
    expect(fresh.json()).toEqual({ needsSetup: true });

    await registerAdmin(app);

    const done = await app.inject({ method: 'GET', url: '/api/auth/setup-status' });
    expect(done.json()).toEqual({ needsSetup: false });
  });

  it('registers the first super-admin and signs them in', async () => {
    const response = await setup({ username: 'owner', password: PASSWORD });

    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body.user).toEqual({ id: expect.any(String), username: 'owner' });
    expect(body.csrfToken).toEqual(expect.any(String));

    const setCookie = response.headers['set-cookie'];
    expect(String(setCookie)).toContain(`${SESSION_COOKIE}=`);
    expect(String(setCookie)).toContain('HttpOnly');
    expect(String(setCookie)).toContain('SameSite=Lax');
    expect(String(setCookie)).toContain('Path=/');

    const created = app.db.select().from(users).all();
    expect(created).toHaveLength(1);
    expect(created[0]?.username).toBe('owner');
    expect(created[0]?.passwordHash).not.toBe(PASSWORD);
  });

  it('closes setup once an account exists', async () => {
    await registerAdmin(app, 'owner');

    const second = await setup({ username: 'intruder', password: PASSWORD });
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe('SETUP_COMPLETE');

    expect(app.db.select().from(users).all()).toHaveLength(1);
  });

  it('rejects weak setup passwords', async () => {
    const response = await setup({ username: 'owner', password: 'short' });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('VALIDATION_ERROR');
    expect(app.db.select().from(users).all()).toHaveLength(0);
  });

  it('logs in with the registered super-admin', async () => {
    await registerAdmin(app, 'owner', PASSWORD);

    const response = await login('owner', PASSWORD);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.user).toEqual({ id: expect.any(String), username: 'owner' });
    expect(body.csrfToken).toEqual(expect.any(String));
    expect(response.cookies.find((c) => c.name === SESSION_COOKIE)).toBeDefined();
  });

  it('rejects wrong credentials', async () => {
    await registerAdmin(app, 'owner', PASSWORD);

    const response = await login('owner', 'wrong-password');
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('INVALID_CREDENTIALS');
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  it('requires a session for /api/auth/me', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(response.statusCode).toBe(401);
  });

  it('returns the current user and CSRF token for a valid session', async () => {
    const session = await registerAdmin(app, 'owner', PASSWORD);

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: session.cookie },
    });

    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({
      user: { id: session.userId, username: 'owner' },
      csrfToken: session.csrfToken,
    });
  });

  it('invalidates the session on logout', async () => {
    const session = await registerAdmin(app);

    const logout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: session.headers,
    });
    expect(logout.statusCode).toBe(204);

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: session.cookie },
    });
    expect(me.statusCode).toBe(401);
  });

  it('rejects a CSRF-less logout', async () => {
    const session = await registerAdmin(app);

    const logout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: session.cookie },
    });
    expect(logout.statusCode).toBe(403);
  });

  it('rejects and deletes an expired session', async () => {
    const session = await registerAdmin(app);
    const token = 'expired-token';
    createSession(app.db, {
      id: hashToken(token),
      userId: session.userId,
      csrfToken: 'csrf',
      createdAt: new Date(Date.now() - 10_000),
      expiresAt: new Date(Date.now() - 5_000),
    });

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${SESSION_COOKIE}=${token}` },
    });
    expect(me.statusCode).toBe(401);

    const remaining = app.db.select().from(sessions).all();
    expect(remaining.map((row) => row.id)).not.toContain(hashToken(token));
  });

  it('rate limits repeated failed logins', async () => {
    await registerAdmin(app, 'owner', PASSWORD);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await login('owner', 'wrong-password');
      expect(response.statusCode).toBe(401);
    }

    const blocked = await login('owner', 'wrong-password');
    expect(blocked.statusCode).toBe(429);
  });

  it('keeps the registered account across restarts and stops asking for setup', async () => {
    await registerAdmin(app, 'owner', PASSWORD);
    await app.close();

    const second = await buildApp({
      config: {
        databasePath: join(dir, 'test.db'),
        logLevel: 'silent',
        healthCheckEnabled: false,
      },
      logger: false,
    });
    app = second;

    const status = await second.inject({ method: 'GET', url: '/api/auth/setup-status' });
    expect(status.json()).toEqual({ needsSetup: false });

    const response = await second.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'owner', password: PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    expect(second.db.select().from(users).all()).toHaveLength(1);
  });
});
