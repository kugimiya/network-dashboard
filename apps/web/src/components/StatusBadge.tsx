import type { ServiceRuntimeDto } from '@nd/shared';
import { describeRuntime } from '../lib/status.js';

export function StatusBadge({ runtime }: { runtime: ServiceRuntimeDto | undefined }) {
  const status = describeRuntime(runtime);
  const title = runtime?.healthMessage ?? undefined;

  return (
    <span className={`status status-${status.tone}`} title={title}>
      <span className="status-dot" />
      {status.label}
    </span>
  );
}
