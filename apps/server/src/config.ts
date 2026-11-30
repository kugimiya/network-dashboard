import 'dotenv/config';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';

const booleanEnv = z.enum(['true', 'false']);

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_PATH: z.string().min(1).default('./data/dashboard.db'),
  MIGRATIONS_PATH: z.string().min(1).default('./drizzle'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  LOG_BUFFER_LINES: z.coerce.number().int().min(50).max(10_000).default(500),
  HEALTH_CHECK_ENABLED: booleanEnv.optional(),
  HEALTH_CHECK_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(3_000),
  HEALTH_CHECK_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
  WEB_DIST_PATH: z.string().min(1).default('../web/dist'),

  // Public hostnames. When PROXY_HOST is set, the reverse proxy is only served on that
  // host (a separate origin), which isolates proxied apps from the dashboard session.
  DASHBOARD_HOST: z.string().min(1).optional(),
  PROXY_HOST: z.string().min(1).optional(),
  PROXY_PROTOCOL: z.enum(['http', 'https']).optional(),
  PROXY_SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(12),

  // Reverse-proxy / TLS handling.
  TRUST_PROXY: booleanEnv.optional(),
  COOKIE_SECURE: booleanEnv.optional(),

  // Hard-disable first-run registration (use when the admin is provisioned out of band).
  SETUP_DISABLED: booleanEnv.optional(),

  // Secrets at rest and SSH host key verification.
  SECRET_KEY_PATH: z.string().min(1).optional(),
  SSH_KNOWN_HOSTS_PATH: z.string().min(1).optional(),
  SSH_HOST_KEY_POLICY: z.enum(['strict', 'accept-new']).optional(),
});

export interface AppConfig {
  port: number;
  host: string;
  logLevel: string;
  databasePath: string;
  migrationsPath: string;
  nodeEnv: 'development' | 'production' | 'test';
  sessionTtlDays: number;
  logBufferLines: number;
  healthCheckEnabled: boolean;
  healthCheckTimeoutMs: number;
  healthCheckConcurrency: number;
  webDistPath: string;
  dashboardHost: string | null;
  proxyHost: string | null;
  proxyProtocol: 'http' | 'https';
  proxySessionTtlMs: number;
  trustProxy: boolean;
  cookieSecure: boolean;
  setupDisabled: boolean;
  secretKeyPath: string;
  sshKnownHostsPath: string;
  sshHostKeyPolicy: 'strict' | 'accept-new';
}

function defaultDataDir(databasePath: string): string {
  return databasePath === ':memory:' ? '.' : dirname(resolve(databasePath));
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const env = envSchema.parse(process.env);
  const baseNodeEnv = overrides.nodeEnv ?? env.NODE_ENV;
  const isProduction = baseNodeEnv === 'production';
  const cookieSecure =
    overrides.cookieSecure ??
    (env.COOKIE_SECURE !== undefined ? env.COOKIE_SECURE === 'true' : isProduction);

  const envConfig: AppConfig = {
    port: env.PORT,
    host: env.HOST,
    logLevel: env.LOG_LEVEL,
    databasePath: env.DATABASE_PATH,
    migrationsPath: env.MIGRATIONS_PATH,
    nodeEnv: env.NODE_ENV,
    sessionTtlDays: env.SESSION_TTL_DAYS,
    logBufferLines: env.LOG_BUFFER_LINES,
    healthCheckEnabled:
      env.HEALTH_CHECK_ENABLED !== undefined
        ? env.HEALTH_CHECK_ENABLED === 'true'
        : env.NODE_ENV !== 'test',
    healthCheckTimeoutMs: env.HEALTH_CHECK_TIMEOUT_MS,
    healthCheckConcurrency: env.HEALTH_CHECK_CONCURRENCY,
    webDistPath: env.WEB_DIST_PATH,
    dashboardHost: env.DASHBOARD_HOST ?? null,
    proxyHost: env.PROXY_HOST ?? null,
    proxyProtocol: env.PROXY_PROTOCOL ?? (isProduction ? 'https' : 'http'),
    proxySessionTtlMs: env.PROXY_SESSION_TTL_HOURS * 3_600_000,
    trustProxy: env.TRUST_PROXY !== undefined ? env.TRUST_PROXY === 'true' : false,
    cookieSecure,
    setupDisabled: env.SETUP_DISABLED === 'true',
    secretKeyPath: env.SECRET_KEY_PATH ?? '',
    sshKnownHostsPath: env.SSH_KNOWN_HOSTS_PATH ?? '',
    sshHostKeyPolicy:
      env.SSH_HOST_KEY_POLICY ?? (isProduction ? 'strict' : 'accept-new'),
  };

  const config: AppConfig = { ...envConfig, ...overrides };

  // Derive key/known-hosts locations from the *effective* database path so tests and
  // non-default deployments keep them next to the database rather than in the source tree.
  const dataDir = defaultDataDir(config.databasePath);
  if (!env.SECRET_KEY_PATH && overrides.secretKeyPath === undefined) {
    config.secretKeyPath = join(dataDir, 'secret.key');
  }
  if (!env.SSH_KNOWN_HOSTS_PATH && overrides.sshKnownHostsPath === undefined) {
    config.sshKnownHostsPath = join(dataDir, 'known_hosts');
  }
  if (overrides.nodeEnv !== undefined && env.SSH_HOST_KEY_POLICY === undefined) {
    config.sshHostKeyPolicy = overrides.nodeEnv === 'production' ? 'strict' : 'accept-new';
  }

  if (isProduction && env.COOKIE_SECURE === 'false') {
    throw new Error('COOKIE_SECURE=false is not allowed when NODE_ENV=production');
  }

  return config;
}
