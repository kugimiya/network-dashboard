import type { LogsResponse, ServiceRuntimeDto } from '@nd/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError } from '../../lib/errors.js';
import { getMachineRowById } from '../machines/repository.js';
import { getServiceById, listServices } from '../services/repository.js';
import { fetchComposeLogs, newerThanCursor } from './docker-logs.js';

const DOCKER_LOG_TAIL = 512;
const DOCKER_LOG_POLL_MS = 1_000;
/** EventSource auto-reconnects after this, so a forgotten tab cannot poll forever. */
const DOCKER_LOG_STREAM_LIFETIME_MS = 10 * 60_000;

const logsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(2000).default(200),
});

function requireService(app: FastifyInstance, id: string) {
  const service = getServiceById(app.db, id);
  if (!service) {
    throw new HttpError(404, 'NOT_FOUND', 'Service not found');
  }
  return service;
}

export async function processRoutes(app: FastifyInstance): Promise<void> {
  app.get('/runtimes', async () => {
    return listServices(app.db).map((service) => app.processManager.getRuntime(service.id));
  });

  app.get('/services/:id/runtime', async (request) => {
    const { id } = request.params as { id: string };
    requireService(app, id);
    return app.processManager.getRuntime(id);
  });

  app.get('/services/:id/logs', async (request) => {
    const { id } = request.params as { id: string };
    const { limit } = logsQuerySchema.parse(request.query);
    requireService(app, id);

    const response: LogsResponse = { logs: app.processManager.getLogs(id, limit) };
    return response;
  });

  app.post('/services/:id/start', async (request, reply) => {
    const { id } = request.params as { id: string };
    const service = requireService(app, id);

    // Sync validation (409) followed by a background runner; state arrives over SSE.
    void app.processManager.start(service);

    return reply.code(202).send(app.processManager.getRuntime(id));
  });

  app.post('/services/:id/stop', async (request, reply) => {
    const { id } = request.params as { id: string };
    const service = requireService(app, id);

    void app.processManager.stop(service);

    return reply.code(202).send(app.processManager.getRuntime(id));
  });

  app.post('/services/:id/restart', async (request, reply) => {
    const { id } = request.params as { id: string };
    const service = requireService(app, id);

    void app.processManager.restart(service);

    return reply.code(202).send(app.processManager.getRuntime(id));
  });

  app.post('/services/:id/check-health', async (request) => {
    const { id } = request.params as { id: string };
    const service = requireService(app, id);

    await app.healthMonitor.checkService(service);
    return app.processManager.getRuntime(id);
  });

  app.get('/services/:id/docker-logs/stream', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const service = requireService(app, id);

    if (service.kind !== 'docker_compose') {
      throw new HttpError(
        409,
        'NOT_COMPOSE',
        'Container logs are only available for docker-compose services',
      );
    }

    const machine = service.machineId ? getMachineRowById(app.db, service.machineId) : undefined;

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let closed = false;
    let polling = false;
    let cursor: string | null = null;
    let lastError: string | null = null;
    let heartbeat: NodeJS.Timeout | null = null;
    let poller: NodeJS.Timeout | null = null;
    let lifetime: NodeJS.Timeout | null = null;

    const write = (event: string, data: unknown): void => {
      if (!closed && !raw.writableEnded) {
        raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    const cleanup = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      if (poller) {
        clearInterval(poller);
      }
      if (heartbeat) {
        clearInterval(heartbeat);
      }
      if (lifetime) {
        clearTimeout(lifetime);
      }
    };

    request.raw.on('close', cleanup);
    raw.on('close', cleanup);

    const initial = await fetchComposeLogs(service, machine, { tail: DOCKER_LOG_TAIL });
    if (closed) {
      return;
    }

    if (initial.error) {
      lastError = initial.error;
      write('error', { message: initial.error });
    }
    cursor = initial.cursor;
    write('init', { lines: initial.lines });

    const poll = async (): Promise<void> => {
      if (closed || polling) {
        return;
      }
      polling = true;
      try {
        const result = await fetchComposeLogs(service, machine, {
          // Without a timestamp cursor, only ask for the recent window (never re-tail 512).
          since: cursor ?? '1s',
        });
        if (closed) {
          return;
        }
        if (result.error) {
          // Only report a changed error to avoid spamming the panel every second.
          if (result.error !== lastError) {
            lastError = result.error;
            write('error', { message: result.error });
          }
          return;
        }
        lastError = null;
        const fresh = newerThanCursor(result.lines, cursor);
        if (result.cursor) {
          cursor = result.cursor;
        }
        if (fresh.length > 0) {
          write('append', { lines: fresh });
        }
      } finally {
        polling = false;
      }
    };

    poller = setInterval(() => void poll(), DOCKER_LOG_POLL_MS);
    heartbeat = setInterval(() => {
      if (!closed && !raw.writableEnded) {
        raw.write(': ping\n\n');
      }
    }, 15_000);
    lifetime = setTimeout(() => {
      cleanup();
      if (!raw.writableEnded) {
        raw.end();
      }
    }, DOCKER_LOG_STREAM_LIFETIME_MS);
  });

  app.get('/events', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    reply.hijack();

    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const write = (event: string, data: unknown): void => {
      if (!raw.writableEnded) {
        raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    const snapshot: { runtimes: ServiceRuntimeDto[] } = {
      runtimes: listServices(app.db).map((service) => app.processManager.getRuntime(service.id)),
    };
    write('snapshot', snapshot);

    const unsubscribe = app.processManager.subscribe((event) => {
      if (event.type === 'status') {
        write('status', event.runtime);
      } else {
        write('log', { serviceId: event.serviceId, line: event.line });
      }
    });

    const heartbeat = setInterval(() => {
      if (!raw.writableEnded) {
        raw.write(': ping\n\n');
      }
    }, 15_000);

    let closed = false;
    const cleanup = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    };

    request.raw.on('close', cleanup);
    raw.on('close', cleanup);
  });
}
