# network_dashboard — Architecture Proposal

A local-network service dashboard: registers services (plain command or docker-compose),
shows their live status, starts/stops them, and reverse-proxies their web UIs through the
dashboard so they are reachable from one place.

Stack: **TypeScript** everywhere. Backend **Node.js + Fastify**, frontend **React + Vite**,
storage **SQLite**.

---

## 1. High-level shape

```
                        ┌──────────────────────────────────────────────┐
  Browser (LAN)         │                apps/web (React)              │
  ────────────────►     │  Login · Dashboard · Service detail · Form   │
                        └───────────────┬──────────────────────────────┘
                                        │  /api/*   (JSON, cookie auth)
                                        │  /proxy/:slug/* (HTTP + WS)
                                        ▼
                        ┌──────────────────────────────────────────────┐
                        │                apps/server (Fastify)         │
                        │                                              │
                        │  auth ── services ── process ── health       │
                        │              │          │                    │
                        │              │          ├─ child_process    │
                        │              │          └─ docker compose   │
                        │              ▼                               │
                        │           SQLite (Drizzle)                   │
                        │                                              │
                        │  proxy ──► http(s)://<service target>        │
                        └──────────────────────────────────────────────┘
```

- **Single origin.** The server serves the built SPA and exposes `/api` and `/proxy` on one
  port, so session cookies apply to proxied apps too.
- **Proxy is core, not a plugin afterthought.** It gets its own module with header/cookie/body
  rewriting and WebSocket support.

---

## 2. Repository layout (pnpm workspaces)

```
network_dashboard/
├─ package.json                 # workspaces, root scripts (dev/build/test)
├─ pnpm-workspace.yaml
├─ apps/
│  ├─ server/
│  │  └─ src/
│  │     ├─ index.ts            # bootstrap: config, db, plugins, routes
│  │     ├─ config.ts           # env parsing (zod), paths, flags
│  │     ├─ db/
│  │     │  ├─ client.ts        # better-sqlite3 + Drizzle, WAL
│  │     │  ├─ schema.ts        # tables
│  │     │  └─ migrations/
│  │     ├─ modules/
│  │     │  ├─ auth/            # login/logout/me, session, password hashing
│  │     │  ├─ services/        # CRUD + repository
│  │     │  ├─ process/         # runtime registry, command & compose runners
│  │     │  ├─ health/          # periodic probes -> status events
│  │     │  ├─ proxy/           # HTTP/WS proxy, html/css/js rewriter
│  │     │  └─ events/          # SSE bus (status + logs)
│  │     ├─ plugins/            # auth guard, error handler, csrf, rate limit
│  │     └─ lib/                # ring buffer, exec helpers, logger
│  └─ web/
│     └─ src/
│        ├─ api/                # typed client + TanStack Query hooks
│        ├─ pages/              # Login, Dashboard, ServiceDetail, ServiceForm
│        ├─ components/         # StatusBadge, ServiceCard, LogView, Layout
│        └─ stores/             # auth/session context
└─ packages/
   └─ shared/
      └─ src/                  # zod schemas + inferred DTOs + enums
```

`packages/shared` is the contract: request/response schemas written once in Zod, validated on
the server and used as inferred types on the client (`z.infer`).

---

## 3. Data model (SQLite)

```ts
users        (id, username UNIQUE, password_hash, created_at)
sessions     (id, user_id → users, expires_at)           // or signed cookie, no table
services     (id, slug UNIQUE, name, description,
              kind: 'command' | 'docker_compose',
              workdir,
              start_command, stop_command,                // kind = command
              compose_file, compose_service,              // kind = docker_compose
              target_url,                                 // proxy upstream, e.g. http://192.168.1.10:3000
              healthcheck_intranet_url,                   // LAN probe (fallback: target_url)
              healthcheck_internet_url,                   // WAN probe
              healthcheck_interval_ms,
              enabled, created_at, updated_at)
service_runs (id, service_id → services, started_at, stopped_at,
              exit_code, status, pid)                     // history / last known state
audit_log    (id, user_id, service_id, action, created_at) // start/stop/edit/delete
```

- `better-sqlite3` + **Drizzle ORM** (sync, fast, typed; migrations via `drizzle-kit`).
- WAL mode, `foreign_keys=ON`.
- Live runtime state (PID, child handle, log buffer) is **in memory**, not in SQLite.
  `service_runs` records history so the UI can show "last exited 12:04 (code 0)".

---

## 4. Backend modules

### 4.1 Auth

- Single-admin (or multi-user) login with username + password.
- `argon2` password hashing; login rate-limited (`@fastify/rate-limit`).
- Session via signed, `HttpOnly`, `SameSite=Lax`, `Secure` (when TLS) cookie
  (`@fastify/session` or `@fastify/secure-session`).
- Global `onRequest` guard: everything under `/api` and `/proxy` requires a session except
  `GET /api/auth/setup-status`, `POST /api/auth/setup` (while empty), `POST /api/auth/login`
  and static assets.
