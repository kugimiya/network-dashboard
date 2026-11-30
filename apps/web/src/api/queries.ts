import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ServiceRuntimeDto } from '@nd/shared';
import { api } from './client.js';

export const queryKeys = {
  services: ['services'] as const,
  stacks: ['stacks'] as const,
  machines: ['machines'] as const,
  dashboard: ['dashboard'] as const,
  runtimes: ['runtimes'] as const,
  service: (id: string) => ['service', id] as const,
  stack: (id: string) => ['stack', id] as const,
  machine: (id: string) => ['machine', id] as const,
  logs: (id: string) => ['logs', id] as const,
};

export function useServices() {
  return useQuery({ queryKey: queryKeys.services, queryFn: api.listServices });
}

export function useStacks() {
  return useQuery({ queryKey: queryKeys.stacks, queryFn: api.listStacks });
}

export function useMachines() {
  return useQuery({ queryKey: queryKeys.machines, queryFn: api.listMachines });
}

export function useMachine(id: string | undefined) {
  return useQuery({
    queryKey: queryKeys.machine(id ?? ''),
    queryFn: () => api.getMachine(id as string),
    enabled: Boolean(id),
  });
}

export function useStack(id: string | undefined) {
  return useQuery({
    queryKey: queryKeys.stack(id ?? ''),
    queryFn: () => api.getStack(id as string),
    enabled: Boolean(id),
  });
}

/** Dashboard machine metrics are collected over SSH, so poll instead of streaming. */
export function useDashboard() {
  return useQuery({
    queryKey: queryKeys.dashboard,
    queryFn: api.getDashboard,
    refetchInterval: 10_000,
    staleTime: 5_000,
  });
}

export function useRuntimes() {
  return useQuery({ queryKey: queryKeys.runtimes, queryFn: api.listRuntimes });
}

export function useService(id: string | undefined) {
  return useQuery({
    queryKey: queryKeys.service(id ?? ''),
    queryFn: () => api.getService(id as string),
    enabled: Boolean(id),
  });
}

export function useLogs(id: string | undefined) {
  return useQuery({
    queryKey: queryKeys.logs(id ?? ''),
    queryFn: () => api.getLogs(id as string),
    enabled: Boolean(id),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

function cacheRuntime(queryClient: ReturnType<typeof useQueryClient>, runtime: ServiceRuntimeDto) {
  queryClient.setQueryData<ServiceRuntimeDto[]>(queryKeys.runtimes, (current) => {
    if (!current) {
      return [runtime];
    }
    const exists = current.some((item) => item.serviceId === runtime.serviceId);
    return exists
      ? current.map((item) => (item.serviceId === runtime.serviceId ? runtime : item))
      : [...current, runtime];
  });
}

export function useServiceAction(action: 'start' | 'stop' | 'restart') {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api[action](id),
    onSuccess: (runtime) => cacheRuntime(queryClient, runtime),
  });
}

export function useMachineRestart() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.restartMachine(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.machines });
      void queryClient.invalidateQueries({ queryKey: queryKeys.dashboard });
    },
  });
}

export function useCheckHealth() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.checkHealth(id),
    onSuccess: (runtime) => cacheRuntime(queryClient, runtime),
  });
}

export function useDeleteService() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteService(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.services });
      void queryClient.invalidateQueries({ queryKey: queryKeys.runtimes });
    },
  });
}
