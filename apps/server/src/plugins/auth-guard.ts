import type { FastifyInstance } from 'fastify';
import { HttpError } from '../lib/errors.js';
import {
  getAuthByToken,
  SESSION_COOKIE,
  verifyCsrfToken,
} from '../modules/auth/service.js';

const PUBLIC_ROUTES = new Set([
  '/api/auth/login',
  '/api/auth/setup',
  '/api/auth/setup-status',
  '/api/health',
]);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function normalizePath(url: string): string {
  const path = url.split('?')[0] ?? '/';
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

function normalizeHost(value: string | undefined | null): string {
  if (!value) {
    return '';
  }
  const withoutScheme = value.split(',')[0]?.trim().replace(/^[a-z]+:\/\//i, '') ?? '';
  if (withoutScheme.startsWith('[')) {
    const end = withoutScheme.indexOf(']');
    return end >= 0 ? withoutScheme.slice(0, end + 1).toLowerCase() : withoutScheme.toLowerCase();
  }
  return withoutScheme.split(':')[0]?.toLowerCase() ?? '';
}

/**
 * Authenticates every /api route (except the public allowlist) from the session cookie and
 * enforces a CSRF token header on mutating requests.
 */
export async function authGuard(app: FastifyInstance): Promise<void> {
  app.decorateRequest('auth', null);

  app.addHook('onRequest', async (request, reply) => {
    const path = normalizePath(request.url);
    const isApi = path.startsWith('/api/');
    const isProxy = path.startsWith('/proxy/');
    const proxyHost = app.appConfig.proxyHost
      ? normalizeHost(app.appConfig.proxyHost)
      : null;

    // The isolated proxy origin authenticates with its own scoped cookie (see proxy module).
    if (proxyHost && normalizeHost(request.hostname) === proxyHost) {
      return;
    }

    // With a dedicated proxy host, the path-based proxy must not exist on the dashboard origin.
    if (proxyHost && isProxy) {
      throw new HttpError(404, 'NOT_FOUND', 'Proxy is served on a separate host');
    }

    if (!isApi && !isProxy) {
      return;
    }
    if (isApi && PUBLIC_ROUTES.has(path)) {
      return;
    }

    const token = request.cookies[SESSION_COOKIE];
    if (!token) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Authentication required');
    }

    const auth = getAuthByToken(app.db, token);
    if (!auth) {
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      throw new HttpError(401, 'UNAUTHENTICATED', 'Session expired or invalid');
    }

    request.auth = auth;

    // Proxied apps manage their own CSRF; SameSite=Lax still protects the session cookie.
    if (isApi && !SAFE_METHODS.has(request.method)) {
      const provided = request.headers['x-csrf-token'];
      if (typeof provided !== 'string' || !verifyCsrfToken(auth.session, provided)) {
        throw new HttpError(403, 'CSRF_FAILED', 'Missing or invalid CSRF token');
      }
    }
  });
}
