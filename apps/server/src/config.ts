import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_PATH: z.string().min(1).default('./data/dashboard.db'),
  MIGRATIONS_PATH: z.string().min(1).default('./drizzle'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  LOG_BUFFER_LINES: z.coerce.number().int().min(50).max(10_000).default(500),
  HEALTH_CHECK_ENABLED: z.enum(['true', 'false']).optional(),
  HEALTH_CHECK_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(3_000),
  HEALTH_CHECK_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
  WEB_DIST_PATH: z.string().min(1).default('../web/dist'),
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
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const env = envSchema.parse(process.env);

  return {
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
    ...overrides,
  };
}
