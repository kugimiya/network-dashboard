import type { ServiceKind } from '@nd/shared';
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client.js';
import { queryKeys, useMachines, useService, useStacks } from '../api/queries.js';

interface FormState {
  kind: ServiceKind;
  slug: string;
  name: string;
  description: string;
  enabled: boolean;
  showOnDashboard: boolean;
  workdir: string;
  targetUrl: string;
  healthcheckIntranetUrl: string;
  healthcheckInternetUrl: string;
  healthcheckIntervalMs: string;
  startCommand: string;
  stopCommand: string;
  composeStackId: string;
  composeService: string;
  machineId: string;
}

const EMPTY: FormState = {
  kind: 'command',
  slug: '',
  name: '',
  description: '',
  enabled: true,
  showOnDashboard: true,
  workdir: '',
  targetUrl: '',
  healthcheckIntranetUrl: '',
  healthcheckInternetUrl: '',
  healthcheckIntervalMs: '15000',
  startCommand: '',
  stopCommand: '',
  composeStackId: '',
  composeService: '',
  machineId: '',
};

export function ServiceForm({ mode }: { mode: 'create' | 'edit' }) {
  const { id } = useParams<{ id: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const service = useService(mode === 'edit' ? id : undefined);
  const stacks = useStacks();
  const machines = useMachines();
  const presetStackId = mode === 'create' ? searchParams.get('stackId') : null;
  const [form, setForm] = useState<FormState>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const selectedStack = stacks.data?.find((stack) => stack.id === form.composeStackId);
  const selectedStackMachine = machines.data?.find(
    (machine) => machine.id === selectedStack?.machineId,
  );

  useEffect(() => {
    if (mode !== 'edit' || !service.data) {
      return;
    }
    const data = service.data;
    setForm({
      kind: data.kind,
      slug: data.slug,
      name: data.name,
      description: data.description,
      enabled: data.enabled,
      showOnDashboard: data.showOnDashboard,
      workdir: data.workdir,
      targetUrl: data.targetUrl ?? '',
      healthcheckIntranetUrl: data.healthcheckIntranetUrl ?? '',
      healthcheckInternetUrl: data.healthcheckInternetUrl ?? '',
      healthcheckIntervalMs: String(data.healthcheckIntervalMs),
      startCommand: data.startCommand ?? '',
      stopCommand: data.stopCommand ?? '',
      composeStackId: data.composeStackId ?? '',
      composeService: data.composeService ?? '',
      machineId: data.machineId ?? '',
    });
  }, [mode, service.data]);

  // "Add service from stack" links carry ?stackId=..., which preselects the stack.
  useEffect(() => {
    if (mode !== 'create' || !presetStackId || !stacks.data) {
      return;
    }
    const stack = stacks.data.find((candidate) => candidate.id === presetStackId);
    if (!stack) {
      return;
    }
    setForm((current) =>
      current.composeStackId
        ? current
        : {
            ...current,
            kind: 'docker_compose',
            composeStackId: stack.id,
            workdir: current.workdir || stack.workdir,
          },
    );
  }, [mode, presetStackId, stacks.data]);

  function update<K extends keyof FormState>(key: K, value: FormState[K]): void {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function selectStack(stackId: string): void {
    const stack = stacks.data?.find((candidate) => candidate.id === stackId);
    setForm((current) => ({
      ...current,
      composeStackId: stackId,
      workdir: current.workdir || stack?.workdir || '',
    }));
  }

  function buildPayload() {
    const common = {
      slug: form.slug.trim(),
      name: form.name.trim(),
      description: form.description,
      enabled: form.enabled,
      showOnDashboard: form.showOnDashboard,
      workdir: form.workdir.trim(),
      targetUrl: form.targetUrl.trim() || null,
      healthcheckIntranetUrl: form.healthcheckIntranetUrl.trim() || null,
      healthcheckInternetUrl: form.healthcheckInternetUrl.trim() || null,
      healthcheckIntervalMs: Number(form.healthcheckIntervalMs) || 15000,
      kind: form.kind,
    };

    return form.kind === 'command'
      ? {
          ...common,
          startCommand: form.startCommand,
          stopCommand: form.stopCommand.trim() || null,
          machineId: form.machineId || null,
        }
      : {
          ...common,
          composeStackId: form.composeStackId,
          composeService: form.composeService.trim() || null,
        };
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);

    if (form.kind === 'docker_compose' && !form.composeStackId) {
      setError('Select a compose stack (or create one first).');
      return;
    }

    setSubmitting(true);

    try {
      const payload = buildPayload();
      const saved =
        mode === 'edit' && id
          ? await api.updateService(id, payload)
          : await api.createService(payload);

      void queryClient.invalidateQueries({ queryKey: queryKeys.services });
      void queryClient.invalidateQueries({ queryKey: queryKeys.runtimes });
      navigate(`/services/${saved.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the service');
    } finally {
      setSubmitting(false);
    }
  }

  if (mode === 'edit' && service.isLoading) {
    return <div className="muted">Loading service…</div>;
  }
  if (mode === 'edit' && service.isError) {
    return <div className="alert error">{service.error.message}</div>;
  }

  return (
    <form className="panel form" onSubmit={handleSubmit}>
      <div className="page-head">
        <div>
          <h1>{mode === 'edit' ? 'Edit service' : 'Add service'}</h1>
          <p className="muted">
            {mode === 'edit'
              ? 'Changes apply on the next start or restart.'
              : 'Register a local process or docker-compose stack.'}
          </p>
        </div>
      </div>

      {error ? <div className="alert error">{error}</div> : null}

      <div className="form-grid">
        <label className="field">
          <span>Kind</span>
          <select
            value={form.kind}
            onChange={(event) => {
              const kind = event.target.value as ServiceKind;
              if (kind === 'docker_compose' && !form.composeStackId && stacks.data?.length) {
                selectStack(stacks.data[0]!.id);
              }
              update('kind', kind);
            }}
          >
            <option value="command">Command</option>
            <option value="docker_compose">Docker Compose</option>
          </select>
        </label>

        <label className="field">
          <span>Name</span>
          <input
            value={form.name}
            onChange={(event) => update('name', event.target.value)}
            required
          />
        </label>

        <label className="field">
          <span>Slug</span>
          <input
            value={form.slug}
            onChange={(event) => update('slug', event.target.value)}
            placeholder="my-service"
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
            required
          />
        </label>

        <label className="field">
          <span>Working directory</span>
          <input
            value={form.workdir}
            onChange={(event) => update('workdir', event.target.value)}
            placeholder="/Users/me/projects/app"
            required
          />
        </label>

        <label className="field full">
          <span>Description</span>
          <textarea
            rows={2}
            value={form.description}
            onChange={(event) => update('description', event.target.value)}
          />
        </label>

        {form.kind === 'command' ? (
          <>
            <label className="field full">
              <span>Start command</span>
              <input
                value={form.startCommand}
                onChange={(event) => update('startCommand', event.target.value)}
                placeholder="pnpm dev"
                required
              />
            </label>
            <label className="field full">
              <span>Stop command (optional)</span>
              <input
                value={form.stopCommand}
                onChange={(event) => update('stopCommand', event.target.value)}
              />
            </label>
            <label className="field">
              <span>Machine</span>
              <select
                value={form.machineId}
                onChange={(event) => update('machineId', event.target.value)}
              >
                <option value="">Unassigned</option>
                {(machines.data ?? []).map((machine) => (
                  <option key={machine.id} value={machine.id}>
                    {machine.name} ({machine.localIp})
                  </option>
                ))}
              </select>
              <span className="muted field-hint">
                Start and stop run on this machine over SSH. Unassigned commands run on the
                dashboard host.
              </span>
            </label>
          </>
        ) : (
          <>
            <label className="field full">
              <span>Compose stack</span>
              <select
                value={form.composeStackId}
                onChange={(event) => selectStack(event.target.value)}
                required
              >
                <option value="">Select a compose stack…</option>
                {(stacks.data ?? []).map((stack) => (
                  <option key={stack.id} value={stack.id}>
                    {stack.name} ({stack.slug})
                  </option>
                ))}
              </select>
            </label>

            {stacks.data?.length === 0 ? (
              <div className="alert error full">
                No compose stacks yet.{' '}
                <Link to="/stacks/new">Create a stack</Link> to group services that share one
                compose file.
              </div>
            ) : null}

            {selectedStack ? (
              <div className="field full">
                <span>Compose file (from stack)</span>
                <div className="readonly-value">
                  <code>{selectedStack.composeFile}</code>
                  <span className="muted">in {selectedStack.workdir}</span>
                  {selectedStackMachine ? (
                    <span className="muted">on {selectedStackMachine.name}</span>
                  ) : null}
                </div>
              </div>
            ) : null}

            <label className="field full">
              <span>Compose service (optional)</span>
              <input
                value={form.composeService}
                onChange={(event) => update('composeService', event.target.value)}
                placeholder="web, api, worker…"
              />
            </label>
          </>
        )}

        <label className="field">
          <span>Target URL</span>
          <input
            type="url"
            value={form.targetUrl}
            onChange={(event) => update('targetUrl', event.target.value)}
            placeholder="http://localhost:3000"
          />
        </label>

        <label className="field">
          <span>Intranet healthcheck URL (optional)</span>
          <input
            type="url"
            value={form.healthcheckIntranetUrl}
            onChange={(event) => update('healthcheckIntranetUrl', event.target.value)}
            placeholder="http://192.168.1.20:3000/health"
          />
        </label>

        <label className="field">
          <span>Internet healthcheck URL (optional)</span>
          <input
            type="url"
            value={form.healthcheckInternetUrl}
            onChange={(event) => update('healthcheckInternetUrl', event.target.value)}
            placeholder="https://app.example.com/health"
          />
        </label>

        <label className="field">
          <span>Healthcheck interval (ms)</span>
          <input
            type="number"
            min={1000}
            max={600000}
            step={1000}
            value={form.healthcheckIntervalMs}
            onChange={(event) => update('healthcheckIntervalMs', event.target.value)}
          />
        </label>

        <label className="field checkbox">
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(event) => update('enabled', event.target.checked)}
          />
          <span>Enabled (proxy and lifecycle actions)</span>
        </label>

        <label className="field checkbox">
          <input
            type="checkbox"
            checked={form.showOnDashboard}
            onChange={(event) => update('showOnDashboard', event.target.checked)}
          />
          <span>Show on dashboard overview</span>
        </label>
      </div>

      <div className="form-actions">
        <button className="button primary" type="submit" disabled={submitting}>
          {submitting ? 'Saving…' : mode === 'edit' ? 'Save changes' : 'Add service'}
        </button>
        <button
          className="button ghost"
          type="button"
          onClick={() => navigate(mode === 'edit' && id ? `/services/${id}` : '/services')}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
