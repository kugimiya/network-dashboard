import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
});

export const sessions = sqliteTable(
  'sessions',
  {
    // sha256 of the opaque cookie token; the raw token is never stored
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    csrfToken: text('csrf_token').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [index('sessions_expires_at_idx').on(table.expiresAt)],
);

export const machines = sqliteTable('machines', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  description: text('description').notNull().default(''),
  localIp: text('local_ip').notNull(),
  username: text('username').notNull(),
  sshPort: integer('ssh_port').notNull().default(22),
  os: text('os', { enum: ['linux', 'macos', 'windows'] }).notNull().default('linux'),
  authType: text('auth_type', { enum: ['password', 'key'] }).notNull(),
  password: text('password'),
  privateKey: text('private_key'),
  sudoPassword: text('sudo_password'),
  labels: text('labels', { mode: 'json' }).$type<string[]>().notNull().default([]),
  showOnDashboard: integer('show_on_dashboard', { mode: 'boolean' }).notNull().default(true),
  metrics: text('metrics', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .default(['cpu', 'memory', 'load', 'storage', 'temperature', 'uptime']),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

export const composeStacks = sqliteTable('compose_stacks', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  workdir: text('workdir').notNull(),
  composeFile: text('compose_file').notNull(),
  projectName: text('project_name'),
  machineId: text('machine_id').references(() => machines.id, { onDelete: 'set null' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

export const services = sqliteTable('services', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  kind: text('kind', { enum: ['command', 'docker_compose'] }).notNull(),
  workdir: text('workdir').notNull(),
  startCommand: text('start_command'),
  stopCommand: text('stop_command'),
  composeStackId: text('compose_stack_id').references(() => composeStacks.id, {
    onDelete: 'set null',
  }),
  // Command services run on this machine; compose services inherit it from their stack.
  machineId: text('machine_id').references(() => machines.id, { onDelete: 'set null' }),
  // Legacy column kept for databases created before compose-stack normalization.
  composeFile: text('compose_file'),
  composeService: text('compose_service'),
  targetUrl: text('target_url'),
  // Legacy single-URL column kept for pre-dual-probe databases; read as the intranet fallback.
  healthcheckUrl: text('healthcheck_url'),
  healthcheckIntranetUrl: text('healthcheck_intranet_url'),
  healthcheckInternetUrl: text('healthcheck_internet_url'),
  healthcheckIntervalMs: integer('healthcheck_interval_ms').notNull().default(15_000),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  showOnDashboard: integer('show_on_dashboard', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

export type ServiceRow = typeof services.$inferSelect;
export type NewServiceRow = typeof services.$inferInsert;

export type ComposeStackRow = typeof composeStacks.$inferSelect;
export type NewComposeStackRow = typeof composeStacks.$inferInsert;

export type MachineRow = typeof machines.$inferSelect;
export type NewMachineRow = typeof machines.$inferInsert;

export type UserRow = typeof users.$inferSelect;
export type NewUserRow = typeof users.$inferInsert;

export type SessionRow = typeof sessions.$inferSelect;
export type NewSessionRow = typeof sessions.$inferInsert;