- CSRF: double-submit token for mutating `/api` calls (SameSite=Lax is a second layer).
- First-run setup: the dashboard registers the super-admin in the UI; setup is public only
  while the `users` table is empty, so no credentials live in env or defaults.
- `GET /api/auth/me` drives the frontend route guard.

### 4.2 Service registry (CRUD)

Endpoints:

```
POST   /api/auth/setup | /login | /logout   GET /api/auth/me | /setup-status
GET    /api/services                    POST   /api/services
GET    /api/services/:id                PATCH  /api/services/:id
DELETE /api/services/:id
POST   /api/services/:id/start | /stop | /restart
GET    /api/services/:id/logs?limit=    (snapshot)
GET    /api/services/:id/docker-logs/stream  (SSE: 512-line init + 1s container-log polls)
GET    /api/events                      (SSE: status changes, log lines)
```

Validation rules per `kind` (Zod discriminated union in `shared`):

- `command`: `startCommand` required, `stopCommand` optional (else SIGTERM), `workdir` must
  exist.
- `docker_compose`: `composeFile` must exist, `composeService` optional (whole file if empty).
- `target_url` restricted to `http/https`; slug `[a-z0-9-]+`, unique.

### 4.3 Process manager

One `ServiceRuntime` per service in a `Map<serviceId, Runtime>`:

```ts
type Runtime = {
  status: 'stopped' | 'starting' | 'running' | 'stopping' | 'error';
  child?: ChildProcess;      // command kind
  pid?: number;
  startedAt?: Date;
  logs: RingBuffer<string>;  // ~500 lines
};
```

- **Command kind:** locally, `spawn(startCommand, { cwd: workdir, shell: true, detached: true })`
  so the whole process group can be signalled. Stop = optional `stopCommand`, then `SIGTERM`
  to `-pid`, `SIGKILL` after timeout. When the service has a machine, the same scripts run
  over SSH on that host (PowerShell `-EncodedCommand` on Windows) instead of on the dashboard.
  stdout/stderr piped into the ring buffer and SSE.
- **Compose kind:** `docker compose -f <composeFile> up -d` / `stop` / `restart` acts on the
  whole stack file (use `stop`, not `down`, to keep volumes/networks). When the stack has a
  machine, the same command is executed through `ssh` on that host; otherwise locally.
  Status always comes from `docker compose ps --format json` on the target host and is
  applied to all services sharing the stack.
- Concurrency guard: `starting`/`stopping` states reject duplicate actions.
- **Restart reconciliation:** on boot, mark all `command` runtimes `stopped` (we don't own old
  PIDs); for compose, query Docker and restore `running` state. Never kill PIDs we didn't spawn.
- Only admin-registered commands are executed — no arbitrary user input; still validate and
  document that this is a trusted-admin feature.
- **OS-aware remote commands:** Linux/macOS use POSIX quoting (`cd … && …`); Windows uses a
  UTF-16LE `powershell -EncodedCommand` script, so it works with cmd.exe or PowerShell as the
  SSH default shell. Metrics/restart select their tooling from `machines.os`.

### 4.4 Health monitor

- Per-service interval (default 15 s), limited concurrency, 3 s timeout.
- Probe both scopes: `healthcheck_intranet_url ?? target_url` and
  `healthcheck_internet_url`; treat 2xx/3xx as healthy. Aggregate is unhealthy if any
  checked probe fails.
- Process state + HTTP probe combine into UI status:
  `running` / `unhealthy` (process up, probe failing) / `stopped` / `error`.
- Emits change events to the SSE bus; no polling load on the frontend.

### 4.5 Container logs (service logs tab)

- Dedicated SSE endpoint `GET /api/services/:id/docker-logs/stream`, compose services only.
- On connect: `docker compose logs --no-color --timestamps --tail 512 [service]` on the
  stack's host (local or SSH), sent as an `init` event.
- Then a 1 s interval polls `docker compose logs --since <lastTimestamp>`, filters the
  inclusive cursor line, and sends only new lines (`append`). ANSI codes are stripped.
- Request close (tab switch / navigation) clears the interval; a 10 minute cap closes the
  stream so EventSource reconnects instead of polling forever.

---

## 5. Transparent proxy (the hard part)

### Chosen mode: path-based prefix `/proxy/:slug/*`

Zero DNS/TLS setup on the LAN, works with a single certificate for the dashboard. Trade-off:
apps that hardcode absolute paths need rewriting.

**Transport**

- HTTP with `undici` (or `node:http`) — full control over request/response.
- WebSocket: handle `upgrade` events and tunnel to `ws(s)://target` (some dashboards need it).
- Request: strip `/proxy/:slug`, keep query string; set `Host` to target host; forward cookies
  namespaced; `Accept-Encoding: identity` upstream to make body rewriting possible.
- Response header rewriting:
  - `Location` / `Content-Location` pointing at target origin → prefix them.
  - `Set-Cookie`: drop `Domain`, prefix `Path` with `/proxy/:slug`, optionally prefix cookie
    names to avoid collisions across services.
  - Strip or relax `Content-Security-Policy` / `X-Frame-Options` that would block embedding
    under the dashboard origin.
