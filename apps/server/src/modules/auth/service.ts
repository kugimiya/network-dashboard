import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { AuthUser } from '@nd/shared';
import argon2 from 'argon2';
import type { AppConfig } from '../../config.js';
import type { AppDb } from '../../db/client.js';
import type { SessionRow } from '../../db/schema.js';
import {
  countUsers,
  createSession,
  createUser,
  deleteExpiredSessions,
  deleteSessionById,
  findSessionWithUser,
  findUserByUsername,
} from './repository.js';

export const SESSION_COOKIE = 'nd_session';
const SESSION_COOKIE_PATH = '/';
const MS_PER_DAY = 86_400_000;

export interface AuthContext {
  session: SessionRow;
  user: AuthUser;
}

export interface LoginResult {
  token: string;
  csrfToken: string;
  user: AuthUser;
  expiresAt: Date;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function sessionCookieOptions(config: AppConfig) {
  return {
    path: SESSION_COOKIE_PATH,
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: config.nodeEnv === 'production',
    maxAge: config.sessionTtlDays * 86_400,
  };
}

/** True while no account exists, i.e. the first-run super-admin still has to register. */
export function isSetupRequired(db: AppDb): boolean {
  return countUsers(db) === 0;
}

function openSession(
  db: AppDb,
  config: AppConfig,
  user: AuthUser,
): LoginResult {
  const token = newToken();
  const csrfToken = newToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.sessionTtlDays * MS_PER_DAY);

  createSession(db, {
    id: hashToken(token),
    userId: user.id,
    csrfToken,
    createdAt: now,
    expiresAt,
  });

  return { token, csrfToken, user, expiresAt };
}

/**
 * Registers the one and only first-run super-admin. Returns null when an account already
 * exists (setup is closed); callers map that to 409.
 */
export async function registerFirstAdmin(
  db: AppDb,
  config: AppConfig,
  username: string,
  password: string,
): Promise<LoginResult | null> {
  deleteExpiredSessions(db);

  if (countUsers(db) > 0) {
    return null;
  }

  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });

  // Hashing is async, so re-check before inserting to keep setup single-use.
  if (countUsers(db) > 0) {
    return null;
  }

  const user = { id: randomUUID(), username, passwordHash, createdAt: new Date() };
  createUser(db, user);

  return openSession(db, config, { id: user.id, username: user.username });
}

export async function loginUser(
  db: AppDb,
  config: AppConfig,
  username: string,
  password: string,
): Promise<LoginResult | null> {
  deleteExpiredSessions(db);

  const user = findUserByUsername(db, username);
  if (!user) {
    return null;
  }

  const valid = await argon2.verify(user.passwordHash, password);
  if (!valid) {
    return null;
  }

  return openSession(db, config, { id: user.id, username: user.username });
}

export function getAuthByToken(db: AppDb, token: string): AuthContext | null {
  const found = findSessionWithUser(db, hashToken(token));
  if (!found) {
    return null;
  }

  if (found.session.expiresAt.getTime() <= Date.now()) {
    deleteSessionById(db, found.session.id);
    return null;
  }

  return {
    session: found.session,
    user: { id: found.user.id, username: found.user.username },
  };
}

export function logoutSession(db: AppDb, sessionId: string): void {
  deleteSessionById(db, sessionId);
}

export function verifyCsrfToken(session: SessionRow, provided: string): boolean {
  const expected = Buffer.from(session.csrfToken);
  const actual = Buffer.from(provided);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
