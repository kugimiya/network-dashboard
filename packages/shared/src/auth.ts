import { z } from 'zod';

export const authUserSchema = z.object({
  id: z.string(),
  username: z.string(),
});

export type AuthUser = z.infer<typeof authUserSchema>;

const usernameSchema = z.string().trim().min(1).max(64);

export const loginRequestSchema = z
  .object({
    username: usernameSchema,
    password: z.string().min(1).max(255),
  })
  .strict();

export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const setupStatusSchema = z.object({
  needsSetup: z.boolean(),
});

export type SetupStatus = z.infer<typeof setupStatusSchema>;

/** First-run registration of the super-admin account. */
export const setupRequestSchema = z
  .object({
    username: usernameSchema,
    password: z.string().min(12).max(255),
  })
  .strict();

export type SetupRequest = z.infer<typeof setupRequestSchema>;

export const sessionResponseSchema = z.object({
  user: authUserSchema,
  csrfToken: z.string().min(1),
});

export type SessionResponse = z.infer<typeof sessionResponseSchema>;