- Body rewriting (buffered with a size cap, e.g. 5 MB; stream-through above it):
  - `text/html`: rewrite root-relative URLs (`href="/x"`, `src="/x"`, `action="/x"`), absolute
    target-origin URLs, and inline `url(/x)`; inject `<base href="/proxy/:slug/">` as a hint.
  - `text/css`, `application/javascript` (source maps, fetch paths): regex rewrite of
    root-relative and target-origin strings.
  - Everything else: streamed untouched.
- Known limitations to document in the UI: service workers, apps with strict CSP/SRI, and apps
  that rely on being at `/` may still misbehave.

**Alternative mode (config flag): subdomain `http://<slug>.dash.local`**

No rewriting at all, but needs wildcard DNS + wildcard TLS. The proxy core is written
transport-agnostic, so this is a routing variant later. Start with path-based for zero setup.

**Security:** proxy routes require the dashboard session; upstreams are admin-configured
(no SSRF surface from arbitrary user input). Proxy runs on the same origin, so the session
cookie is never exposed to the target.

---

## 6. Frontend

- React 19 + Vite + TypeScript, React Router, **TanStack Query** (server state), small
  context for auth.
- Pages:
  - **Login** — form, error handling.
  - **Dashboard** — service cards: name, status dot, uptime, kind badge, buttons
    Start / Stop / Restart / Logs / **Open** (opens `/proxy/:slug/` in a new tab).
  - **Dashboard** (`/`) — dashboard-pinned services (status only) and machines with live
    metrics from a single SSH command (`/proc`, `free`, `df`, `top`, thermal zones).
  - **Services** (`/services`) — full grid with actions.
  - **Service detail** — status, last runs, live logs (SSE; plain `<pre>` first, xterm.js later).
  - **Service form** — kind switch shows command fields or compose fields; URL/health fields.
- Live updates: one `EventSource('/api/events')`, patched into the TanStack Query cache.
- Typed API client built from `packages/shared` schemas; all fetches `credentials: 'include'`.
- Dev: Vite proxies `/api` and `/proxy` to the Fastify dev server.

---

## 7. Config & deployment

Environment (`zod`-validated):

```
PORT=8080
DATABASE_PATH=./data/dashboard.db
SESSION_TTL_DAYS=7            # first-run super-admin is registered from the UI, not env
PROXY_MODE=path|subdomain
PUBLIC_BASE_URL=http://dash.local:8080
```

- Prod: `pnpm build` → Fastify serves `apps/web/dist` via `@fastify/static`; one process, one port.
- Run as a **dedicated system user** with access to Docker (`docker` group) and the compose
  project directories (or in a container with `/var/run/docker.sock` mounted — note this is
  root-equivalent, so keep the dashboard LAN-only and behind auth).
- Recommend HTTPS via mkcert/self-signed or a reverse proxy in front; set `Secure` cookies then.
- Logging: pino for server, ring buffer + SSE for per-service output.

---

## 8. Security checklist

- Argon2id passwords, login rate limit, session expiry + rotation on login.
- CSRF token for mutations; strict CORS (same origin only).
- All `/api` and `/proxy` behind auth; static assets only public.
- No shell interpolation of user input beyond admin-defined commands; commands stored in DB
  and shown in the UI for auditability.
- Audit log for start/stop/restart/edit/delete.
- Bind to LAN interface; document that dashboard access ≈ machine control.
- Never expose the dashboard to the public internet without TLS + strong password.

---

## 9. Implementation phases

1. **Scaffold:** pnpm workspaces, shared Zod schemas, Fastify bootstrap, Drizzle schema + migrations.
2. **Auth:** login/logout/me, session cookie, guard, CSRF, admin bootstrap.
3. **Registry + process manager:** CRUD, command runner, compose runner, logs ring buffer, SSE.
4. **Health monitor + reconciliation** on boot.
5. **Proxy:** HTTP forwarding, header/cookie rewriting, HTML/CSS/JS rewriting, WebSocket tunneling.
6. **Frontend:** login, dashboard, detail/logs, form, live events.
7. **Hardening + tests:** Vitest for API/rewriter/runners, Playwright smoke test, HTTPS docs.

---

## 10. Key decisions & rationale

| Decision | Choice | Why |
|---|---|---|
| Backend framework | Fastify | Fast, first-class TS, plugin model, native WS/SSE-friendly, less boilerplate than Nest for this size |
| ORM | Drizzle + better-sqlite3 | Typed, sync, zero runtime overhead, real SQL migrations |
| Sessions | Signed HttpOnly cookie | Works across `/proxy` on the same origin; no token plumbing for iframes/tabs |
| Realtime | SSE | Status/logs are one-directional; simpler than WS, auto-reconnect |
| Proxy mode | Path-based | No wildcard DNS/TLS required on a LAN; subdomain mode kept as a flag |
| Process control | Own child_process + Docker CLI | No daemon/agent needed; explicit stop semantics (`stop`, not `down`) |
| Shared contract | Zod in `packages/shared` | One source of truth for validation + client types |
