import type { DashboardResponse } from '@nd/shared';
import type { FastifyInstance } from 'fastify';
import { collectMachineMetrics } from '../machines/metrics.js';
import { getMachineRowById, listMachines } from '../machines/repository.js';

const CACHE_TTL_MS = 3_000;

interface CacheEntry {
  at: number;
  data: DashboardResponse;
}

// Per-app cache so SSH fan-out is not triggered by every poll / DoS attempt.
const caches = new WeakMap<FastifyInstance, CacheEntry>();

/**
 * Overview page data: only machines opted into the dashboard. Metrics are collected live over
 * SSH, cached briefly to bound load.
 */
export async function dashboardRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/dashboard',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async () => {
      const cached = caches.get(app);
      if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
        return cached.data;
      }

      const machines = listMachines(app.db).filter((machine) => machine.showOnDashboard);

      const payload: DashboardResponse = {
        machines: await Promise.all(
          machines.map(async (machine) => {
            const row = getMachineRowById(app.db, machine.id);
            if (!row) {
              return {
                ...machine,
                status: 'offline' as const,
                liveMetrics: null,
                metricsError: 'Machine record is missing',
              };
            }
            const collected = await collectMachineMetrics(row);
            return { ...machine, ...collected };
          }),
        ),
      };

      caches.set(app, { at: Date.now(), data: payload });
      return payload;
    },
  );
}
