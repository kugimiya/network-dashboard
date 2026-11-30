import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError } from '../../lib/errors.js';
import { getAuthByToken, SESSION_COOKIE, type AuthContext } from '../auth/service.js';
import { deleteSessionById, findSessionWithUser } from '../auth/repository.js';
import { getServiceBySlug } from '../services/repository.js';
import {
  consumeProxyTicket,
  createProxyTicket,
  issueProxySession,
  PROXY_AUTH_PATH,
  proxyCookieName,
  verifyProxySession,
} from './proxy-auth.js';
import { rewriteCss, rewriteHtml, rewriteJs, rewriteLocation, rewriteSetCookie } from './rewriter.js';

const MAX_REWRITE_BYTES = 5 * 1024 * 1024;
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

interface ProxyPath {
  slug: string;
  rest: string;
  search: string;
}

export function parseProxyPath(rawUrl: string): ProxyPath | null {
  const queryIndex = rawUrl.indexOf('?');
  const rawPath = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
  const search = queryIndex >= 0 ? rawUrl.slice(queryIndex) : '';
  const match = /^\/proxy\/([^/]+)(\/.*)?$/.exec(rawPath);
  if (!match?.[1]) {
    return null;
  }

  let slug: string;
  try {
    slug = decodeURIComponent(match[1]);
  } catch {
    return null;
  }

  return { slug, rest: match[2] ?? '', search };
}

function stripSessionCookie(cookie: string): string {
  return cookie
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith(`${SESSION_COOKIE}=`))
    .join('; ');
}

function getCookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) {
    return undefined;
  }
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    const index = trimmed.indexOf('=');
    if (index > 0 && trimmed.slice(0, index) === name) {
      return trimmed.slice(index + 1);
    }
  }
  return undefined;
}

/** Lowercased hostname without a port, safe for comparing against configured hosts. */
export function normalizeHost(value: string | undefined | null): string {
  if (!value) {
    return '';
  }
  const first = value.split(',')[0]?.trim() ?? '';
  const withoutScheme = first.replace(/^[a-z]+:\/\//i, '');
  if (withoutScheme.startsWith('[')) {
    const end = withoutScheme.indexOf(']');
    return end >= 0 ? withoutScheme.slice(0, end + 1).toLowerCase() : withoutScheme.toLowerCase();
  }
  return withoutScheme.split(':')[0]?.toLowerCase() ?? '';
}

function buildRequestHeaders(
  incoming: http.IncomingHttpHeaders,
  target: URL,
  clientIp: string,
  protocol: string,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};

  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) {
      continue;
    }
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower === 'accept-encoding') {
      continue;
    }
    // Never leak the dashboard's session/CSRF or a spoofable forwarding chain upstream.
    if (lower === 'x-csrf-token' || lower === 'x-forwarded-for' || lower === 'x-forwarded-host' || lower === 'x-forwarded-proto') {
      continue;
    }
    if (lower === 'cookie') {
      headers[key] = stripSessionCookie(String(value));
      continue;
    }
    headers[key] = value;
  }

  headers.host = target.host;
  headers['accept-encoding'] = 'identity';
  headers['x-forwarded-host'] = incoming.host ?? '';
  headers['x-forwarded-proto'] = protocol;
  headers['x-forwarded-for'] = clientIp;

  // Some upstreams validate Origin/Referer; point them at the real target.
  if (incoming.origin) {
    headers.origin = target.origin;
  }
  if (incoming.referer) {
    headers.referer = `${target.origin}/`;
  }

  return headers;
}

function buildResponseHeaders(
  incoming: http.IncomingHttpHeaders,
  slug: string,
  targetOrigin: string,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};

  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) {
      continue;
    }
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) {
      continue;
    }
    if (
      lower === 'content-security-policy' ||
      lower === 'content-security-policy-report-only' ||
      lower === 'x-frame-options'
    ) {
      continue;
    }
    if (lower === 'set-cookie') {
      const cookies = Array.isArray(value) ? value : [value];
      headers['set-cookie'] = cookies.map((cookie) => rewriteSetCookie(cookie, slug));
      continue;
    }
    if (lower === 'location' || lower === 'content-location') {
      const first = Array.isArray(value) ? value[0] : value;
      headers[lower] = first === undefined ? undefined : rewriteLocation(first, slug, targetOrigin);
      continue;
    }
    headers[key] = value;
  }

  return headers;
}

