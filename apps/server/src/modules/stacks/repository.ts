import { randomUUID } from 'node:crypto';
import type { ComposeStackDto, ComposeStackInput, ComposeStackPatch } from '@nd/shared';
import { asc, eq } from 'drizzle-orm';
import type { AppDb } from '../../db/client.js';
import { composeStacks, services, type ComposeStackRow } from '../../db/schema.js';

function toDto(row: ComposeStackRow): ComposeStackDto {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    workdir: row.workdir,
    composeFile: row.composeFile,
    projectName: row.projectName,
    machineId: row.machineId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function listComposeStacks(db: AppDb): ComposeStackDto[] {
  return db
    .select()
    .from(composeStacks)
    .orderBy(asc(composeStacks.name))
    .all()
    .map(toDto);
}

export function getComposeStackById(db: AppDb, id: string): ComposeStackDto | undefined {
  const row = db.select().from(composeStacks).where(eq(composeStacks.id, id)).get();
  return row ? toDto(row) : undefined;
}

export function getComposeStackBySlug(db: AppDb, slug: string): ComposeStackDto | undefined {
  const row = db.select().from(composeStacks).where(eq(composeStacks.slug, slug)).get();
  return row ? toDto(row) : undefined;
}

export function countStackServices(db: AppDb, stackId: string): number {
  return db.select().from(services).where(eq(services.composeStackId, stackId)).all().length;
}

export function createComposeStack(db: AppDb, input: ComposeStackInput): ComposeStackDto {
  const now = new Date();
  const id = randomUUID();

  db.insert(composeStacks)
    .values({ id, ...input, createdAt: now, updatedAt: now })
    .run();

  return getComposeStackById(db, id)!;
}

export function updateComposeStack(
  db: AppDb,
  current: ComposeStackDto,
  patch: ComposeStackPatch,
): ComposeStackDto {
  db.update(composeStacks)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(composeStacks.id, current.id))
    .run();

  return getComposeStackById(db, current.id)!;
}

export function deleteComposeStack(db: AppDb, id: string): boolean {
  return db.delete(composeStacks).where(eq(composeStacks.id, id)).run().changes > 0;
}
