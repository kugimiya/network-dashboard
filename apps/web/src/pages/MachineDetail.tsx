import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client.js';
import {
  queryKeys,
  useMachine,
  useMachineRestart,
  useServices,
  useStacks,
} from '../api/queries.js';
import { formatTimestamp } from '../lib/status.js';

export function MachineDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const machine = useMachine(id);
  const stacks = useStacks();
  const services = useServices();
  const restart = useMachineRestart();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (machine.isLoading) {
    return <div className="muted">Loading machine…</div>;
  }
  if (machine.isError || !machine.data) {
    return <div className="alert error">{machine.error?.message ?? 'Machine not found'}</div>;
  }

  const data = machine.data;
  const machineStacks = (stacks.data ?? []).filter((stack) => stack.machineId === data.id);
  const machineServices = (services.data ?? []).filter(
    (service) => service.kind === 'command' && service.machineId === data.id,
  );
  const inUse = machineStacks.length + machineServices.length > 0;

  async function handleRestart() {
    if (
      !id ||
      !window.confirm(
        `Restart "${data.name}"? All services on this host will be interrupted.`,
      )
    ) {
      return;
    }
    setError(null);
    try {
      const result = await restart.mutateAsync(id);
      window.alert(result.message);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not restart the machine');
    }
  }

  async function handleDelete() {
    if (!id || !window.confirm(`Delete machine "${data.name}"? This cannot be undone.`)) {
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      await api.deleteMachine(id);
      void queryClient.invalidateQueries({ queryKey: queryKeys.machines });
      void queryClient.invalidateQueries({ queryKey: queryKeys.dashboard });
      navigate('/machines');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not delete the machine');
      setDeleting(false);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="subtle">
            <Link to="/machines">Machines</Link> / <code>{data.localIp}</code>
          </div>
          <h1>{data.name}</h1>
          {data.description ? <p className="muted">{data.description}</p> : null}
        </div>
        <span className="kind">
          {data.os === 'macos' ? 'macos' : data.os} ·{' '}
          {data.authType === 'key' ? 'ssh key' : 'password'}
        </span>
      </div>

      {error ? <div className="alert error">{error}</div> : null}

      <div className="detail-grid">
        <section className="panel">
          <h2>Connection</h2>
          <dl className="kv">
            <dt>Host</dt>
            <dd>
              <code>{data.localIp}</code>
            </dd>
            <dt>User</dt>
            <dd>
              <code>{data.username}</code>
            </dd>
            <dt>SSH port</dt>
            <dd>{data.sshPort}</dd>
            <dt>OS</dt>
            <dd>{data.os === 'macos' ? 'macOS' : data.os === 'windows' ? 'Windows' : 'Linux'}</dd>
            <dt>Auth</dt>
            <dd>
              {data.authType === 'password' ? 'Password' : 'Private key'}
              {data.authType === 'password'
                ? data.hasPassword
                  ? ' (stored)'
                  : ' (missing)'
                : data.hasPrivateKey
                  ? ' (stored)'
                  : ' (missing)'}
            </dd>
            <dt>Sudo password</dt>
            <dd>{data.hasSudoPassword ? 'stored' : 'not set'}</dd>
            <dt>Labels</dt>
            <dd>
              {data.labels.length > 0 ? (
                <div className="label-row">
                  {data.labels.map((label) => (
                    <span className="label-chip" key={label}>
                      {label}
                    </span>
                  ))}
                </div>
              ) : (
                '—'
              )}
            </dd>
            <dt>Dashboard</dt>
            <dd>
              {data.showOnDashboard ? 'shown' : 'hidden'} ·{' '}
              {data.metrics.length > 0 ? data.metrics.join(', ') : 'no metrics'}
            </dd>
            <dt>Created</dt>
            <dd>{formatTimestamp(data.createdAt)}</dd>
          </dl>

          <div className="card-actions">
            <Link className="button small" to={`/machines/${data.id}/edit`}>
              Edit
            </Link>
            <Link className="button small ghost" to="/stacks/new">
              Add stack
            </Link>
            <button
              className="button small"
              disabled={restart.isPending}
              onClick={() => void handleRestart()}
            >
              {restart.isPending ? 'Restarting…' : 'Restart machine'}
            </button>
            <button
              className="button small danger"
              disabled={deleting || inUse}
              title={inUse ? 'Detach stacks and services first' : undefined}
              onClick={() => void handleDelete()}
            >
              {deleting ? 'Deleting…' : 'Delete'}
            </button>
          </div>
          {inUse ? (
            <p className="muted small-note">
              In use by {machineStacks.length} stack(s) and {machineServices.length} command
              service(s).
            </p>
          ) : null}
        </section>

        <section className="panel">
          <h2>Stacks on this machine</h2>
          {machineStacks.length === 0 ? (
            <p className="muted">No stacks assigned.</p>
          ) : (
            <ul className="plain-list">
              {machineStacks.map((stack) => (
                <li key={stack.id}>
                  <div>
                    <Link to={`/stacks/${stack.id}`}>{stack.name}</Link>
                    <div className="subtle">
                      <code>{stack.composeFile}</code>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <h2 className="section-gap">Command services</h2>
          {machineServices.length === 0 ? (
            <p className="muted">No command services assigned.</p>
          ) : (
            <ul className="plain-list">
              {machineServices.map((service) => (
                <li key={service.id}>
                  <div>
                    <Link to={`/services/${service.id}`}>{service.name}</Link>
                    <div className="subtle">
                      <code>{service.startCommand}</code>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}
