import type { DashboardResponse } from '@nd/shared';
import type { FastifyInstance } from 'fastify';
import { collectMachineMetrics } from '../machines/metrics.js';
import { getMachineRowById, listMachines } from '../machines/repository.js';

/**
 * Overview page data: only machines opted into the dashboard. Metrics are collected live over
 * SSH on each request; the client polls this endpoint.
 */
export async function dashboardRoutes(app: FastifyInstance): Promise<void> {
  app.get('/dashboard', async () => {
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

    return payload;
  });
}
