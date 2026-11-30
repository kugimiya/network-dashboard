import type { AppConfig } from '../config.js';
import type { AppDb } from '../db/client.js';
import type { AuthContext } from '../modules/auth/service.js';
import type { HealthMonitor } from '../modules/health/monitor.js';
import type { ProcessManager } from '../modules/process/manager.js';

declare module 'fastify' {
  interface FastifyInstance {
    db: AppDb;
    appConfig: AppConfig;
    processManager: ProcessManager;
    healthMonitor: HealthMonitor;
  }

  interface FastifyRequest {
    auth: AuthContext | null;
  }
}
