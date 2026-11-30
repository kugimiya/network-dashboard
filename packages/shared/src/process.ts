import { z } from 'zod';

export const serviceStatusSchema = z.enum([
  'stopped',
  'starting',
  'running',
  'stopping',
  'error',
]);

export type ServiceStatus = z.infer<typeof serviceStatusSchema>;

export const healthStatusSchema = z.enum(['unknown', 'healthy', 'unhealthy']);
export type HealthStatus = z.infer<typeof healthStatusSchema>;

export const logStreamSchema = z.enum(['stdout', 'stderr', 'system']);
export type LogStream = z.infer<typeof logStreamSchema>;

export const logLineSchema = z.object({
  seq: z.number().int().nonnegative(),
  stream: logStreamSchema,
  line: z.string(),
  at: z.string(),
});

export type LogLine = z.infer<typeof logLineSchema>;

/** Result of one probe (intranet or internet). `url` is the effective URL that was checked. */
export const healthProbeSchema = z.object({
  url: z.string().nullable(),
  health: healthStatusSchema,
  checkedAt: z.string().nullable(),
  latencyMs: z.number().int().nullable(),
  message: z.string().nullable(),
});

export type HealthProbe = z.infer<typeof healthProbeSchema>;

export const serviceRuntimeSchema = z.object({
  serviceId: z.string(),
  status: serviceStatusSchema,
  pid: z.number().int().nullable(),
  startedAt: z.string().nullable(),
  stoppedAt: z.string().nullable(),
  lastExitCode: z.number().int().nullable(),
  message: z.string().nullable(),
  /** Aggregate health across the configured probes. */
  health: healthStatusSchema,
  healthCheckedAt: z.string().nullable(),
  healthLatencyMs: z.number().int().nullable(),
  healthMessage: z.string().nullable(),
  /** Local-network probe state. */
  intranet: healthProbeSchema,
  /** Public-internet probe state. */
  internet: healthProbeSchema,
  updatedAt: z.string(),
});

export type ServiceRuntimeDto = z.infer<typeof serviceRuntimeSchema>;

export const logsResponseSchema = z.object({
  logs: z.array(logLineSchema),
});

export type LogsResponse = z.infer<typeof logsResponseSchema>;

export const processEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('status'), runtime: serviceRuntimeSchema }),
  z.object({ type: z.literal('log'), serviceId: z.string(), line: logLineSchema }),
]);

export type ProcessEvent = z.infer<typeof processEventSchema>;
