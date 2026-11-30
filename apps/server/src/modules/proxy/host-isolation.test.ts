import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serviceInputSchema } from '@nd/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createService } from '../services/repository.js';
import { registerAdmin, type AdminSession } from '../../test-utils/auth.js';

const PROXY_HOST = 'proxy.example.test';

describe('proxy host isolation', () => {
  let app: FastifyInstance;
  let dir: string;
  let session: AdminSession;
  let upstream: Server;
  let origin: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nd-proxy-host-test-'));
    app = await buildApp({
      config: {
        databasePath: join(dir, 'test.db'),
        logLevel: 'silent',
        healthCheckEnabled: false,
        proxyHost: PROXY_HOST,
        proxyProtocol: 'http',
        cookieSecure: false,
      },
      logger: false,
    });
    session = await registerAdmin(app);

    upstream = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<html><body>upstream</body></html>');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address() as AddressInfo;
    origin = `http://127.0.0.1:${address.port}`;

    createService(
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
    app.server.closeAllConnections?.();
    await app.close();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  function ticketFrom(location: string): { ticket: string; next: string } {
    const url = new URL(location);
    return {
      ticket: url.searchParams.get('ticket') ?? '',
      next: url.searchParams.get('next') ?? '',
    };
  }

  it('disables the path-based proxy on the dashboard origin', async () => {
    const anonymous = await app.inject({ method: 'GET', url: '/proxy/upstream/' });
    expect(anonymous.statusCode).toBe(404);

    const authenticated = await app.inject({
      method: 'GET',
      url: '/proxy/upstream/',
      headers: { cookie: session.cookie },
    });
    expect(authenticated.statusCode).toBe(404);
  });

  it('exchanges a one-time ticket for a proxy-scoped session and proxies the request', async () => {
    const open = await app.inject({
      method: 'GET',
      url: '/api/proxy-open/upstream',
      headers: { cookie: session.cookie },
    });
    expect(open.statusCode).toBe(302);
    const location = String(open.headers.location);
    expect(location.startsWith(`http://${PROXY_HOST}/_proxy-auth?`)).toBe(true);
    const { ticket, next } = ticketFrom(location);
    expect(ticket).not.toBe('');
    expect(next).toBe('/proxy/upstream/');

    const exchange = await app.inject({
      method: 'GET',
      url: `/_proxy-auth?ticket=${encodeURIComponent(ticket)}&next=${encodeURIComponent(next)}`,
      headers: { host: PROXY_HOST },
    });
    expect(exchange.statusCode).toBe(302);
    expect(exchange.headers.location).toBe('/proxy/upstream/');
    const setCookie = String(exchange.headers['set-cookie']);
    expect(setCookie).toContain('nd_proxy_upstream=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Path=/proxy/upstream/');

    const proxyCookie = setCookie.split(';')[0] ?? '';

    const proxied = await app.inject({
      method: 'GET',
      url: '/proxy/upstream/',
      headers: { host: PROXY_HOST, cookie: proxyCookie },
    });
    expect(proxied.statusCode).toBe(200);
    expect(proxied.body).toContain('upstream');

    // Ticket is single-use.
    const replay = await app.inject({
      method: 'GET',
      url: `/_proxy-auth?ticket=${encodeURIComponent(ticket)}&next=${encodeURIComponent(next)}`,
      headers: { host: PROXY_HOST },
    });
    expect(replay.statusCode).toBe(401);
  });

  it('requires proxy auth on the proxy origin and never exposes the dashboard API there', async () => {
    const unauth = await app.inject({
      method: 'GET',
      url: '/proxy/upstream/',
      headers: { host: PROXY_HOST },
    });
    expect(unauth.statusCode).toBe(401);

    const api = await app.inject({
      method: 'GET',
      url: '/api/services',
      headers: { host: PROXY_HOST, cookie: session.cookie },
    });
    expect(api.statusCode).toBe(404);

    const dashboardApi = await app.inject({
      method: 'GET',
      url: '/api/services',
      headers: { cookie: session.cookie },
    });
    expect(dashboardApi.statusCode).toBe(200);
  });

  it('revokes the proxy session when the dashboard session ends', async () => {
    const open = await app.inject({
      method: 'GET',
      url: '/api/proxy-open/upstream',
      headers: { cookie: session.cookie },
    });
    const { ticket, next } = ticketFrom(String(open.headers.location));
    const exchange = await app.inject({
      method: 'GET',
      url: `/_proxy-auth?ticket=${encodeURIComponent(ticket)}&next=${encodeURIComponent(next)}`,
      headers: { host: PROXY_HOST },
    });
    const proxyCookie = String(exchange.headers['set-cookie']).split(';')[0] ?? '';

    const logout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: session.headers,
    });
    expect(logout.statusCode).toBe(204);

    const afterLogout = await app.inject({
      method: 'GET',
      url: '/proxy/upstream/',
      headers: { host: PROXY_HOST, cookie: proxyCookie },
    });
    expect(afterLogout.statusCode).toBe(401);
  });
});