function streamResponse(
  upstream: http.IncomingMessage,
  raw: http.ServerResponse,
  status: number,
  headers: http.OutgoingHttpHeaders,
): void {
  raw.writeHead(status, headers);
  upstream.on('error', () => raw.destroy());
  upstream.pipe(raw);
}

async function sendRewritten(
  upstream: http.IncomingMessage,
  raw: http.ServerResponse,
  status: number,
  headers: http.OutgoingHttpHeaders,
  kind: 'html' | 'css' | 'js',
  slug: string,
  targetOrigin: string,
): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  let streaming = false;

  for await (const chunk of upstream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

    if (streaming) {
      raw.write(buffer);
      continue;
    }

    chunks.push(buffer);
    size += buffer.length;

    if (size > MAX_REWRITE_BYTES) {
      streaming = true;
      delete headers['content-length'];
      raw.writeHead(status, headers);
      for (const buffered of chunks) {
        raw.write(buffered);
      }
      chunks.length = 0;
    }
  }

  if (streaming) {
    raw.end();
    return;
  }

  const original = Buffer.concat(chunks);
  let output = original;

  try {
    const text = original.toString('utf8');
    const context = { slug, targetOrigin };
    const rewritten =
      kind === 'html' ? rewriteHtml(text, context) : kind === 'css' ? rewriteCss(text, context) : rewriteJs(text, context);
    output = Buffer.from(rewritten, 'utf8');
  } catch {
    output = original;
  }

  delete headers['content-encoding'];
  delete headers['etag'];
  delete headers['last-modified'];
  delete headers['content-md5'];
  delete headers['digest'];
  headers['content-length'] = String(output.length);

  raw.writeHead(status, headers);
  raw.end(output);
}

async function handleUpstreamResponse(
  upstream: http.IncomingMessage,
  raw: http.ServerResponse,
  method: string,
  slug: string,
  targetOrigin: string,
): Promise<void> {
  const status = upstream.statusCode ?? 502;
  const headers = buildResponseHeaders(upstream.headers, slug, targetOrigin);
  const noBody = method === 'HEAD' || status === 204 || status === 304;
  const encoded = upstream.headers['content-encoding'] !== undefined && upstream.headers['content-encoding'] !== 'identity';

  const contentType = String(upstream.headers['content-type'] ?? '');
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  const charsetMatch = /charset\s*=\s*"?([^";]+)/i.exec(contentType);
  const charset = charsetMatch?.[1]?.trim().toLowerCase();
  const textSafe = !charset || ['utf-8', 'utf8', 'us-ascii', 'ascii'].includes(charset);
  const kind =
    mime === 'text/html'
      ? ('html' as const)
      : mime === 'text/css'
        ? ('css' as const)
        : mime === 'application/javascript' || mime === 'text/javascript' || mime === 'application/x-javascript'
          ? ('js' as const)
          : null;

  const declaredLength = Number(upstream.headers['content-length'] ?? Number.NaN);
  const tooLarge = Number.isFinite(declaredLength) && declaredLength > MAX_REWRITE_BYTES;

  if (noBody) {
    raw.writeHead(status, headers);
    raw.end();
    return;
  }

  if (!kind || encoded || !textSafe || tooLarge || status < 200 || status >= 300) {
    streamResponse(upstream, raw, status, headers);
    return;
  }

  await sendRewritten(upstream, raw, status, headers, kind, slug, targetOrigin);
}

