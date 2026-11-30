import type { ServiceDto } from '@nd/shared';
import type { AppDb } from '../../db/client.js';
import type { HealthScope, ProcessManager } from '../process/manager.js';
import { listServices } from '../services/repository.js';

interface ProbeTarget {
  scope: HealthScope;
  url: string;
}

/** The intranet probe falls back to the proxy target URL for older services. */
function probeTargets(service: ServiceDto): ProbeTarget[] {
  const targets: ProbeTarget[] = [];
  const intranet = service.healthcheckIntranetUrl ?? service.targetUrl;
  if (intranet) {
    targets.push({ scope: 'intranet', url: intranet });
  }
  if (service.healthcheckInternetUrl) {
    targets.push({ scope: 'internet', url: service.healthcheckInternetUrl });
  }
  return targets;
}

export interface HealthMonitorOptions {
  timeoutMs: number;
  concurrency: number;
  tickMs?: number;
}

/**
 * Polls HTTP endpoints for enabled services. A single timer drives all probes, with each
 * service throttled by its own `healthcheckIntervalMs` and a small worker pool.
 */
export class HealthMonitor {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private readonly lastChecked = new Map<string, number>();
  private readonly timeoutMs: number;
  private readonly concurrency: number;
  private readonly tickMs: number;

  constructor(
    private readonly db: AppDb,
    private readonly manager: ProcessManager,
    options: HealthMonitorOptions,
  ) {
    this.timeoutMs = options.timeoutMs;
    this.concurrency = options.concurrency;
    this.tickMs = options.tickMs ?? 1_000;
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickMs);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.lastChecked.clear();
  }

  async checkService(service: ServiceDto): Promise<void> {
    const targets = probeTargets(service);
    if (targets.length === 0) {
      return;
    }

    this.lastChecked.set(service.id, Date.now());
    await Promise.all(targets.map((target) => this.probe(service.id, target)));
  }

  private describeError(error: unknown): string {
    if (!(error instanceof Error)) {
      return String(error);
    }
    if (error.name === 'TimeoutError') {
      return `Timed out after ${this.timeoutMs}ms`;
    }
    // fetch() hides the real socket error in `cause`; surface the code (EHOSTUNREACH, ECONNREFUSED…).
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    const detail = cause?.code ?? cause?.message;
    return detail ? `${error.message} (${detail})` : error.message;
  }

  private async probe(serviceId: string, target: ProbeTarget): Promise<void> {
    const startedAt = performance.now();

    try {
      const response = await fetch(target.url, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: { 'user-agent': 'network-dashboard-health/0.1' },
      });

      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      try {
        await response.body?.cancel();
      } catch {
        // body already closed
      }

      const healthy = response.status >= 200 && response.status < 400;
      this.manager.recordHealth(serviceId, target.scope, {
        url: target.url,
        health: healthy ? 'healthy' : 'unhealthy',
        latencyMs,
        message: `HTTP ${response.status}`,
        checkedAt: new Date(),
      });
    } catch (error) {
      this.manager.recordHealth(serviceId, target.scope, {
        url: target.url,
        health: 'unhealthy',
        latencyMs: null,
        message: this.describeError(error),
        checkedAt: new Date(),
      });
    }
  }

  private async tick(): Promise<void> {
    if (this.ticking) {
      return;
    }
    this.ticking = true;

    try {
      const now = Date.now();
      const due = listServices(this.db).filter((service) => {
        if (!service.enabled) {
          return false;
        }
        if (
          !(service.healthcheckIntranetUrl ?? service.targetUrl) &&
          !service.healthcheckInternetUrl
        ) {
          return false;
        }
        const last = this.lastChecked.get(service.id) ?? 0;
        return now - last >= service.healthcheckIntervalMs;
      });

      const queue = [...due];
      const workers = Math.min(this.concurrency, queue.length);

      await Promise.all(
        Array.from({ length: workers }, async () => {
          for (;;) {
            const service = queue.shift();
            if (!service) {
              return;
            }
            await this.checkService(service);
          }
        }),
      );
    } finally {
      this.ticking = false;
    }
  }
}
