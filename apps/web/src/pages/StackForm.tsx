import { useEffect, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api/client.js';
import { queryKeys, useMachines, useStack } from '../api/queries.js';

interface FormState {
  slug: string;
  name: string;
  description: string;
  workdir: string;
  composeFile: string;
  projectName: string;
  machineId: string;
}

const EMPTY: FormState = {
  slug: '',
  name: '',
  description: '',
  workdir: '',
  composeFile: '',
  projectName: '',
  machineId: '',
};

export function StackForm({ mode }: { mode: 'create' | 'edit' }) {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const stack = useStack(mode === 'edit' ? id : undefined);
  const machines = useMachines();
  const [form, setForm] = useState<FormState>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (mode !== 'edit' || !stack.data) {
      return;
    }
    setForm({
      slug: stack.data.slug,
      name: stack.data.name,
      description: stack.data.description,
      workdir: stack.data.workdir,
      composeFile: stack.data.composeFile,
      projectName: stack.data.projectName ?? '',
      machineId: stack.data.machineId ?? '',
    });
  }, [mode, stack.data]);

  function update<K extends keyof FormState>(key: K, value: FormState[K]): void {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);

    const payload = {
      slug: form.slug.trim(),
      name: form.name.trim(),
      description: form.description,
      workdir: form.workdir.trim(),
      composeFile: form.composeFile.trim(),
      projectName: form.projectName.trim() || null,
      machineId: form.machineId || null,
    };

    try {
      const saved =
        mode === 'edit' && id ? await api.updateStack(id, payload) : await api.createStack(payload);

      void queryClient.invalidateQueries({ queryKey: queryKeys.stacks });
      void queryClient.invalidateQueries({ queryKey: queryKeys.services });
      navigate(`/stacks/${saved.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the stack');
    } finally {
      setSubmitting(false);
    }
  }

  if (mode === 'edit' && stack.isLoading) {
    return <div className="muted">Loading stack…</div>;
  }
  if (mode === 'edit' && stack.isError) {
    return <div className="alert error">{stack.error.message}</div>;
  }

  return (
    <form className="panel form" onSubmit={handleSubmit}>
      <div className="page-head">
        <div>
          <h1>{mode === 'edit' ? 'Edit compose stack' : 'Add compose stack'}</h1>
          <p className="muted">
            Services created from this stack reuse its compose file, workdir and project name.
          </p>
        </div>
      </div>

      {error ? <div className="alert error">{error}</div> : null}

      <div className="form-grid">
        <label className="field">
          <span>Name</span>
          <input value={form.name} onChange={(event) => update('name', event.target.value)} required />
        </label>

        <label className="field">
          <span>Slug</span>
          <input
            value={form.slug}
            onChange={(event) => update('slug', event.target.value)}
            placeholder="home-stack"
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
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

        <label className="field full">
          <span>Compose file</span>
          <input
            value={form.composeFile}
            onChange={(event) => update('composeFile', event.target.value)}
            placeholder="/srv/home/docker-compose.yml"
            required
          />
        </label>

        <label className="field">
          <span>Working directory</span>
          <input
            value={form.workdir}
            onChange={(event) => update('workdir', event.target.value)}
            placeholder="/srv/home"
            required
          />
        </label>

        <label className="field">
          <span>Docker project name (optional)</span>
          <input
            value={form.projectName}
            onChange={(event) => update('projectName', event.target.value)}
            placeholder="home"
            pattern="[a-z0-9][a-z0-9_-]*"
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
        </label>

        {machines.data?.length === 0 ? (
          <div className="field full">
            <span className="muted">
              No machines yet. <Link to="/machines/new">Add a machine</Link> to group this stack
              by host.
            </span>
          </div>
        ) : null}
      </div>

      <div className="form-actions">
        <button className="button primary" type="submit" disabled={submitting}>
          {submitting ? 'Saving…' : mode === 'edit' ? 'Save changes' : 'Add stack'}
        </button>
        <Link className="button ghost" to={mode === 'edit' && id ? `/stacks/${id}` : '/stacks'}>
          Cancel
        </Link>
      </div>
    </form>
  );
}