function sendJson(raw: http.ServerResponse, status: number, code: string, message: string): void {
  if (raw.headersSent) {
    raw.destroy();
    return;
  }
  raw.writeHead(status, { 'content-type': 'application/json' });
  raw.end(JSON.stringify({ error: { code, message } }));
}

export async function handleHttpProxy(
  app: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const parsed = parseProxyPath(request.raw.url ?? '');
  if (!parsed) {
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Invalid proxy path' } });
    return;
  }

  if (parsed.rest === '') {
    const location = `/proxy/${encodeURIComponent(parsed.slug)}/${parsed.search}`;
    reply.code(308).header('location', location).send();
    return;
  }

  const service = getServiceBySlug(app.db, parsed.slug);
  if (!service || !service.enabled || !service.targetUrl) {
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Proxied service not found' } });
    return;
  }

  let target: URL;
  try {
    target = new URL(service.targetUrl);
  } catch {
    reply.code(502).send({ error: { code: 'BAD_TARGET', message: 'Service target URL is invalid' } });
    return;
  }

  const outgoingHeaders = buildRequestHeaders(
    request.raw.headers,
    target,
    request.ip,
    request.protocol,
  );
  const transport = target.protocol === 'https:' ? https : http;

  reply.hijack();
  const raw = reply.raw;

  const upstreamRequest = transport.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: request.raw.method,
      path: `${parsed.rest}${parsed.search}`,
      headers: outgoingHeaders,
    },
    (upstreamResponse) => {
      void handleUpstreamResponse(
        upstreamResponse,
        raw,
        request.raw.method ?? 'GET',
        parsed.slug,
        target.origin,
      ).catch(() => raw.destroy());
    },
  );

  upstreamRequest.on('error', (error) => {
    sendJson(raw, 502, 'BAD_GATEWAY', error.message);
  });

  request.raw.on('aborted', () => upstreamRequest.destroy());
  request.raw.on('error', () => upstreamRequest.destroy());
  request.raw.pipe(upstreamRequest);
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  if (!socket.destroyed) {
    socket.write(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
    socket.destroy();
  }
}

function trackSocket(socket: Duplex, tunnels: Set<Duplex>): void {
  tunnels.add(socket);
  socket.once('close', () => {
    tunnels.delete(socket);
  });
}

function authFromSessionId(app: FastifyInstance, sessionId: string): AuthContext | null {
  const found = findSessionWithUser(app.db, sessionId);
  if (!found) {
    return null;
  }
  if (found.session.expiresAt.getTime() <= Date.now()) {
    deleteSessionById(app.db, found.session.id);
    return null;
  }
  return {
    session: found.session,
    user: { id: found.user.id, username: found.user.username },
  };
}

/** Proxy-origin auth: signed cookie bound to a service slug and a live dashboard session. */
export function getProxyAuth(
  app: FastifyInstance,
  cookieHeader: string | undefined,
  slug: string,
): AuthContext | null {
  const claims = verifyProxySession(getCookieValue(cookieHeader, proxyCookieName(slug)), slug);
  if (!claims) {
    return null;
  }
  return authFromSessionId(app, claims.sessionId);
}

