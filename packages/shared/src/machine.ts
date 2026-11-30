import { z } from 'zod';

export const machineAuthTypeSchema = z.enum(['password', 'key']);
export type MachineAuthType = z.infer<typeof machineAuthTypeSchema>;

export const machineOsSchema = z.enum(['linux', 'macos', 'windows']);
export type MachineOs = z.infer<typeof machineOsSchema>;

export const machineMetricKeySchema = z.enum([
  'cpu',
  'memory',
  'load',
  'storage',
  'temperature',
  'uptime',
]);
export type MachineMetricKey = z.infer<typeof machineMetricKeySchema>;

export const ALL_MACHINE_METRICS: MachineMetricKey[] = [
  'cpu',
  'memory',
  'load',
  'storage',
  'temperature',
  'uptime',
];

const labelSchema = z.string().trim().min(1).max(32);
const labelsSchema = z.array(labelSchema).max(20).default([]);

const machineFields = {
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).default(''),
  localIp: z.string().trim().min(1).max(255),
  username: z.string().trim().min(1).max(64),
  sshPort: z.number().int().min(1).max(65_535).default(22),
  os: machineOsSchema.default('linux'),
  authType: machineAuthTypeSchema,
  password: z.string().min(1).max(1024).nullable().default(null),
  privateKey: z.string().min(1).max(65_536).nullable().default(null),
  /** Password for `sudo -S`; independent from the SSH password. Stored raw, never returned. */
  sudoPassword: z.string().min(1).max(1024).nullable().default(null),
  labels: labelsSchema,
  showOnDashboard: z.boolean().default(true),
  metrics: z.array(machineMetricKeySchema).max(12).default(ALL_MACHINE_METRICS),
};

function requireMatchingSecret(
  value: { authType: MachineAuthType; password: string | null; privateKey: string | null },
  context: z.RefinementCtx,
): void {
  if (value.authType === 'password' && !value.password) {
    context.addIssue({
      code: 'custom',
      path: ['password'],
      message: 'A password is required when auth type is "password"',
    });
  }
  if (value.authType === 'key' && !value.privateKey) {
    context.addIssue({
      code: 'custom',
      path: ['privateKey'],
      message: 'A private key is required when auth type is "key"',
    });
  }
}

export const machineInputSchema = z
  .object(machineFields)
  .strict()
  .superRefine(requireMatchingSecret);

export type MachineInput = z.infer<typeof machineInputSchema>;

export const machinePatchSchema = z
  .object({
    name: machineFields.name.optional(),
    description: z.string().max(2000).optional(),
    localIp: machineFields.localIp.optional(),
    username: machineFields.username.optional(),
    sshPort: z.number().int().min(1).max(65_535).optional(),
    os: machineOsSchema.optional(),
    authType: machineAuthTypeSchema.optional(),
    password: z.string().min(1).max(1024).nullable().optional(),
    privateKey: z.string().min(1).max(65_536).nullable().optional(),
    sudoPassword: z.string().min(1).max(1024).nullable().optional(),
    labels: z.array(labelSchema).max(20).optional(),
    showOnDashboard: z.boolean().optional(),
    metrics: z.array(machineMetricKeySchema).max(12).optional(),
  })
  .strict();

export type MachinePatch = z.infer<typeof machinePatchSchema>;

/** Secrets never leave the server; only their presence is exposed. */
export const machineSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  localIp: z.string(),
  username: z.string(),
  sshPort: z.number(),
  os: machineOsSchema,
  authType: machineAuthTypeSchema,
  labels: z.array(z.string()),
  showOnDashboard: z.boolean(),
  metrics: z.array(machineMetricKeySchema),
  hasPassword: z.boolean(),
  hasPrivateKey: z.boolean(),
  hasSudoPassword: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type MachineDto = z.infer<typeof machineSchema>;

/** Live values collected over SSH. Any field may be null when the host lacks the source. */
export const machineMetricsSchema = z.object({
  cpuPercent: z.number().nullable(),
  memoryUsedBytes: z.number().nullable(),
  memoryTotalBytes: z.number().nullable(),
  load1: z.number().nullable(),
  load5: z.number().nullable(),
  load15: z.number().nullable(),
  storageUsedBytes: z.number().nullable(),
  storageTotalBytes: z.number().nullable(),
  temperatureC: z.number().nullable(),
  uptimeSeconds: z.number().nullable(),
  collectedAt: z.string(),
});

export type MachineMetrics = z.infer<typeof machineMetricsSchema>;

export const machineStatusSchema = z.enum(['online', 'offline']);
export type MachineStatus = z.infer<typeof machineStatusSchema>;

export const dashboardMachineSchema = machineSchema.extend({
  status: machineStatusSchema,
  liveMetrics: machineMetricsSchema.nullable(),
  metricsError: z.string().nullable(),
});

export type DashboardMachine = z.infer<typeof dashboardMachineSchema>;

export const dashboardResponseSchema = z.object({
  machines: z.array(dashboardMachineSchema),
});

export type DashboardResponse = z.infer<typeof dashboardResponseSchema>;

export const machineActionResponseSchema = z.object({
  ok: z.boolean(),
  message: z.string(),
});

export type MachineActionResponse = z.infer<typeof machineActionResponseSchema>;
