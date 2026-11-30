import { useEffect, useState } from 'react';

const MAX_LINES = 2000;

interface InitPayload {
  lines: string[];
}

interface AppendPayload {
  lines: string[];
}

interface ErrorPayload {
  message: string;
}

export interface DockerLogsState {
  lines: string[];
  error: string | null;
  connected: boolean;
}

/**
 * Subscribes to the backend container-log SSE stream while `enabled` is true. Closing the
 * connection (tab switch, unmount) tells the server to stop polling docker logs.
 */
export function useDockerLogs(serviceId: string | undefined, enabled: boolean): DockerLogsState {
  const [lines, setLines] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    if (!serviceId || !enabled) {
      setConnected(false);
      return;
    }

    setLines([]);
    setError(null);
    const source = new EventSource(`/api/services/${serviceId}/docker-logs/stream`);

    source.addEventListener('open', () => {
      setConnected(true);
      setError(null);
    });

    source.addEventListener('init', (event) => {
      const payload = JSON.parse((event as MessageEvent<string>).data) as InitPayload;
      setLines(payload.lines.slice(-MAX_LINES));
      setConnected(true);
    });

    source.addEventListener('append', (event) => {
      const payload = JSON.parse((event as MessageEvent<string>).data) as AppendPayload;
      setLines((current) => [...current, ...payload.lines].slice(-MAX_LINES));
    });

    source.addEventListener('error', (event) => {
      // Named `error` events carry a payload; transport errors do not.
      if (event instanceof MessageEvent && event.data) {
        const payload = JSON.parse(event.data) as ErrorPayload;
        setError(payload.message);
      } else {
        setConnected(false);
      }
    });

    return () => {
      source.close();
      setConnected(false);
    };
  }, [serviceId, enabled]);

  return { lines, error, connected };
}
