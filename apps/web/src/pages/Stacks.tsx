import { Link } from 'react-router-dom';
import { useMachines, useServices, useStacks } from '../api/queries.js';

export function Stacks() {
  const stacks = useStacks();
  const services = useServices();
  const machines = useMachines();

  if (stacks.isLoading) {
    return <div className="muted">Loading compose stacks…</div>;
  }
  if (stacks.isError) {
    return <div className="alert error">{stacks.error.message}</div>;
  }

  const items = stacks.data ?? [];
  const machineById = new Map((machines.data ?? []).map((machine) => [machine.id, machine]));
  const counts = new Map<string, number>();
  for (const service of services.data ?? []) {
    if (service.composeStackId) {
      counts.set(service.composeStackId, (counts.get(service.composeStackId) ?? 0) + 1);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Compose stacks</h1>
          <p className="muted">
            One compose file, many web services. Define the file once and create services from it.
          </p>
        </div>
        <Link className="button primary" to="/stacks/new">
          Add stack
        </Link>
      </div>

      {items.length === 0 ? (
        <div className="empty-state">
          <h2>No compose stacks yet</h2>
          <p className="muted">
            A stack points at one <code>docker-compose.yml</code>. Each service created from it
            only needs the compose service name.
          </p>
          <Link className="button primary" to="/stacks/new">
            Add your first stack
          </Link>
        </div>
      ) : (
        <div className="service-grid full-width-grid">
          {items.map((stack) => {
            const count = counts.get(stack.id) ?? 0;
            return (
              <article className="service-card" key={stack.id}>
                <div className="service-card-head">
                  <div>
                    <h2>
                      <Link to={`/stacks/${stack.id}`}>{stack.name}</Link>
                    </h2>
                    <div className="subtle">
                      <code>{stack.slug}</code>
                      <span className="kind kind-docker_compose">compose</span>
                    </div>
                  </div>
                  <span className="status status-neutral">
                    {count} service{count === 1 ? '' : 's'}
                  </span>
                </div>

                {stack.description ? <p className="description">{stack.description}</p> : null}

                <div className="service-meta">
                  <span>
                    <code>{stack.composeFile}</code>
                  </span>
                  {stack.projectName ? <span>project: {stack.projectName}</span> : null}
                  <span>
                    machine: {stack.machineId ? (machineById.get(stack.machineId)?.name ?? '—') : 'unassigned'}
                  </span>
                </div>

                <div className="card-actions">
                  <Link className="button small" to={`/stacks/${stack.id}`}>
                    Open
                  </Link>
                  <Link className="button small ghost" to={`/stacks/${stack.id}/edit`}>
                    Edit
                  </Link>
                  <Link
                    className="button small ghost"
                    to={`/services/new?stackId=${encodeURIComponent(stack.id)}`}
                  >
                    Add service
                  </Link>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </>
  );
}
