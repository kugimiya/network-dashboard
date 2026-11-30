import { randomUUID } from 'node:crypto';
import type { MachineDto, MachineInput } from '@nd/shared';
import { asc, eq } from 'drizzle-orm';
import type { AppDb } from '../../db/client.js';
import { composeStacks, machines, services, type MachineRow } from '../../db/schema.js';
import { decryptSecret, encryptSecret, isEncrypted } from '../../lib/secrets.js';

/** Rows are stored with encrypted secrets; decrypt only for internal use (never serialized). */
function decryptRow(row: MachineRow): MachineRow {
  return {
    ...row,
    password: decryptSecret(row.password),
    privateKey: decryptSecret(row.privateKey),
    sudoPassword: decryptSecret(row.sudoPassword),
  };
}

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
  const row = db.select().from(machines).where(eq(machines.id, id)).get();
  return row ? decryptRow(row) : undefined;
}

export function createMachine(db: AppDb, input: MachineInput): MachineDto {
  const now = new Date();
  const id = randomUUID();

  db.insert(machines)
    .values({
      id,
      ...input,
      password: input.authType === 'password' ? encryptSecret(input.password) : null,
      privateKey: input.authType === 'key' ? encryptSecret(input.privateKey) : null,
      sudoPassword: encryptSecret(input.sudoPassword),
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
      password: input.authType === 'password' ? encryptSecret(input.password) : null,
      privateKey: input.authType === 'key' ? encryptSecret(input.privateKey) : null,
      sudoPassword: encryptSecret(input.sudoPassword),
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

/**
 * One-time upgrade of rows written before encryption was introduced. Plaintext values are
 * re-encrypted in place so an existing database stops leaking secrets after the next boot.
 */
export function migratePlaintextSecrets(db: AppDb): void {
  const rows = db.select().from(machines).all();
  for (const row of rows) {
    const needsPassword = row.password !== null && !isEncrypted(row.password);
    const needsKey = row.privateKey !== null && !isEncrypted(row.privateKey);
    const needsSudo = row.sudoPassword !== null && !isEncrypted(row.sudoPassword);
    if (!needsPassword && !needsKey && !needsSudo) {
      continue;
    }
    db.update(machines)
      .set({
        password: needsPassword ? encryptSecret(row.password) : row.password,
        privateKey: needsKey ? encryptSecret(row.privateKey) : row.privateKey,
        sudoPassword: needsSudo ? encryptSecret(row.sudoPassword) : row.sudoPassword,
      })
      .where(eq(machines.id, row.id))
      .run();
  }
}
