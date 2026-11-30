import type { FastifyInstance } from 'fastify';
import { SESSION_COOKIE } from '../modules/auth/service.js';

export interface AdminSession {
  cookie: string;
  csrfToken: string;
  userId: string;
  headers: Record<string, string>;
}

/**
 * Registers the first-run super-admin on a fresh database and returns its session.
 * Registration also signs the account in, so tests do not need a separate login.
 */
export async function registerAdmin(
  app: FastifyInstance,
  username = 'admin',
  password = 'test-password',
): Promise<AdminSession> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    payload: { username, password },
  });

  if (response.statusCode !== 201) {
    throw new Error(`Setup failed: ${response.statusCode} ${response.body}`);
  }

  const cookie = response.cookies.find((c) => c.name === SESSION_COOKIE);
  if (!cookie) {
    throw new Error('Setup response did not set a session cookie');
  }

  const body = response.json() as { csrfToken: string; user: { id: string } };
  const cookieHeader = `${cookie.name}=${cookie.value}`;

  return {
    cookie: cookieHeader,
    csrfToken: body.csrfToken,
    userId: body.user.id,
    headers: {
      cookie: cookieHeader,
      'x-csrf-token': body.csrfToken,
    },
  };
}
