import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getAuthByToken, SESSION_COOKIE } from '../auth/service.js';
import { getServiceBySlug } from '../services/repository.js';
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

function buildRequestHeaders(
  incoming: http.IncomingHttpHeaders,
  target: URL,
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
    if (lower === 'cookie') {
      headers[key] = stripSessionCookie(String(value));
      continue;
    }
    headers[key] = value;
  }

  headers.host = target.host;
  headers['accept-encoding'] = 'identity';
  headers['x-forwarded-host'] = incoming.host ?? '';
  headers['x-forwarded-proto'] = incoming['x-forwarded-proto'] ?? 'http';
  if (incoming['x-forwarded-for']) {
    headers['x-forwarded-for'] = `${String(incoming['x-forwarded-for'])}, ${incoming.host ?? ''}`;
  }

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

  const outgoingHeaders = buildRequestHeaders(request.raw.headers, target);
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

  const token = getCookieValue(request.headers.cookie, SESSION_COOKIE);
  if (!token || !getAuthByToken(app.db, token)) {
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
    if (lower === 'host') {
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

export function registerProxy(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    if (!(request.raw.url ?? '').startsWith('/proxy/')) {
      return;
    }
    await handleHttpProxy(app, request, reply);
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
