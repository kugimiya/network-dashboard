import type { ServiceRuntimeDto } from '@nd/shared';

export type Tone = 'ok' | 'warn' | 'bad' | 'busy' | 'neutral';

export interface StatusDescription {
  label: string;
  tone: Tone;
}

export function describeRuntime(runtime: ServiceRuntimeDto | undefined): StatusDescription {
  if (!runtime) {
    return { label: 'unknown', tone: 'neutral' };
  }

  switch (runtime.status) {
    case 'running':
      if (runtime.health === 'unhealthy') {
        return { label: 'unhealthy', tone: 'warn' };
      }
      return { label: 'running', tone: 'ok' };
    case 'starting':
      return { label: 'starting', tone: 'busy' };
    case 'stopping':
      return { label: 'stopping', tone: 'busy' };
    case 'error':
      return { label: 'error', tone: 'bad' };
    default:
      if (runtime.health === 'healthy') {
        return { label: 'up (external)', tone: 'ok' };
      }
      return { label: 'stopped', tone: 'neutral' };
  }
}

export function formatTimestamp(value: string | null | undefined): string {
  if (!value) {
    return '—';
  }
  return new Date(value).toLocaleString();
}

export function isBusy(runtime: ServiceRuntimeDto | undefined): boolean {
  return runtime?.status === 'starting' || runtime?.status === 'stopping';
}
