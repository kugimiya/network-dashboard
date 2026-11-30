import { loginRequestSchema, setupRequestSchema, type SessionResponse } from '@nd/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../../lib/errors.js';
import {
  isSetupRequired,
  loginUser,
  logoutSession,
  registerFirstAdmin,
  SESSION_COOKIE,
  sessionCookieOptions,
} from './service.js';

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.get('/auth/setup-status', async () => ({
    needsSetup: isSetupRequired(app.db, app.appConfig),
  }));

  app.post(
    '/auth/setup',
    {
      config: {
        rateLimit: { max: 5, timeWindow: '1 minute' },
      },
    },
    async (request, reply) => {
      if (app.appConfig.setupDisabled) {
        throw new HttpError(403, 'SETUP_DISABLED', 'Account setup is disabled');
      }
      if (!isSetupRequired(app.db, app.appConfig)) {
        throw new HttpError(409, 'SETUP_COMPLETE', 'An account already exists; setup is closed');
      }

      const body = setupRequestSchema.parse(request.body);
      const result = await registerFirstAdmin(
        app.db,
        app.appConfig,
        body.username,
        body.password,
      );

      if (!result) {
        throw new HttpError(409, 'SETUP_COMPLETE', 'An account already exists; setup is closed');
      }

      reply.setCookie(SESSION_COOKIE, result.token, sessionCookieOptions(app.appConfig));

      const response: SessionResponse = {
        user: result.user,
        csrfToken: result.csrfToken,
      };
      return reply.code(201).send(response);
    },
  );

  app.post(
    '/auth/login',
    {
      config: {
        rateLimit: { max: 5, timeWindow: '1 minute' },
      },
    },
    async (request, reply) => {
      const body = loginRequestSchema.parse(request.body);
      const result = await loginUser(app.db, app.appConfig, body.username, body.password);

      if (!result) {
        throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid username or password');
      }

      reply.setCookie(SESSION_COOKIE, result.token, sessionCookieOptions(app.appConfig));

      const response: SessionResponse = {
        user: result.user,
        csrfToken: result.csrfToken,
      };
      return response;
    },
  );

  app.post('/auth/logout', async (request, reply) => {
    if (request.auth) {
      logoutSession(app.db, request.auth.session.id);
    }
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return reply.code(204).send();
  });

  app.get('/auth/me', async (request) => {
    if (!request.auth) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Authentication required');
    }

    const response: SessionResponse = {
      user: request.auth.user,
      csrfToken: request.auth.session.csrfToken,
    };
    return response;
  });
}
