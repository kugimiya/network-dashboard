import { z } from 'zod';

export const composeStackInputSchema = z
  .object({
    slug: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, digits and single hyphens'),
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).default(''),
    workdir: z.string().min(1),
    composeFile: z.string().min(1),
    projectName: z
      .string()
      .trim()
      .min(1)
      .max(63)
      .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Use lowercase letters, digits, hyphens or underscores')
      .nullable()
      .default(null),
    machineId: z.string().min(1).nullable().default(null),
  })
  .strict();

export type ComposeStackInput = z.infer<typeof composeStackInputSchema>;

export const composeStackPatchSchema = z
  .object({
    slug: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, digits and single hyphens')
      .optional(),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    workdir: z.string().min(1).optional(),
    composeFile: z.string().min(1).optional(),
    projectName: z
      .string()
      .trim()
      .min(1)
      .max(63)
      .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Use lowercase letters, digits, hyphens or underscores')
      .nullable()
      .optional(),
    machineId: z.string().min(1).nullable().optional(),
  })
  .strict();

export type ComposeStackPatch = z.infer<typeof composeStackPatchSchema>;

export const composeStackSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  workdir: z.string(),
  composeFile: z.string(),
  projectName: z.string().nullable(),
  machineId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type ComposeStackDto = z.infer<typeof composeStackSchema>;
