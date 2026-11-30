import {
  ALL_MACHINE_METRICS,
  type MachineAuthType,
  type MachineMetricKey,
  type MachineOs,
} from '@nd/shared';
import { useEffect, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api/client.js';
import { queryKeys, useMachine } from '../api/queries.js';

interface FormState {
  name: string;
  description: string;
  localIp: string;
  username: string;
  sshPort: string;
  os: MachineOs;
  authType: MachineAuthType;
  password: string;
  privateKey: string;
  sudoPassword: string;
  labels: string;
  showOnDashboard: boolean;
  metrics: MachineMetricKey[];
}

const METRIC_LABELS: Record<MachineMetricKey, string> = {
  cpu: 'CPU usage',
  memory: 'RAM usage',
  load: 'Load average',
  storage: 'Disk usage',
  temperature: 'Temperature',
  uptime: 'Uptime',
};

const EMPTY: FormState = {
  name: '',
  description: '',
  localIp: '',
  username: '',
  sshPort: '22',
  os: 'linux',
  authType: 'password',
  password: '',
  privateKey: '',
  sudoPassword: '',
  labels: '',
  showOnDashboard: true,
  metrics: ALL_MACHINE_METRICS,
};

export function MachineForm({ mode }: { mode: 'create' | 'edit' }) {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const machine = useMachine(mode === 'edit' ? id : undefined);
  const [form, setForm] = useState<FormState>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (mode !== 'edit' || !machine.data) {
      return;
    }
    const data = machine.data;
    setForm({
      name: data.name,
      description: data.description,
      localIp: data.localIp,
      username: data.username,
      sshPort: String(data.sshPort),
      os: data.os,
      authType: data.authType,
      password: '',
      privateKey: '',
      sudoPassword: '',
      labels: data.labels.join(', '),
      showOnDashboard: data.showOnDashboard,
      metrics: data.metrics,
    });
  }, [mode, machine.data]);

  function update<K extends keyof FormState>(key: K, value: FormState[K]): void {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function toggleMetric(metric: MachineMetricKey): void {
    setForm((current) => ({
      ...current,
      metrics: current.metrics.includes(metric)
        ? current.metrics.filter((item) => item !== metric)
        : [...current.metrics, metric],
    }));
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);

    const current = machine.data;
    const secretProvided =
      form.authType === 'password' ? form.password.length > 0 : form.privateKey.length > 0;
    const secretOnFile =
      mode === 'edit' &&
      current?.authType === form.authType &&
      (form.authType === 'password' ? current.hasPassword : current.hasPrivateKey);

    if (!secretProvided && !secretOnFile) {
      setError(
        form.authType === 'password'
          ? 'Enter the SSH password (it is stored in the database).'
          : 'Paste the SSH private key (it is stored in the database).',
      );
      return;
    }

    const payload: Record<string, unknown> = {
      name: form.name.trim(),
      description: form.description,
      localIp: form.localIp.trim(),
      username: form.username.trim(),
      sshPort: Number(form.sshPort) || 22,
      os: form.os,
      authType: form.authType,
      labels: form.labels
        .split(',')
        .map((label) => label.trim())
        .filter((label) => label.length > 0),
      showOnDashboard: form.showOnDashboard,
      metrics: form.metrics,
    };
    if (form.password) {
      payload.password = form.password;
    }
    if (form.privateKey) {
      payload.privateKey = form.privateKey;
    }
    if (form.sudoPassword) {
      payload.sudoPassword = form.sudoPassword;
    }

    setSubmitting(true);
    try {
      const saved =
        mode === 'edit' && id
          ? await api.updateMachine(id, payload)
          : await api.createMachine(payload);

      void queryClient.invalidateQueries({ queryKey: queryKeys.machines });
      void queryClient.invalidateQueries({ queryKey: queryKeys.dashboard });
      navigate(`/machines/${saved.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the machine');
    } finally {
      setSubmitting(false);
    }
  }

  if (mode === 'edit' && machine.isLoading) {
    return <div className="muted">Loading machine…</div>;
  }
  if (mode === 'edit' && machine.isError) {
    return <div className="alert error">{machine.error.message}</div>;
  }

  return (
    <form className="panel form" onSubmit={handleSubmit}>
      <div className="page-head">
        <div>
          <h1>{mode === 'edit' ? 'Edit machine' : 'Add machine'}</h1>
          <p className="muted">
            Stacks and command services can be grouped by the host they belong to. SSH secrets
            stay server-side and are never returned by the API.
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
          <span>Local IP / hostname</span>
          <input
            value={form.localIp}
            onChange={(event) => update('localIp', event.target.value)}
            placeholder="192.168.1.20"
            required
          />
        </label>

        <label className="field">
          <span>SSH username</span>
          <input
            value={form.username}
            onChange={(event) => update('username', event.target.value)}
            placeholder="deploy"
            autoComplete="off"
            required
          />
        </label>

        <label className="field">
          <span>SSH port</span>
          <input
            type="number"
            min={1}
            max={65535}
            value={form.sshPort}
            onChange={(event) => update('sshPort', event.target.value)}
            required
          />
        </label>

        <label className="field">
          <span>Operating system</span>
          <select
            value={form.os}
            onChange={(event) => update('os', event.target.value as MachineOs)}
          >
            <option value="linux">Linux</option>
            <option value="macos">macOS</option>
            <option value="windows">Windows</option>
          </select>
        </label>

        <label className="field">
          <span>Auth type</span>
          <select
            value={form.authType}
            onChange={(event) => update('authType', event.target.value as MachineAuthType)}
          >
            <option value="password">Password</option>
            <option value="key">SSH key</option>
          </select>
        </label>

        <label className="field">
          <span>Labels (comma separated)</span>
          <input
            value={form.labels}
            onChange={(event) => update('labels', event.target.value)}
            placeholder="home, storage"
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

        <label className="field checkbox full">
          <input
            type="checkbox"
            checked={form.showOnDashboard}
            onChange={(event) => update('showOnDashboard', event.target.checked)}
          />
          <span>Show on dashboard overview</span>
        </label>

        <div className="field full">
          <span>Metrics shown on the dashboard</span>
          <div className="metric-options">
            {ALL_MACHINE_METRICS.map((metric) => (
              <label key={metric} className="metric-option">
                <input
                  type="checkbox"
                  checked={form.metrics.includes(metric)}
                  onChange={() => toggleMetric(metric)}
                />
                {METRIC_LABELS[metric]}
              </label>
            ))}
          </div>
        </div>

        {form.authType === 'password' ? (
          <label className="field full">
            <span>SSH password</span>
            <input
              type="password"
              autoComplete="new-password"
              value={form.password}
              onChange={(event) => update('password', event.target.value)}
              placeholder={mode === 'edit' ? 'Leave blank to keep the current password' : ''}
            />
          </label>
        ) : (
          <label className="field full">
            <span>SSH private key</span>
            <textarea
              rows={6}
              className="mono-input"
              value={form.privateKey}
              onChange={(event) => update('privateKey', event.target.value)}
              placeholder={
                mode === 'edit'
                  ? 'Leave blank to keep the current key'
                  : '-----BEGIN OPENSSH PRIVATE KEY-----'
              }
            />
          </label>
        )}

        <label className="field full">
          <span>Sudo password (optional)</span>
          <input
            type="password"
            autoComplete="new-password"
            value={form.sudoPassword}
            onChange={(event) => update('sudoPassword', event.target.value)}
            placeholder={
              mode === 'edit' && machine.data?.hasSudoPassword
                ? 'Stored — leave blank to keep it'
                : 'Used for sudo -S (e.g. restart)'
            }
          />
          <span className="muted field-hint">
            Stored raw in SQLite and never returned by the API; independent of the SSH secret.
          </span>
        </label>
      </div>

      <div className="form-actions">
        <button className="button primary" type="submit" disabled={submitting}>
          {submitting ? 'Saving…' : mode === 'edit' ? 'Save changes' : 'Add machine'}
        </button>
        <Link className="button ghost" to={mode === 'edit' && id ? `/machines/${id}` : '/machines'}>
          Cancel
        </Link>
      </div>
    </form>
  );
}
