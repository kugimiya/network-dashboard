import { randomUUID } from 'node:crypto';
import { serviceInputSchema, type ServiceDto, type ServiceInput, type ServicePatch } from '@nd/shared';
import { asc, eq } from 'drizzle-orm';
import type { AppDb } from '../../db/client.js';
import {
  composeStacks,
  services,
  type ComposeStackRow,
  type NewServiceRow,
  type ServiceRow,
} from '../../db/schema.js';

function toDto(row: ServiceRow, stack?: ComposeStackRow): ServiceDto {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    kind: row.kind,
    workdir: row.workdir,
    startCommand: row.startCommand,
    stopCommand: row.stopCommand,
    composeStackId: row.composeStackId,
    machineId: row.kind === 'docker_compose' ? (stack?.machineId ?? null) : row.machineId,
    // Stacks are the source of truth; the legacy service column only covers old rows.
    composeFile: row.kind === 'docker_compose' ? (stack?.composeFile ?? row.composeFile) : null,
    composeProjectName: row.kind === 'docker_compose' ? (stack?.projectName ?? null) : null,
    composeService: row.composeService,
    targetUrl: row.targetUrl,
    // Legacy rows stored a single URL; treat it as the intranet probe.
    healthcheckIntranetUrl: row.healthcheckIntranetUrl ?? row.healthcheckUrl,
    healthcheckInternetUrl: row.healthcheckInternetUrl,
    healthcheckIntervalMs: row.healthcheckIntervalMs,
    enabled: row.enabled,
    showOnDashboard: row.showOnDashboard,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function getStack(db: AppDb, id: string | null): ComposeStackRow | undefined {
  if (!id) {
    return undefined;
  }
  return db.select().from(composeStacks).where(eq(composeStacks.id, id)).get();
}

function commonFields(dto: ServiceDto) {
  return {
    slug: dto.slug,
    name: dto.name,
    description: dto.description,
    enabled: dto.enabled,
    showOnDashboard: dto.showOnDashboard,
    workdir: dto.workdir,
    targetUrl: dto.targetUrl,
    healthcheckIntranetUrl: dto.healthcheckIntranetUrl,
    healthcheckInternetUrl: dto.healthcheckInternetUrl,
    healthcheckIntervalMs: dto.healthcheckIntervalMs,
  };
}

function toColumns(input: ServiceInput): Omit<NewServiceRow, 'id' | 'createdAt' | 'updatedAt'> {
  const common = {
    slug: input.slug,
    name: input.name,
    description: input.description,
    workdir: input.workdir,
    targetUrl: input.targetUrl,
    healthcheckIntranetUrl: input.healthcheckIntranetUrl,
    healthcheckInternetUrl: input.healthcheckInternetUrl,
    healthcheckIntervalMs: input.healthcheckIntervalMs,
    enabled: input.enabled,
    showOnDashboard: input.showOnDashboard,
  };

  return input.kind === 'command'
    ? {
        ...common,
        kind: 'command',
        startCommand: input.startCommand,
        stopCommand: input.stopCommand,
        composeStackId: null,
        machineId: input.machineId,
        composeFile: null,
        composeService: null,
      }
    : {
        ...common,
        kind: 'docker_compose',
        startCommand: null,
        stopCommand: null,
        composeStackId: input.composeStackId,
        // Compose services inherit their machine from the stack.
        machineId: null,
        composeFile: null,
        composeService: input.composeService,
      };
}

export function listServices(db: AppDb): ServiceDto[] {
  const stacks = db.select().from(composeStacks).all();
  const stacksById = new Map(stacks.map((stack) => [stack.id, stack]));

  return db
    .select()
    .from(services)
    .orderBy(asc(services.name))
    .all()
    .map((row) => toDto(row, row.composeStackId ? stacksById.get(row.composeStackId) : undefined));
}

export function getServiceById(db: AppDb, id: string): ServiceDto | undefined {
  const row = db.select().from(services).where(eq(services.id, id)).get();
  return row ? toDto(row, getStack(db, row.composeStackId)) : undefined;
}

export function getServiceBySlug(db: AppDb, slug: string): ServiceDto | undefined {
  const row = db.select().from(services).where(eq(services.slug, slug)).get();
  return row ? toDto(row, getStack(db, row.composeStackId)) : undefined;
}

export function createService(db: AppDb, input: ServiceInput): ServiceDto {
  const now = new Date();
  const id = randomUUID();

  db.insert(services)
    .values({ id, ...toColumns(input), createdAt: now, updatedAt: now })
    .run();

  return getServiceById(db, id)!;
}

function withoutMachineId(patch: ServicePatch): ServicePatch {
  const { machineId: _machineId, ...rest } = patch;
  return rest;
}

export function updateService(db: AppDb, current: ServiceDto, patch: ServicePatch): ServiceDto {
  const kind = patch.kind ?? current.kind;
  const common = commonFields(current);  // Only carry over fields belonging to the target kind; a kind switch must supply
  // the new kind's required fields and drops the old kind's fields.
  const merged: ServiceInput =
    kind === 'command'
      ? serviceInputSchema.parse({
          ...common,
          startCommand: current.kind === 'command' ? current.startCommand : null,
          stopCommand: current.kind === 'command' ? current.stopCommand : null,
          machineId: current.kind === 'command' ? current.machineId : null,
          ...patch,
          kind,
        })
      : serviceInputSchema.parse({
          ...common,
          composeStackId:
            current.kind === 'docker_compose' ? (current.composeStackId ?? undefined) : undefined,
          composeService: current.kind === 'docker_compose' ? current.composeService : null,
          ...withoutMachineId(patch),
          kind,
        });

  db.update(services)
    .set({ ...toColumns(merged), updatedAt: new Date() })
    .where(eq(services.id, current.id))
    .run();

  return getServiceById(db, current.id)!;
}

export function deleteService(db: AppDb, id: string): boolean {
  return db.delete(services).where(eq(services.id, id)).run().changes > 0;
}
