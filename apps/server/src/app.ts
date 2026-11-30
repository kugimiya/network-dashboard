import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { loadConfig, type AppConfig } from './config.js';
import { createDb, runMigrations } from './db/client.js';
import { HttpError } from './lib/errors.js';
import { configureHostKeys } from './lib/host-keys.js';
import { initSecrets } from './lib/secrets.js';
import { authRoutes } from './modules/auth/routes.js';
import { dashboardRoutes } from './modules/dashboard/routes.js';
import { HealthMonitor } from './modules/health/monitor.js';
import { ProcessEvents } from './modules/process/events.js';
import { ProcessManager } from './modules/process/manager.js';
import { processRoutes } from './modules/process/routes.js';
import { normalizeHost, registerProxy } from './modules/proxy/proxy.js';
import { servicesRoutes } from './modules/services/routes.js';
import { listServices } from './modules/services/repository.js';
import { getMachineRowById, migratePlaintextSecrets } from './modules/machines/repository.js';
import { machinesRoutes } from './modules/machines/routes.js';
import { stacksRoutes } from './modules/stacks/routes.js';
import { authGuard } from './plugins/auth-guard.js';
import { securityHeaders } from './plugins/security.js';

export interface BuildAppOptions {
  config?: Partial<AppConfig>;
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const config = loadConfig(options.config);
  initSecrets(config.secretKeyPath);
  configureHostKeys({ path: config.sshKnownHostsPath, policy: config.sshHostKeyPolicy });

  const app = Fastify({
    logger: options.logger === false ? false : { level: config.logLevel },
    trustProxy: config.trustProxy,
  });

  if (config.nodeEnv === 'production' && !config.proxyHost) {
    app.log.warn(
      'PROXY_HOST is not set: proxied apps share the dashboard origin, which breaks origin isolation. Set PROXY_HOST for public deployments.',
    );
  }
  if (config.nodeEnv === 'production' && !config.cookieSecure) {
    app.log.warn('COOKIE_SECURE is disabled in production; session cookies will be sent over HTTP.');
  }

  const { db, sqlite } = createDb(config.databasePath);
  runMigrations(db, config.migrationsPath);
  migratePlaintextSecrets(db);

  const webDist = resolve(config.webDistPath);
  const hasWebBuild = existsSync(join(webDist, 'index.html'));

  const processManager = new ProcessManager(new ProcessEvents(), config.logBufferLines, {
    getMachine: (id) => getMachineRowById(db, id),
    listServices: () => listServices(db),
  });
  const healthMonitor = new HealthMonitor(db, processManager, {
    timeoutMs: config.healthCheckTimeoutMs,
    concurrency: config.healthCheckConcurrency,
  });

  app.decorate('db', db);
  app.decorate('appConfig', config);
  app.decorate('processManager', processManager);
  app.decorate('healthMonitor', healthMonitor);

  app.addHook('onClose', async () => {
    healthMonitor.stop();
    processManager.shutdown();
    sqlite.close();
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: error.issues,
        },
      });
    }

    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({
        error: { code: error.code, message: error.message },
      });
    }

    // Let Fastify plugins (e.g. rate limiting) surface their own 4xx status.
    const pluginError = error as { statusCode?: number; code?: string; message?: string };
    if (
      pluginError.statusCode &&
      pluginError.statusCode >= 400 &&
      pluginError.statusCode < 500
    ) {
      return reply.code(pluginError.statusCode).send({
        error: {
          code: pluginError.code ?? 'REQUEST_ERROR',
          message: pluginError.message ?? 'Request failed',
        },
      });
    }

    const sqliteCode = (error as { code?: unknown }).code;
    if (typeof sqliteCode === 'string' && sqliteCode.startsWith('SQLITE_CONSTRAINT')) {
      return reply.code(409).send({
        error: { code: 'CONFLICT', message: 'Resource already exists' },
      });
    }

    request.log.error(error);
    return reply.code(500).send({
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
  });

  // Security audit trail for privileged mutations (visible in structured logs).
  app.addHook('onResponse', async (request, reply) => {
    const path = request.url.split('?')[0] ?? '/';
    const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
    if (!isMutation || !path.startsWith('/api/') || !request.auth) {
      return;
    }
    request.log.info(
      {
        audit: true,
        user: request.auth.user.username,
        method: request.method,
        path,
        status: reply.statusCode,
        ip: request.ip,
      },
      'privileged API mutation',
    );
  });

  if (hasWebBuild) {
    await app.register(fastifyStatic, { root: webDist });
  }

  app.setNotFoundHandler((request, reply) => {
    const path = (request.url.split('?')[0] ?? '/');
    const wantsHtml = request.headers.accept?.includes('text/html') ?? false;
    const proxyHost = config.proxyHost ? normalizeHost(config.proxyHost) : null;

    // The proxy origin only serves /proxy/* and its auth endpoint (handled by hooks).
    if (proxyHost && normalizeHost(request.hostname) === proxyHost) {
      return reply.code(404).send({
        error: { code: 'NOT_FOUND', message: 'Not found' },
      });
    }

    if (
      hasWebBuild &&
      wantsHtml &&
      (request.method === 'GET' || request.method === 'HEAD') &&
      !path.startsWith('/api/') &&
      !path.startsWith('/proxy/')
    ) {
      return reply.sendFile('index.html');
    }

    return reply.code(404).send({
      error: {
        code: 'NOT_FOUND',
        message: `Route ${request.method} ${request.url} not found`,
      },
    });
  });

  // Reconcile compose services with Docker, then start probing health endpoints.
  await processManager.reconcile(listServices(db));
  if (config.healthCheckEnabled) {
    healthMonitor.start();
  }

  await app.register(cookie);
  await app.register(rateLimit, { global: false });

  // Root-scope hooks so they apply to every route registered below.
  await securityHeaders(app);
  await authGuard(app);
  registerProxy(app);

  app.get('/api/health', async () => ({ status: 'ok' as const }));

  await app.register(authRoutes, { prefix: '/api' });
  await app.register(dashboardRoutes, { prefix: '/api' });
  await app.register(machinesRoutes, { prefix: '/api' });
  await app.register(stacksRoutes, { prefix: '/api' });
  await app.register(servicesRoutes, { prefix: '/api' });
  await app.register(processRoutes, { prefix: '/api' });

  return app;
}
