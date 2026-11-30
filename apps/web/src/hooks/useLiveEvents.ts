import { useQueryClient } from '@tanstack/react-query';
import type { LogsResponse, ServiceRuntimeDto } from '@nd/shared';
import { useEffect } from 'react';
import { queryKeys } from '../api/queries.js';

interface SnapshotPayload {
  runtimes: ServiceRuntimeDto[];
}

interface LogPayload {
  serviceId: string;
  line: LogsResponse['logs'][number];
}

/** Subscribes to the backend SSE stream and patches React Query caches. */
export function useLiveEvents(): void {
  const queryClient = useQueryClient();

  useEffect(() => {
    const source = new EventSource('/api/events');

    const onSnapshot = (event: Event): void => {
      const payload = JSON.parse((event as MessageEvent<string>).data) as SnapshotPayload;
      queryClient.setQueryData(queryKeys.runtimes, payload.runtimes);
    };

    const onStatus = (event: Event): void => {
      const runtime = JSON.parse((event as MessageEvent<string>).data) as ServiceRuntimeDto;
      queryClient.setQueryData<ServiceRuntimeDto[]>(queryKeys.runtimes, (current) => {
        if (!current) {
          return [runtime];
        }
        const exists = current.some((item) => item.serviceId === runtime.serviceId);
        return exists
          ? current.map((item) => (item.serviceId === runtime.serviceId ? runtime : item))
          : [...current, runtime];
      });
    };

    const onLog = (event: Event): void => {
      const payload = JSON.parse((event as MessageEvent<string>).data) as LogPayload;
      queryClient.setQueryData<LogsResponse>(queryKeys.logs(payload.serviceId), (current) => {
        if (!current) {
          return current;
        }
        return { logs: [...current.logs, payload.line].slice(-500) };
      });
    };

    source.addEventListener('snapshot', onSnapshot);
    source.addEventListener('status', onStatus);
    source.addEventListener('log', onLog);

    return () => {
      source.removeEventListener('snapshot', onSnapshot);
      source.removeEventListener('status', onStatus);
      source.removeEventListener('log', onLog);
      source.close();
    };
  }, [queryClient]);
}
