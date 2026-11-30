import { Link } from 'react-router-dom';
import { useMachines, useServices, useStacks } from '../api/queries.js';

export function Machines() {
  const machines = useMachines();
  const stacks = useStacks();
  const services = useServices();

  if (machines.isLoading) {
    return <div className="muted">Loading machines…</div>;
  }
  if (machines.isError) {
    return <div className="alert error">{machines.error.message}</div>;
  }

  const items = machines.data ?? [];
  const stackCounts = new Map<string, number>();
  for (const stack of stacks.data ?? []) {
    if (stack.machineId) {
      stackCounts.set(stack.machineId, (stackCounts.get(stack.machineId) ?? 0) + 1);
    }
  }
  const serviceCounts = new Map<string, number>();
  for (const service of services.data ?? []) {
    if (service.kind === 'command' && service.machineId) {
      serviceCounts.set(service.machineId, (serviceCounts.get(service.machineId) ?? 0) + 1);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Machines</h1>
          <p className="muted">
            Hosts that stacks and command services belong to, with their SSH credentials.
          </p>
        </div>
        <Link className="button primary" to="/machines/new">
          Add machine
        </Link>
      </div>

      {items.length === 0 ? (
        <div className="empty-state">
          <h2>No machines yet</h2>
          <p className="muted">
            Add a machine to group stacks and command services that live on the same host.
          </p>
          <Link className="button primary" to="/machines/new">
            Add your first machine
          </Link>
        </div>
      ) : (
        <div className="service-grid full-width-grid">
          {items.map((machine) => {
            const stacksCount = stackCounts.get(machine.id) ?? 0;
            const servicesCount = serviceCounts.get(machine.id) ?? 0;
            return (
              <article className="service-card" key={machine.id}>
                <div className="service-card-head">
                  <div>
                    <h2>
                      <Link to={`/machines/${machine.id}`}>{machine.name}</Link>
                    </h2>
                    <div className="subtle">
                      <code>
                        {machine.username}@{machine.localIp}:{machine.sshPort}
                      </code>
                      <span className="kind">
                        {machine.os === 'macos' ? 'macos' : machine.os}
                      </span>
                      <span className="kind">
                        {machine.authType === 'key' ? 'ssh key' : 'password'}
                      </span>
                    </div>
                  </div>
                  <span className="status status-neutral">
                    {stacksCount} stack{stacksCount === 1 ? '' : 's'}
                  </span>
                </div>

                {machine.description ? <p className="description">{machine.description}</p> : null}

                {machine.labels.length > 0 ? (
                  <div className="label-row">
                    {machine.labels.map((label) => (
                      <span className="label-chip" key={label}>
                        {label}
                      </span>
                    ))}
                  </div>
                ) : null}

                <div className="service-meta">
                  <span>{servicesCount} command service(s)</span>
                </div>

                <div className="card-actions">
                  <Link className="button small" to={`/machines/${machine.id}`}>
                    Open
                  </Link>
                  <Link className="button small ghost" to={`/machines/${machine.id}/edit`}>
                    Edit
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
