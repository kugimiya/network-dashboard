import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { getSecretKey } from '../../lib/secrets.js';

export const PROXY_AUTH_PATH = '/_proxy-auth';

/** Per-service cookie name so one proxied app cannot reach another via the shared origin. */
export function proxyCookieName(slug: string): string {
  return `nd_proxy_${slug.replace(/[^a-z0-9-]/gi, '_')}`;
}

const TICKET_TTL_MS = 60_000;

export interface ProxyTicket {
  sessionId: string;
  userId: string;
  slug: string;
  expiresAt: number;
}

export interface ProxySessionClaims {
  sessionId: string;
  slug: string;
  expiresAt: number;
}

const tickets = new Map<string, ProxyTicket>();

function sweep(now: number): void {
  for (const [ticket, value] of tickets) {
    if (value.expiresAt <= now) {
      tickets.delete(ticket);
    }
  }
}

/** One-time, short-lived ticket handed from the dashboard origin to the proxy origin. */
export function createProxyTicket(sessionId: string, userId: string, slug: string): string {
  const now = Date.now();
  sweep(now);
  const ticket = randomBytes(32).toString('base64url');
  tickets.set(ticket, { sessionId, userId, slug, expiresAt: now + TICKET_TTL_MS });
  return ticket;
}

export function consumeProxyTicket(ticket: string | null | undefined): ProxyTicket | null {
  if (!ticket) {
    return null;
  }
  const found = tickets.get(ticket);
  if (!found) {
    return null;
  }
  tickets.delete(ticket);
  if (found.expiresAt <= Date.now()) {
    return null;
  }
  return found;
}

function sign(payload: string): string {
  const key = getSecretKey();
  if (!key) {
    throw new Error('Cannot sign proxy session: secret key is not initialized');
  }
  return createHmac('sha256', key).update(`proxy-session:${payload}`).digest('base64url');
}

/** Stateless, signed proxy session bound to one service slug and one dashboard session. */
export function issueProxySession(sessionId: string, slug: string, ttlMs: number): string {
  const payload = Buffer.from(
    JSON.stringify({ sid: sessionId, slug, exp: Date.now() + ttlMs }),
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

export function verifyProxySession(
  token: string | null | undefined,
  slug: string,
): ProxySessionClaims | null {
  if (!token) {
    return null;
  }
  const [payload, signature] = token.split('.');
  if (!payload || !signature) {
    return null;
  }

  const expected = Buffer.from(sign(payload));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
    return null;
  }

  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      sid?: unknown;
      slug?: unknown;
      exp?: unknown;
    };
    if (
      typeof claims.sid !== 'string' ||
      typeof claims.slug !== 'string' ||
      typeof claims.exp !== 'number'
    ) {
      return null;
    }
    if (claims.slug !== slug) {
      return null;
    }
    if (claims.exp <= Date.now()) {
      return null;
    }
    return { sessionId: claims.sid, slug: claims.slug, expiresAt: claims.exp };
  } catch {
    return null;
  }
}
