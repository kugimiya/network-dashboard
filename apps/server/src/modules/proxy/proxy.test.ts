import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serviceInputSchema, type ServiceDto } from '@nd/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createService } from '../services/repository.js';
import { registerAdmin, type AdminSession } from '../../test-utils/auth.js';

describe('reverse proxy', () => {
  let app: FastifyInstance;
  let dir: string;
  let session: AdminSession;
  let upstream: Server;
  let origin: string;
  let service: ServiceDto;
  let upstreamUpgrades: Duplex[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nd-proxy-test-'));
    app = await buildApp({
      config: {
        databasePath: join(dir, 'test.db'),
        logLevel: 'silent',
        healthCheckEnabled: false,
      },
      logger: false,
    });
    session = await registerAdmin(app);

    upstream = createServer((request, response) => {
      const url = request.url ?? '/';

      if (url === '/') {
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "default-src 'self'",
          'x-frame-options': 'SAMEORIGIN',
        });
        response.end(
          `<html><head><link rel="stylesheet" href="/style.css"></head><body>` +
            `<a href="/page?x=1">root</a>` +
            `<a href="${origin}/absolute">absolute</a>` +
            `<script src="/app.js"></script>` +
            `<img srcset="/img/a.png 1x, ${origin}/img/b.png 2x">` +
            `</body></html>`,
        );
        return;
      }

      if (url === '/style.css') {
        response.writeHead(200, { 'content-type': 'text/css' });
        response.end('body{background:url(/img/bg.png)}');
        return;
      }

      if (url === '/app.js') {
        response.writeHead(200, { 'content-type': 'application/javascript' });
        response.end('const u = "/api/data"; const parts = "/".split("/");');
        return;
      }

      if (url === '/api/data') {
        const body = JSON.stringify({ ok: true });
        response.writeHead(200, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        });
        response.end(body);
        return;
      }

      if (url === '/redirect') {
        response.writeHead(302, { location: '/after' });
        response.end();
        return;
      }

      if (url === '/set-cookie') {
        response.writeHead(200, {
          'content-type': 'text/plain',
          'set-cookie': [
            'sid=abc; Path=/; Domain=example.com; HttpOnly',
            'nested=1; Path=/nested',
          ],
        });
        response.end('ok');
        return;
      }

      if (url === '/echo' && request.method === 'POST') {
        let body = '';
        request.on('data', (chunk) => {
          body += chunk.toString();
        });
        request.on('end', () => {
          response.writeHead(200, {
            'content-type': request.headers['content-type'] ?? 'text/plain',
          });
          response.end(body);
        });
        return;
      }

      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not found');
    });

    upstreamUpgrades = [];
    upstream.on('upgrade', (_request, socket) => {
      upstreamUpgrades.push(socket);
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: test\r\n\r\n',
      );
      socket.write('hello-from-upstream');
    });

    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address() as AddressInfo;
    origin = `http://127.0.0.1:${address.port}`;

    service = createService(
      app.db,
      serviceInputSchema.parse({
        slug: 'upstream',
        name: 'Upstream',
        kind: 'command',
        workdir: process.cwd(),
        startCommand: 'sleep 30',
        targetUrl: origin,
      }),
    );
  });

  afterEach(async () => {
    for (const socket of upstreamUpgrades) {
      socket.destroy();
    }
    app.server.closeAllConnections?.();
    await app.close();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  async function proxy(
    url: string,
    options: { method?: string; payload?: unknown; cookie?: string | null } = {},
  ) {
    const headers: Record<string, string> = {};
    const cookie = options.cookie === undefined ? session.cookie : options.cookie;
    if (cookie) {
      headers.cookie = cookie;
    }

    return app.inject({
      method: (options.method as 'GET') ?? 'GET',
      url,
      headers,
      ...(options.payload === undefined ? {} : { payload: options.payload as object }),
    });
  }

  it('requires a session and rewrites HTML, stripping framing headers', async () => {
    const anonymous = await proxy('/proxy/upstream/', { cookie: null });
    expect(anonymous.statusCode).toBe(401);

    const response = await proxy('/proxy/upstream/');
    expect(response.statusCode).toBe(200);

    const body = response.body;
    expect(body).toContain('/proxy/upstream/style.css');
    expect(body).toContain('/proxy/upstream/page?x=1');
    expect(body).toContain('/proxy/upstream/absolute');
    expect(body).toContain('/proxy/upstream/app.js');
    expect(body).toContain('/proxy/upstream/img/a.png');
    expect(body).toContain('/proxy/upstream/img/b.png');
    expect(body).not.toContain(`${origin}/absolute`);

    expect(response.headers['content-security-policy']).toBeUndefined();
    expect(response.headers['x-frame-options']).toBeUndefined();
  });

  it('rewrites CSS and JavaScript paths without touching non-URL strings', async () => {
    const css = await proxy('/proxy/upstream/style.css');
    expect(css.body).toBe('body{background:url(/proxy/upstream/img/bg.png)}');

    const js = await proxy('/proxy/upstream/app.js');
    expect(js.body).toContain('"/proxy/upstream/api/data"');
    expect(js.body).toContain('"/".split("/")');
  });

  it('passes JSON through untouched with its content length', async () => {
    const response = await proxy('/proxy/upstream/api/data');
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/json');
    expect(response.body).toBe('{"ok":true}');
    expect(Number(response.headers['content-length'])).toBe(Buffer.byteLength('{"ok":true}'));
  });

  it('streams POST bodies to the upstream', async () => {
    const response = await proxy('/proxy/upstream/echo', {
      method: 'POST',
      payload: { hello: 'world' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('{"hello":"world"}');
  });

  it('rewrites redirects and Set-Cookie scoping', async () => {
    const redirect = await proxy('/proxy/upstream/redirect');
    expect(redirect.statusCode).toBe(302);
    expect(redirect.headers.location).toBe('/proxy/upstream/after');

    const cookies = await proxy('/proxy/upstream/set-cookie');
    const setCookie = cookies.headers['set-cookie'];
    const values = Array.isArray(setCookie) ? setCookie : [setCookie ?? ''];
    expect(values.join('\n')).not.toContain('Domain=');
    expect(values[0]).toContain('Path=/proxy/upstream/');
    expect(values[1]).toContain('Path=/proxy/upstream/nested');
  });

  it('redirects the bare prefix to a trailing slash', async () => {
    const response = await proxy('/proxy/upstream?x=1');
    expect(response.statusCode).toBe(308);
    expect(response.headers.location).toBe('/proxy/upstream/?x=1');
  });

  it('returns 404 for unknown or disabled services', async () => {
    const unknown = await proxy('/proxy/missing/');
    expect(unknown.statusCode).toBe(404);

    const disabled = createService(
      app.db,
      serviceInputSchema.parse({
        slug: 'disabled',
        name: 'Disabled',
        kind: 'command',
        workdir: process.cwd(),
        startCommand: 'sleep 30',
        targetUrl: origin,
        enabled: false,
      }),
    );
    expect(disabled.slug).toBe('disabled');

    const response = await proxy('/proxy/disabled/');
    expect(response.statusCode).toBe(404);
  });

  it('returns 502 when the upstream is unreachable', async () => {
    createService(
      app.db,
      serviceInputSchema.parse({
        slug: 'dead',
        name: 'Dead',
        kind: 'command',
        workdir: process.cwd(),
        startCommand: 'sleep 30',
        targetUrl: 'http://127.0.0.1:1/',
      }),
    );

    const response = await proxy('/proxy/dead/');
    expect(response.statusCode).toBe(502);
  });

  it('tunnels WebSocket upgrades and rejects unauthenticated ones', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address() as AddressInfo;

    const exchange = (cookie?: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = net.connect(address.port, '127.0.0.1');
        let data = '';
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error('WebSocket proxy timed out'));
        }, 3_000);

        socket.on('connect', () => {
          const headers = [
            'GET /proxy/upstream/socket HTTP/1.1',
            `Host: 127.0.0.1:${address.port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version: 13',
          ];
          if (cookie) {
            headers.push(`Cookie: ${cookie}`);
          }
          socket.write(`${headers.join('\r\n')}\r\n\r\n`);
        });

        socket.on('data', (chunk) => {
          data += chunk.toString();
          if (data.includes('hello-from-upstream') || data.startsWith('HTTP/1.1 401')) {
            clearTimeout(timer);
            socket.destroy();
            resolve(data);
          }
        });
        socket.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });

    const authenticated = await exchange(session.cookie);
    expect(authenticated).toContain('HTTP/1.1 101');
    expect(authenticated).toContain('hello-from-upstream');

    const unauthenticated = await exchange();
    expect(unauthenticated).toContain('401');
  });
});
