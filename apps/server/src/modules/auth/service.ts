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
    secure: config.cookieSecure,
    maxAge: config.sessionTtlDays * 86_400,
  };
}

/** True while no account exists and setup has not been administratively disabled. */
export function isSetupRequired(db: AppDb, config?: AppConfig): boolean {
  if (config?.setupDisabled) {
    return false;
  }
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

  // Strictly single-use: setup is closed as soon as any account exists, and can be
  // administratively disabled altogether with SETUP_DISABLED=true.
  if (config.setupDisabled || countUsers(db) > 0) {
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

/** Argon2 hash used to equalize timing when a username does not exist. */
let dummyHash: Promise<string> | null = null;
function getDummyHash(): Promise<string> {
  dummyHash ??= argon2.hash(randomBytes(16).toString('hex'), { type: argon2.argon2id });
  return dummyHash;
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
    // Verify against a throwaway hash so unknown usernames take as long as known ones.
    await argon2.verify(await getDummyHash(), password).catch(() => false);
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
