import type { ServiceDto, ServiceRuntimeDto } from '@nd/shared';
import { Link } from 'react-router-dom';
import { useServiceAction, useServices, useRuntimes } from '../api/queries.js';
import { StatusBadge } from '../components/StatusBadge.js';
import { isBusy } from '../lib/status.js';

function ServiceCard({
  service,
  runtime,
}: {
  service: ServiceDto;
  runtime: ServiceRuntimeDto | undefined;
}) {
  const start = useServiceAction('start');
  const stop = useServiceAction('stop');
  const restart = useServiceAction('restart');

  const busy = isBusy(runtime) || start.isPending || stop.isPending || restart.isPending;
  const running = runtime?.status === 'running' || runtime?.status === 'starting';
  const reportError = (error: unknown) =>
    window.alert(error instanceof Error ? error.message : 'Action failed');

  return (
    <article className="service-card">
      <div className="service-card-head">
        <div>
          <h2>
            <Link to={`/services/${service.id}`}>{service.name}</Link>
          </h2>
          <div className="subtle">
            <code>{service.slug}</code>
            <span className={`kind kind-${service.kind}`}>{service.kind === 'command' ? 'command' : 'compose'}</span>
          </div>
        </div>
        <StatusBadge runtime={runtime} />
      </div>

      {service.description ? <p className="description">{service.description}</p> : null}

      <div className="service-meta">
        <span>Health: {runtime?.health ?? 'unknown'}</span>
        <span>LAN: {runtime?.intranet.health ?? 'unknown'}</span>
        <span>WAN: {runtime?.internet.health ?? 'unknown'}</span>
        {runtime?.pid ? <span>PID {runtime.pid}</span> : null}
      </div>

      <div className="card-actions">
        <button
          className="button small"
          disabled={busy || running || !service.enabled}
          onClick={() => start.mutate(service.id, { onError: reportError })}
        >
          Start
        </button>
        <button
          className="button small"
          disabled={busy || !running}
          onClick={() => stop.mutate(service.id, { onError: reportError })}
        >
          Stop
        </button>
        <button
          className="button small"
          disabled={busy}
          onClick={() => restart.mutate(service.id, { onError: reportError })}
        >
          Restart
        </button>
        {service.targetUrl ? (
          <a
            className="button small ghost"
            href={`/api/proxy-open/${service.slug}`}
            target="_blank"
            rel="noreferrer"
          >
            Open ↗
          </a>
        ) : null}
        <Link className="button small ghost" to={`/services/${service.id}`}>
          Logs
        </Link>
      </div>
    </article>
  );
}

export function Services() {
  const services = useServices();
  const runtimes = useRuntimes();

  if (services.isLoading) {
    return <div className="muted">Loading services…</div>;
  }
  if (services.isError) {
    return <div className="alert error">{services.error.message}</div>;
  }

  const runtimeById = new Map(runtimes.data?.map((runtime) => [runtime.serviceId, runtime]));
  const items = services.data ?? [];

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Services</h1>
          <p className="muted">{items.length} registered on the local network</p>
        </div>
        <Link className="button primary" to="/services/new">
          Add service
        </Link>
      </div>

      {items.length === 0 ? (
        <div className="empty-state">
          <h2>No services yet</h2>
          <p className="muted">Register a command or a docker-compose service to get started.</p>
          <Link className="button primary" to="/services/new">
            Add your first service
          </Link>
        </div>
      ) : (
        <div className="service-grid full-width-grid">
          {items.map((service) => (
            <ServiceCard
              key={service.id}
              service={service}
              runtime={runtimeById.get(service.id)}
            />
          ))}
        </div>
      )}
    </>
  );
}
