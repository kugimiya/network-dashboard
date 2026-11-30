import { eq, lt } from 'drizzle-orm';
import type { AppDb } from '../../db/client.js';
import {
  sessions,
  users,
  type NewSessionRow,
  type NewUserRow,
  type SessionRow,
  type UserRow,
} from '../../db/schema.js';

export function countUsers(db: AppDb): number {
  return db.select().from(users).limit(1).all().length;
}

export function findUserByUsername(db: AppDb, username: string): UserRow | undefined {
  return db.select().from(users).where(eq(users.username, username)).get();
}

export function createUser(db: AppDb, row: NewUserRow): void {
  db.insert(users).values(row).run();
}

export function createSession(db: AppDb, row: NewSessionRow): void {
  db.insert(sessions).values(row).run();
}

export interface SessionWithUser {
  session: SessionRow;
  user: UserRow;
}

export function findSessionWithUser(db: AppDb, sessionId: string): SessionWithUser | undefined {
  return db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.id, sessionId))
    .get();
}

export function deleteSessionById(db: AppDb, sessionId: string): void {
  db.delete(sessions).where(eq(sessions.id, sessionId)).run();
}

export function deleteExpiredSessions(db: AppDb, now = new Date()): void {
  db.delete(sessions).where(lt(sessions.expiresAt, now)).run();
}