async function handleUpgrade(
  app: FastifyInstance,
  request: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  tunnels: Set<Duplex>,
): Promise<void> {
  const parsed = parseProxyPath(request.url ?? '');
  if (!parsed || parsed.rest === '') {
    rejectUpgrade(socket, 404, 'Not Found');
    return;
  }

  const service = getServiceBySlug(app.db, parsed.slug);
  if (!service || !service.enabled || !service.targetUrl) {
    rejectUpgrade(socket, 404, 'Not Found');
    return;
  }

  const config = app.appConfig;
  const host = normalizeHost(request.headers.host);
  const proxyHost = config.proxyHost ? normalizeHost(config.proxyHost) : null;

  let authorized: boolean;
  if (proxyHost) {
    // Separate origin: only the proxy host may tunnel, using the per-service proxy cookie.
    const originHost = normalizeHost(request.headers.origin);
    const originOk = !originHost || originHost === proxyHost;
    authorized =
      originOk &&
      host === proxyHost &&
      getProxyAuth(app, request.headers.cookie, parsed.slug) !== null;
  } else {
    const token = getCookieValue(request.headers.cookie, SESSION_COOKIE);
    authorized = Boolean(token && getAuthByToken(app.db, token));
  }
  if (!authorized) {
    rejectUpgrade(socket, 401, 'Unauthorized');
    return;
  }

  let target: URL;
  try {
    target = new URL(service.targetUrl);
  } catch {
    rejectUpgrade(socket, 502, 'Bad Gateway');
    return;
  }

  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) {
      continue;
    }
    const lower = key.toLowerCase();
    if (lower === 'host' || lower === 'x-csrf-token' || lower === 'x-forwarded-for') {
      continue;
    }
    if (lower === 'cookie') {
      headers[key] = stripSessionCookie(String(value));
      continue;
    }
    if (lower === 'origin') {
      headers[key] = target.origin;
      continue;
    }
    if (lower === 'referer') {
      headers[key] = `${target.origin}/`;
      continue;
    }
    headers[key] = value;
  }
  headers.host = target.host;

  const transport = target.protocol === 'https:' ? https : http;
  const upstreamRequest = transport.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    method: 'GET',
    path: `${parsed.rest}${parsed.search}`,
    headers,
  });

  upstreamRequest.on('upgrade', (upstreamResponse, upstreamSocket, upstreamHead) => {
    trackSocket(socket, tunnels);
    trackSocket(upstreamSocket, tunnels);

    const lines = [`HTTP/1.1 ${upstreamResponse.statusCode ?? 101} ${upstreamResponse.statusMessage ?? ''}`];
    for (let index = 0; index < upstreamResponse.rawHeaders.length; index += 2) {
      lines.push(`${upstreamResponse.rawHeaders[index]}: ${upstreamResponse.rawHeaders[index + 1]}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);

    if (upstreamHead?.length) {
      socket.write(upstreamHead);
    }
    if (head.length) {
      upstreamSocket.write(head);
    }

    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);

    const destroyBoth = (): void => {
      upstreamSocket.destroy();
      socket.destroy();
    };
    upstreamSocket.on('error', destroyBoth);
    socket.on('error', destroyBoth);
    upstreamSocket.on('close', () => socket.destroy());
    socket.on('close', () => upstreamSocket.destroy());
  });

  upstreamRequest.on('response', (response) => {
    response.resume();
    rejectUpgrade(socket, response.statusCode ?? 502, 'Bad Gateway');
  });

  upstreamRequest.on('error', () => rejectUpgrade(socket, 502, 'Bad Gateway'));
  upstreamRequest.end();
}

async function handleProxyAuth(
  app: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const config = app.appConfig;
  const url = new URL(request.raw.url ?? '/', 'http://proxy.invalid');
  const next = url.searchParams.get('next') ?? '';
  const ticket = consumeProxyTicket(url.searchParams.get('ticket'));

  reply.header('cache-control', 'no-store');
  reply.header('x-content-type-options', 'nosniff');

  if (!ticket) {
    reply.code(401).send({ error: { code: 'INVALID_TICKET', message: 'Ticket is invalid or expired' } });
    return;
  }

  const expectedPrefix = `/proxy/${encodeURIComponent(ticket.slug)}/`;
  if (!next.startsWith(expectedPrefix) || next.startsWith('//')) {
    reply.code(400).send({ error: { code: 'BAD_NEXT', message: 'Invalid redirect target' } });
    return;
  }

  const auth = authFromSessionId(app, ticket.sessionId);
  if (!auth) {
    reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Session is not valid' } });
    return;
  }

  const token = issueProxySession(ticket.sessionId, ticket.slug, config.proxySessionTtlMs);
  reply.setCookie(proxyCookieName(ticket.slug), token, {
    path: `/proxy/${encodeURIComponent(ticket.slug)}/`,
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    maxAge: Math.floor(config.proxySessionTtlMs / 1000),
  });
  reply.redirect(next, 302);
}

export function registerProxy(app: FastifyInstance): void {
  const config = app.appConfig;
  const proxyHost = config.proxyHost ? normalizeHost(config.proxyHost) : null;

  // Issues a one-time ticket and redirects to the isolated proxy origin. Anchors can link
  // here directly; the proxy origin then exchanges the ticket for its own scoped cookie.
  app.get<{ Params: { slug: string } }>(
    '/api/proxy-open/:slug',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
      if (!request.auth) {
        throw new HttpError(401, 'UNAUTHENTICATED', 'Authentication required');
      }
      const { slug } = request.params;
      const service = getServiceBySlug(app.db, slug);
      if (!service || !service.enabled || !service.targetUrl) {
        throw new HttpError(404, 'NOT_FOUND', 'Proxied service not found');
      }

      const next = `/proxy/${encodeURIComponent(service.slug)}/`;
      reply.header('cache-control', 'no-store');

      if (!proxyHost) {
        // Local/dev fallback: path-based proxy on the dashboard origin.
        return reply.redirect(next, 302);
      }

      const ticket = createProxyTicket(request.auth.session.id, request.auth.user.id, service.slug);
      const base = `${config.proxyProtocol}://${config.proxyHost}`;
      const location = `${base}${PROXY_AUTH_PATH}?ticket=${encodeURIComponent(ticket)}&next=${encodeURIComponent(next)}`;
      return reply.redirect(location, 302);
    },
  );

  app.addHook('onRequest', async (request, reply) => {
    const path = (request.raw.url ?? '').split('?')[0] ?? '/';

    if (!proxyHost) {
      if (path.startsWith('/proxy/')) {
        await handleHttpProxy(app, request, reply);
      }
      return;
    }

    const host = normalizeHost(request.hostname);
    if (host !== proxyHost) {
      // Path-based proxy is disabled on the dashboard origin (authGuard already 404s it).
      return;
    }

    if (path === PROXY_AUTH_PATH) {
      // Handled by the explicit route below (onRequest hooks only run for matched routes).
      return;
    }
    if (!path.startsWith('/proxy/')) {
      // The proxy origin must never expose the dashboard API/SPA: only proxy traffic.
      reply.code(404).send({
        error: { code: 'NOT_FOUND', message: `Route ${request.method} ${path} not found` },
      });
      return;
    }
    const parsed = parseProxyPath(request.raw.url ?? '');
    if (!parsed) {
      reply.code(404).send({
        error: { code: 'NOT_FOUND', message: 'Invalid proxy path' },
      });
      return;
    }
    if (!getProxyAuth(app, request.raw.headers.cookie, parsed.slug)) {
      reply.code(401).send({
        error: { code: 'UNAUTHENTICATED', message: 'Proxy authentication required' },
      });
      return;
    }
    await handleHttpProxy(app, request, reply);
  });

  // Explicit route so onRequest hooks run for the ticket exchange on the proxy origin.
  app.route({
    method: 'GET',
    url: PROXY_AUTH_PATH,
    handler: async (request, reply) => {
      if (!proxyHost || normalizeHost(request.hostname) !== proxyHost) {
        return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      }
      await handleProxyAuth(app, request, reply);
    },
  });

  // Route exists so Fastify matches the path and runs onRequest before body parsing.
  app.route({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'],
    url: '/proxy/*',
    handler: async (_request, reply) => {
      return reply.code(500).send({
        error: { code: 'PROXY_NOT_HANDLED', message: 'Proxy request was not handled' },
      });
    },
  });

  const tunnels = new Set<Duplex>();

  const upgradeHandler = (request: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
    void handleUpgrade(app, request, socket, head, tunnels);
  };

  app.server.on('upgrade', upgradeHandler);
  app.addHook('onClose', async () => {
    app.server.off('upgrade', upgradeHandler);
    for (const socket of tunnels) {
      socket.destroy();
    }
    tunnels.clear();
  });
}
