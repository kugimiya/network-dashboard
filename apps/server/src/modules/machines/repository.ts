import { randomUUID } from 'node:crypto';
import type { MachineDto, MachineInput } from '@nd/shared';
import { asc, eq } from 'drizzle-orm';
import type { AppDb } from '../../db/client.js';
import { composeStacks, machines, services, type MachineRow } from '../../db/schema.js';

function toDto(row: MachineRow): MachineDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    localIp: row.localIp,
    username: row.username,
    sshPort: row.sshPort,
    os: row.os,
    authType: row.authType,
    labels: row.labels,
    showOnDashboard: row.showOnDashboard,
    metrics: row.metrics as MachineDto['metrics'],
    hasPassword: Boolean(row.password),
    hasPrivateKey: Boolean(row.privateKey),
    hasSudoPassword: Boolean(row.sudoPassword),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function listMachines(db: AppDb): MachineDto[] {
  return db.select().from(machines).orderBy(asc(machines.name)).all().map(toDto);
}

export function getMachineById(db: AppDb, id: string): MachineDto | undefined {
  const row = db.select().from(machines).where(eq(machines.id, id)).get();
  return row ? toDto(row) : undefined;
}

export function getMachineByName(db: AppDb, name: string): MachineDto | undefined {
  const row = db.select().from(machines).where(eq(machines.name, name)).get();
  return row ? toDto(row) : undefined;
}

/** Internal only: includes SSH secrets so updates can preserve them. Never send to clients. */
export function getMachineRowById(db: AppDb, id: string): MachineRow | undefined {
  return db.select().from(machines).where(eq(machines.id, id)).get();
}

export function createMachine(db: AppDb, input: MachineInput): MachineDto {
  const now = new Date();
  const id = randomUUID();

  db.insert(machines)
    .values({
      id,
      ...input,
      password: input.authType === 'password' ? input.password : null,
      privateKey: input.authType === 'key' ? input.privateKey : null,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  return getMachineById(db, id)!;
}

export function updateMachine(db: AppDb, current: MachineDto, input: MachineInput): MachineDto {
  db.update(machines)
    .set({
      ...input,
      password: input.authType === 'password' ? input.password : null,
      privateKey: input.authType === 'key' ? input.privateKey : null,
      updatedAt: new Date(),
    })
    .where(eq(machines.id, current.id))
    .run();

  return getMachineById(db, current.id)!;
}

export function countMachineReferences(db: AppDb, machineId: string): number {
  const stackCount = db
    .select()
    .from(composeStacks)
    .where(eq(composeStacks.machineId, machineId))
    .all().length;
  const serviceCount = db
    .select()
    .from(services)
    .where(eq(services.machineId, machineId))
    .all().length;
  return stackCount + serviceCount;
}

export function deleteMachine(db: AppDb, id: string): boolean {
  return db.delete(machines).where(eq(machines.id, id)).run().changes > 0;
}
