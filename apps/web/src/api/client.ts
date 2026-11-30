import {
  apiErrorSchema,
  type ComposeStackDto,
  type DashboardResponse,
  type LogsResponse,
  type MachineActionResponse,
  type MachineDto,
  type ServiceDto,
  type ServiceRuntimeDto,
  type SessionResponse,
  type SetupStatus,
} from '@nd/shared';

let csrfToken: string | null = null;

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  const method = options.method ?? 'GET';

  if (options.body !== undefined) {
    headers.set('content-type', 'application/json');
  }
  if (csrfToken && method !== 'GET' && method !== 'HEAD') {
    headers.set('x-csrf-token', csrfToken);
  }

  const response = await fetch(path, { ...options, headers, credentials: 'include' });

  if (response.status === 204) {
    return undefined as T;
  }

  const text = await response.text();
  const data: unknown = text ? JSON.parse(text) : null;

  if (!response.ok) {
    const parsed = apiErrorSchema.safeParse(data);
    throw new ApiError(
      response.status,
      parsed.success ? parsed.data.error.code : 'REQUEST_FAILED',
      parsed.success ? parsed.data.error.message : `Request failed (${response.status})`,
      parsed.success ? parsed.data.error.details : undefined,
    );
  }

  return data as T;
}

export const api = {
  setupStatus: () => request<SetupStatus>('/api/auth/setup-status'),
  setup: (username: string, password: string) =>
    request<SessionResponse>('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  me: () => request<SessionResponse>('/api/auth/me'),
  login: (username: string, password: string) =>
    request<SessionResponse>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: () => request<void>('/api/auth/logout', { method: 'POST' }),

  listServices: () => request<ServiceDto[]>('/api/services'),
  getService: (id: string) => request<ServiceDto>(`/api/services/${id}`),
  createService: (payload: unknown) =>
    request<ServiceDto>('/api/services', { method: 'POST', body: JSON.stringify(payload) }),
  updateService: (id: string, payload: unknown) =>
    request<ServiceDto>(`/api/services/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteService: (id: string) => request<void>(`/api/services/${id}`, { method: 'DELETE' }),

  listStacks: () => request<ComposeStackDto[]>('/api/stacks'),
  getStack: (id: string) => request<ComposeStackDto>(`/api/stacks/${id}`),
  createStack: (payload: unknown) =>
    request<ComposeStackDto>('/api/stacks', { method: 'POST', body: JSON.stringify(payload) }),
  updateStack: (id: string, payload: unknown) =>
    request<ComposeStackDto>(`/api/stacks/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteStack: (id: string) => request<void>(`/api/stacks/${id}`, { method: 'DELETE' }),

  listMachines: () => request<MachineDto[]>('/api/machines'),
  getMachine: (id: string) => request<MachineDto>(`/api/machines/${id}`),
  createMachine: (payload: unknown) =>
    request<MachineDto>('/api/machines', { method: 'POST', body: JSON.stringify(payload) }),
  updateMachine: (id: string, payload: unknown) =>
    request<MachineDto>(`/api/machines/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteMachine: (id: string) => request<void>(`/api/machines/${id}`, { method: 'DELETE' }),
  restartMachine: (id: string) =>
    request<MachineActionResponse>(`/api/machines/${id}/restart`, { method: 'POST' }),

  getDashboard: () => request<DashboardResponse>('/api/dashboard'),
  listRuntimes: () => request<ServiceRuntimeDto[]>('/api/runtimes'),
  getLogs: (id: string, limit = 300) =>
    request<LogsResponse>(`/api/services/${id}/logs?limit=${limit}`),

  start: (id: string) => request<ServiceRuntimeDto>(`/api/services/${id}/start`, { method: 'POST' }),
  stop: (id: string) => request<ServiceRuntimeDto>(`/api/services/${id}/stop`, { method: 'POST' }),
  restart: (id: string) =>
    request<ServiceRuntimeDto>(`/api/services/${id}/restart`, { method: 'POST' }),
  checkHealth: (id: string) =>
    request<ServiceRuntimeDto>(`/api/services/${id}/check-health`, { method: 'POST' }),
};
