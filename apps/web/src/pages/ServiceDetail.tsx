import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  useCheckHealth,
  useDeleteService,
  useLogs,
  useMachine,
  useRuntimes,
  useService,
  useServiceAction,
  useStack,
} from '../api/queries.js';
import { StatusBadge } from '../components/StatusBadge.js';
import { useDockerLogs } from '../hooks/useDockerLogs.js';
import { formatTimestamp, isBusy } from '../lib/status.js';

export function ServiceDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const service = useService(id);
  const stack = useStack(service.data?.composeStackId ?? undefined);
  const machine = useMachine(service.data?.machineId ?? undefined);
  const runtimes = useRuntimes();
  const logs = useLogs(id);
  const start = useServiceAction('start');
  const stop = useServiceAction('stop');
  const restart = useServiceAction('restart');
  const checkHealth = useCheckHealth();
  const remove = useDeleteService();
  const [logTab, setLogTab] = useState<'system' | 'service'>('system');
  const [sticky, setSticky] = useState(true);
  const systemLogRef = useRef<HTMLDivElement | null>(null);
  const serviceLogRef = useRef<HTMLDivElement | null>(null);
  const dockerLogsEnabled = logTab === 'service' && service.data?.kind === 'docker_compose';
  const dockerLogs = useDockerLogs(id, dockerLogsEnabled);

  const runtime = runtimes.data?.find((item) => item.serviceId === id);
  const busy = isBusy(runtime) || start.isPending || stop.isPending || restart.isPending;
  const running = runtime?.status === 'running' || runtime?.status === 'starting';

  // Keep the active pane pinned to the bottom while the "sticky" checkbox is on.
  useEffect(() => {
    if (!sticky || logTab !== 'system') {
      return;
    }
    const element = systemLogRef.current;
    if (element) {
      element.scrollTop = element.scrollHeight;
    }
  }, [logs.data?.logs.length, sticky, logTab]);

  useEffect(() => {
    if (!sticky || logTab !== 'service') {
      return;
    }
    const element = serviceLogRef.current;
    if (element) {
      element.scrollTop = element.scrollHeight;
    }
  }, [dockerLogs.lines.length, sticky, logTab]);

  if (service.isLoading) {
    return <div className="muted">Loading service…</div>;
  }
  if (service.isError || !service.data) {
    return <div className="alert error">{service.error?.message ?? 'Service not found'}</div>;
  }

  const data = service.data;
  const reportError = (error: unknown) =>
    window.alert(error instanceof Error ? error.message : 'Action failed');

  async function handleDelete() {
    if (!id || !window.confirm(`Delete "${data.name}"? This cannot be undone.`)) {
      return;
    }
    try {
      await remove.mutateAsync(id);
      navigate('/');
    } catch (error) {
      reportError(error);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="subtle">
            <Link to="/services">Services</Link> / <code>{data.slug}</code>
          </div>
          <h1>{data.name}</h1>
          {data.description ? <p className="muted">{data.description}</p> : null}
        </div>
        <StatusBadge runtime={runtime} />
      </div>

      <div className="detail-grid">
        <section className="panel">
          <h2>Runtime</h2>
          <dl className="kv">
            <dt>Process</dt>
            <dd>{runtime?.status ?? 'unknown'}</dd>
            <dt>Health</dt>
            <dd>
              {runtime?.health ?? 'unknown'}
              {runtime?.healthMessage ? <span className="muted"> — {runtime.healthMessage}</span> : null}
            </dd>
            <dt>Intranet probe</dt>
            <dd>
              {runtime?.intranet.health ?? 'unknown'}
              {runtime?.intranet.message ? (
                <span className="muted"> — {runtime.intranet.message}</span>
              ) : null}
              {runtime?.intranet.latencyMs != null ? (
                <span className="muted"> ({runtime.intranet.latencyMs} ms)</span>
              ) : null}
            </dd>
            <dt>Internet probe</dt>
            <dd>
              {runtime?.internet.health ?? 'unknown'}
              {runtime?.internet.message ? (
                <span className="muted"> — {runtime.internet.message}</span>
              ) : null}
              {runtime?.internet.latencyMs != null ? (
                <span className="muted"> ({runtime.internet.latencyMs} ms)</span>
              ) : null}
            </dd>
            <dt>Last checked</dt>
            <dd>{formatTimestamp(runtime?.healthCheckedAt)}</dd>
            <dt>Latency</dt>
            <dd>{runtime?.healthLatencyMs == null ? '—' : `${runtime.healthLatencyMs} ms`}</dd>
            <dt>PID</dt>
            <dd>{runtime?.pid ?? '—'}</dd>
            <dt>Started</dt>
            <dd>{formatTimestamp(runtime?.startedAt)}</dd>
            <dt>Stopped</dt>
            <dd>{formatTimestamp(runtime?.stoppedAt)}</dd>
            {runtime?.message ? (
              <>
                <dt>Message</dt>
                <dd>{runtime.message}</dd>
              </>
            ) : null}
          </dl>

          <div className="card-actions">
            <button
              className="button small"
              disabled={busy || running || !data.enabled}
              onClick={() => start.mutate(data.id, { onError: reportError })}
            >
              Start
            </button>
            <button
              className="button small"
              disabled={busy || !running}
              onClick={() => stop.mutate(data.id, { onError: reportError })}
            >
              Stop
            </button>
            <button
              className="button small"
              disabled={busy}
              onClick={() => restart.mutate(data.id, { onError: reportError })}
            >
              Restart
            </button>
            <button
              className="button small ghost"
              disabled={checkHealth.isPending}
              onClick={() => checkHealth.mutate(data.id, { onError: reportError })}
            >
              {checkHealth.isPending ? 'Checking…' : 'Check health'}
            </button>
            {data.targetUrl ? (
              <a
                className="button small ghost"
                href={`/api/proxy-open/${data.slug}`}
                target="_blank"
                rel="noreferrer"
              >
                Open UI ↗
              </a>
            ) : null}
          </div>
        </section>

        <section className="panel">
          <h2>Configuration</h2>
          <dl className="kv">
            <dt>Kind</dt>
            <dd>{data.kind === 'command' ? 'Command' : 'Docker Compose'}</dd>
            <dt>Slug</dt>
            <dd>
              <code>{data.slug}</code>
            </dd>
            <dt>Enabled</dt>
            <dd>{data.enabled ? 'yes' : 'no'}</dd>
            <dt>Workdir</dt>
            <dd>
              <code>{data.workdir}</code>
            </dd>
            <dt>Machine</dt>
            <dd>
              {data.machineId ? (
                <Link to={`/machines/${data.machineId}`}>
                  {machine.data?.name ?? data.machineId.slice(0, 8)}
                </Link>
              ) : (
                'Unassigned'
              )}
            </dd>
            {data.kind === 'command' ? (
              <>
                <dt>Start</dt>
                <dd>
                  <code>{data.startCommand}</code>
                </dd>
                {data.stopCommand ? (
                  <>
                    <dt>Stop</dt>
                    <dd>
                      <code>{data.stopCommand}</code>
                    </dd>
                  </>
                ) : null}
              </>
            ) : (
              <>
                <dt>Compose stack</dt>
                <dd>
                  {data.composeStackId ? (
                    <Link to={`/stacks/${data.composeStackId}`}>
                      {stack.data?.name ?? data.composeStackId.slice(0, 8)}
                    </Link>
                  ) : (
                    '—'
                  )}
                </dd>
                <dt>Compose file</dt>
                <dd>
                  <code>{data.composeFile}</code>
                </dd>
                {data.composeProjectName ? (
                  <>
                    <dt>Project name</dt>
                    <dd>
                      <code>{data.composeProjectName}</code>
                    </dd>
                  </>
                ) : null}
                {data.composeService ? (
                  <>
                    <dt>Compose service</dt>
                    <dd>
                      <code>{data.composeService}</code>
                    </dd>
                  </>
                ) : null}
              </>
            )}
            <dt>Target URL</dt>
            <dd>{data.targetUrl ?? '—'}</dd>
            <dt>Intranet healthcheck</dt>
            <dd>{data.healthcheckIntranetUrl ?? '(target URL)'}</dd>
            <dt>Internet healthcheck</dt>
            <dd>{data.healthcheckInternetUrl ?? '(not monitored)'}</dd>
            <dt>Health interval</dt>
            <dd>{data.healthcheckIntervalMs} ms</dd>
          </dl>

          <div className="card-actions">
            <Link className="button small" to={`/services/${data.id}/edit`}>
              Edit
            </Link>
            <button
              className="button small danger"
              disabled={remove.isPending}
              onClick={() => void handleDelete()}
            >
              {remove.isPending ? 'Deleting…' : 'Delete'}
            </button>
          </div>
        </section>
      </div>

      <section className="panel logs-panel">
        <div className="logs-head">
          <div className="log-tabs" role="tablist">
            <button
              role="tab"
              aria-selected={logTab === 'system'}
              className={`log-tab${logTab === 'system' ? ' active' : ''}`}
              onClick={() => setLogTab('system')}
            >
              System logs
            </button>
            <button
              role="tab"
              aria-selected={logTab === 'service'}
              className={`log-tab${logTab === 'service' ? ' active' : ''}`}
              disabled={data.kind !== 'docker_compose'}
              title={
                data.kind === 'docker_compose'
                  ? 'Logs from the Docker container'
                  : 'Container logs are only available for compose services'
              }
              onClick={() => data.kind === 'docker_compose' && setLogTab('service')}
            >
              Service logs
            </button>
          </div>
          <div className="logs-tools">
            <span className="muted">
              {logTab === 'system'
                ? `${logs.data?.logs.length ?? 0} lines`
                : `${dockerLogs.lines.length} lines`}
            </span>
            <label className="sticky-toggle">
              <input
                type="checkbox"
                checked={sticky}
                onChange={(event) => setSticky(event.target.checked)}
              />
              Auto-scroll
            </label>
          </div>
        </div>

        {logTab === 'system' ? (
          <div className="logs" ref={systemLogRef}>
            {(logs.data?.logs ?? []).length === 0 ? (
              <div className="muted">No output yet.</div>
            ) : (
              logs.data?.logs.map((line) => (
                <div key={line.seq} className={`log-line log-${line.stream}`}>
                  <span className="log-time">
                    {new Date(line.at).toLocaleTimeString([], { hour12: false })}
                  </span>
                  <span className="log-stream">{line.stream}</span>
                  <span className="log-text">{line.line}</span>
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="logs" ref={serviceLogRef}>
            {dockerLogs.error ? <div className="alert error">{dockerLogs.error}</div> : null}
            {dockerLogs.lines.length === 0 ? (
              <div className="muted">
                {dockerLogs.error
                  ? 'Container logs unavailable.'
                  : dockerLogs.connected
                    ? 'No container output yet.'
                    : 'Connecting to container logs…'}
              </div>
            ) : (
              dockerLogs.lines.map((line, index) => (
                <div key={`${index}-${line.slice(0, 32)}`} className="log-line log-stdout">
                  <span className="log-text">{line}</span>
                </div>
              ))
            )}
          </div>
        )}
      </section>
    </>
  );
}
