import { z } from 'zod';

export const serviceKindSchema = z.enum(['command', 'docker_compose']);
export type ServiceKind = z.infer<typeof serviceKindSchema>;

export const slugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, digits and single hyphens');

const httpUrlSchema = z.string().url().refine((value) => {
  const { protocol } = new URL(value);
  return protocol === 'http:' || protocol === 'https:';
}, 'Only http and https URLs are supported');

const baseFields = {
  slug: slugSchema,
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).default(''),
  enabled: z.boolean().default(true),
  showOnDashboard: z.boolean().default(true),
  workdir: z.string().min(1),
  targetUrl: httpUrlSchema.nullable().default(null),
  /** Probe URL reachable from the local network (falls back to `targetUrl`). */
  healthcheckIntranetUrl: httpUrlSchema.nullable().default(null),
  /** Probe URL reachable from the public internet. */
  healthcheckInternetUrl: httpUrlSchema.nullable().default(null),
  healthcheckIntervalMs: z.number().int().min(1000).max(600_000).default(15_000),
};

export const commandServiceInputSchema = z
  .object({
    ...baseFields,
    kind: z.literal('command'),
    startCommand: z.string().min(1),
    stopCommand: z.string().min(1).nullable().default(null),
    machineId: z.string().min(1).nullable().default(null),
  })
  .strict();

export const composeServiceInputSchema = z
  .object({
    ...baseFields,
    kind: z.literal('docker_compose'),
    // The compose file/workdir live on the stack; the service only names its container.
    composeStackId: z.string().min(1),
    composeService: z.string().min(1).nullable().default(null),
  })
  .strict();

export const serviceInputSchema = z.discriminatedUnion('kind', [
  commandServiceInputSchema,
  composeServiceInputSchema,
]);

export type ServiceInput = z.infer<typeof serviceInputSchema>;

export const servicePatchSchema = z
  .object({
    slug: slugSchema.optional(),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    enabled: z.boolean().optional(),
    showOnDashboard: z.boolean().optional(),
    workdir: z.string().min(1).optional(),
    targetUrl: httpUrlSchema.nullable().optional(),
    healthcheckIntranetUrl: httpUrlSchema.nullable().optional(),
    healthcheckInternetUrl: httpUrlSchema.nullable().optional(),
    healthcheckIntervalMs: z.number().int().min(1000).max(600_000).optional(),
    kind: serviceKindSchema.optional(),
    startCommand: z.string().min(1).nullable().optional(),
    stopCommand: z.string().min(1).nullable().optional(),
    composeStackId: z.string().min(1).optional(),
    composeService: z.string().min(1).nullable().optional(),
    machineId: z.string().min(1).nullable().optional(),
  })
  .strict();

export type ServicePatch = z.infer<typeof servicePatchSchema>;

export const serviceSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  kind: serviceKindSchema,
  workdir: z.string(),
  startCommand: z.string().nullable(),
  stopCommand: z.string().nullable(),
  composeStackId: z.string().nullable(),
  /** Effective machine: command services use their own, compose services inherit the stack. */
  machineId: z.string().nullable(),
  /** Resolved from the compose stack; never supplied by clients. */
  composeFile: z.string().nullable(),
  /** Resolved from the compose stack; passed to Docker as `-p`. */
  composeProjectName: z.string().nullable(),
  composeService: z.string().nullable(),
  targetUrl: z.string().nullable(),
  healthcheckIntranetUrl: z.string().nullable(),
  healthcheckInternetUrl: z.string().nullable(),
  healthcheckIntervalMs: z.number(),
  enabled: z.boolean(),
  showOnDashboard: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type ServiceDto = z.infer<typeof serviceSchema>;
