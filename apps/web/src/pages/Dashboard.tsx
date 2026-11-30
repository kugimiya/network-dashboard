import type { DashboardMachine } from '@nd/shared';
import { Link } from 'react-router-dom';
import { useDashboard, useRuntimes, useServices } from '../api/queries.js';
import { StatusBadge } from '../components/StatusBadge.js';

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes <= 0) {
    return '—';
  }
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const exponent = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** exponent;
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[exponent]}`;
}

function percent(used: number | null, total: number | null): number | null {
  if (used === null || total === null || total <= 0) {
    return null;
  }
  return Math.min(100, Math.max(0, Math.round((used / total) * 100)));
}

function formatUptime(seconds: number | null): string {
  if (seconds === null || seconds < 0) {
    return '—';
  }
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) {
    return `${days}d ${hours}h`;
  }
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${minutes}m`;
}

function Meter({ label, value, detail }: { label: string; value: number | null; detail?: string }) {
  const bar = value === null ? 0 : Math.min(100, Math.max(0, value));
  const tone = bar >= 90 ? 'danger' : bar >= 70 ? 'warn' : 'ok';
  return (
    <div className="metric-meter">
      <div className="metric-meter-head">
        <span>{label}</span>
        <span>{value === null ? '—' : `${value}%`}</span>
      </div>
      <div className="meter-track">
        <div className={`meter-fill meter-${tone}`} style={{ width: `${bar}%` }} />
      </div>
      {detail ? <div className="metric-detail">{detail}</div> : null}
    </div>
  );
}

function MachineCard({ machine }: { machine: DashboardMachine }) {
  const metrics = machine.liveMetrics;
  const memoryPercent = percent(metrics?.memoryUsedBytes ?? null, metrics?.memoryTotalBytes ?? null);
  const storagePercent = percent(
    metrics?.storageUsedBytes ?? null,
    metrics?.storageTotalBytes ?? null,
  );
  const enabled = new Set(machine.metrics);
  const online = machine.status === 'online';

  return (
    <article className="service-card machine-card">
      <div className="service-card-head">
        <div>
          <h2>
            <Link to={`/machines/${machine.id}`}>{machine.name}</Link>
          </h2>
        </div>
        <span className={`status ${online ? 'status-ok' : 'status-bad'}`}>
          <span className="status-dot" />
          {online ? 'online' : 'offline'}
        </span>
      </div>

      {machine.description ? <p className="description">{machine.description}</p> : null}

      {machine.metricsError ? (
        <div className="alert error compact">{machine.metricsError}</div>
      ) : null}

      {metrics ? (
        <div className="metric-grid">
          {enabled.has('cpu') ? <Meter label="CPU" value={metrics.cpuPercent} /> : null}
          {enabled.has('memory') ? (
            <Meter
              label="RAM"
              value={memoryPercent}
              detail={`${formatBytes(metrics.memoryUsedBytes)} / ${formatBytes(metrics.memoryTotalBytes)}`}
            />
          ) : null}
          {enabled.has('storage') ? (
            <Meter
              label="Storage"
              value={storagePercent}
              detail={`${formatBytes(metrics.storageUsedBytes)} / ${formatBytes(metrics.storageTotalBytes)}`}
            />
          ) : null}
          {enabled.has('load') ? (
            <div className="metric-plain">
              <span>Load</span>
              <strong>
                {metrics.load1 === null
                  ? '—'
                  : `${metrics.load1.toFixed(2)} / ${metrics.load5?.toFixed(2) ?? '—'} / ${metrics.load15?.toFixed(2) ?? '—'}`}
              </strong>
            </div>
          ) : null}
          {enabled.has('temperature') ? (
            <div className="metric-plain">
              <span>Temperature</span>
              <strong>
                {metrics.temperatureC === null ? '—' : `${metrics.temperatureC.toFixed(1)} °C`}
              </strong>
            </div>
          ) : null}
          {enabled.has('uptime') ? (
            <div className="metric-plain">
              <span>Uptime</span>
              <strong>{formatUptime(metrics.uptimeSeconds)}</strong>
            </div>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

export function Dashboard() {
  const services = useServices();
  const runtimes = useRuntimes();
  const dashboard = useDashboard();

  const runtimeById = new Map((runtimes.data ?? []).map((runtime) => [runtime.serviceId, runtime]));
  const visibleServices = (services.data ?? []).filter((service) => service.showOnDashboard);
  const machines = dashboard.data?.machines ?? [];

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Dashboard</h1>
          <p className="muted">Live status for the services and machines pinned to this page.</p>
        </div>
        <div className="page-head-actions">
          <Link className="button small ghost" to="/services">
            All services
          </Link>
          <Link className="button small ghost" to="/machines">
            All machines
          </Link>
        </div>
      </div>

      <section className="dashboard-section">
        <div className="section-title">
          <h2>Services</h2>
          <span className="muted">{visibleServices.length} shown</span>
        </div>

        {services.isLoading ? (
          <div className="muted">Loading services…</div>
        ) : services.isError ? (
          <div className="alert error">{services.error.message}</div>
        ) : visibleServices.length === 0 ? (
          <div className="empty-inline muted">
            No services are pinned to the dashboard. Enable “Show on dashboard” in a service.
          </div>
        ) : (
          <div className="service-grid dashboard-grid">
            {visibleServices.map((service) => {
              const runtime = runtimeById.get(service.id);
              return (
                <article className="service-card dashboard-service-card" key={service.id}>
                  <div className="service-card-head">
                    <div>
                      <h2>
                        <Link to={`/services/${service.id}`}>{service.name}</Link>
                      </h2>
                      <div className="subtle">
                        <code>{service.slug}</code>
                        <span className={`kind kind-${service.kind}`}>
                          {service.kind === 'command' ? 'command' : 'compose'}
                        </span>
                      </div>
                    </div>
                    <StatusBadge runtime={runtime} />
                  </div>

                  {service.description ? (
                    <p className="description">{service.description}</p>
                  ) : null}

                  <div className="service-meta">
                    <span>Health: {runtime?.health ?? 'unknown'}</span>
                    <span>LAN: {runtime?.intranet.health ?? 'unknown'}</span>
                    <span>WAN: {runtime?.internet.health ?? 'unknown'}</span>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="dashboard-section">
        <div className="section-title">
          <h2>Machines</h2>
          <span className="muted">
            {dashboard.isFetching ? 'refreshing…' : `${machines.length} shown`}
          </span>
        </div>

        {dashboard.isLoading ? (
          <div className="muted">Collecting machine metrics…</div>
        ) : dashboard.isError ? (
          <div className="alert error">{dashboard.error.message}</div>
        ) : machines.length === 0 ? (
          <div className="empty-inline muted">
            No machines are pinned to the dashboard. Enable “Show on dashboard” in a machine.
          </div>
        ) : (
          <div className="service-grid dashboard-grid machine-grid">
            {machines.map((machine) => (
              <MachineCard key={machine.id} machine={machine} />
            ))}
          </div>
        )}
      </section>
    </>
  );
}
