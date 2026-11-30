import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client.js';
import { queryKeys, useMachine, useRuntimes, useServices, useStack } from '../api/queries.js';
import { StatusBadge } from '../components/StatusBadge.js';
import { formatTimestamp } from '../lib/status.js';

export function StackDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const stack = useStack(id);
  const machine = useMachine(stack.data?.machineId ?? undefined);
  const services = useServices();
  const runtimes = useRuntimes();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (stack.isLoading) {
    return <div className="muted">Loading stack…</div>;
  }
  if (stack.isError || !stack.data) {
    return <div className="alert error">{stack.error?.message ?? 'Stack not found'}</div>;
  }

  const data = stack.data;
  const derived = (services.data ?? []).filter((service) => service.composeStackId === data.id);
  const runtimeById = new Map((runtimes.data ?? []).map((runtime) => [runtime.serviceId, runtime]));

  async function handleDelete() {
    if (!id || !window.confirm(`Delete stack "${data.name}"? This cannot be undone.`)) {
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      await api.deleteStack(id);
      void queryClient.invalidateQueries({ queryKey: queryKeys.stacks });
      navigate('/stacks');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not delete the stack');
      setDeleting(false);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="subtle">
            <Link to="/stacks">Stacks</Link> / <code>{data.slug}</code>
          </div>
          <h1>{data.name}</h1>
          {data.description ? <p className="muted">{data.description}</p> : null}
        </div>
        <span className="kind kind-docker_compose">compose stack</span>
      </div>

      {error ? <div className="alert error">{error}</div> : null}

      <div className="detail-grid">
        <section className="panel">
          <h2>Compose</h2>
          <dl className="kv">
            <dt>Compose file</dt>
            <dd>
              <code>{data.composeFile}</code>
            </dd>
            <dt>Working directory</dt>
            <dd>
              <code>{data.workdir}</code>
            </dd>
            <dt>Project name</dt>
            <dd>{data.projectName ? <code>{data.projectName}</code> : '—'}</dd>
            <dt>Machine</dt>
            <dd>
              {data.machineId ? (
                <Link to={`/machines/${data.machineId}`}>{machine.data?.name ?? 'Machine'}</Link>
              ) : (
                'Unassigned'
              )}
            </dd>
            <dt>Created</dt>
            <dd>{formatTimestamp(data.createdAt)}</dd>
            <dt>Updated</dt>
            <dd>{formatTimestamp(data.updatedAt)}</dd>
          </dl>

          <div className="card-actions">
            <Link
              className="button small primary"
              to={`/services/new?stackId=${encodeURIComponent(data.id)}`}
            >
              Add service from stack
            </Link>
            <Link className="button small" to={`/stacks/${data.id}/edit`}>
              Edit
            </Link>
            <button
              className="button small danger"
              disabled={deleting || derived.length > 0}
              title={derived.length > 0 ? 'Delete the services first' : undefined}
              onClick={() => void handleDelete()}
            >
              {deleting ? 'Deleting…' : 'Delete'}
            </button>
          </div>
          {derived.length > 0 ? (
            <p className="muted small-note">
              This stack is used by {derived.length} service{derived.length === 1 ? '' : 's'}.
              Delete them before removing the stack.
            </p>
          ) : null}
        </section>

        <section className="panel">
          <h2>Services from this stack</h2>
          {derived.length === 0 ? (
            <p className="muted">
              No services yet. Add one per web container in the compose file (for example{' '}
              <code>web</code> and <code>api</code>).
            </p>
          ) : (
            <ul className="plain-list">
              {derived.map((service) => (
                <li key={service.id}>
                  <div>
                    <Link to={`/services/${service.id}`}>{service.name}</Link>
                    <div className="subtle">
                      <code>{service.slug}</code>
                      {service.composeService ? (
                        <span className="muted">compose: {service.composeService}</span>
                      ) : (
                        <span className="muted">whole stack</span>
                      )}
                    </div>
                  </div>
                  <StatusBadge runtime={runtimeById.get(service.id)} />
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}
