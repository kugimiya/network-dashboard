# network_dashboard

Local-network service dashboard: register services, see their status, start/stop them and
open their web UIs through a built-in reverse proxy.

- **Backend:** Node.js 22 + TypeScript + Fastify (plain plugins, no framework)
- **Frontend:** React 19 + TypeScript + Vite (TanStack Query + React Router)
- **Storage:** SQLite (better-sqlite3 + Drizzle ORM)

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full design.

## Layout

```
apps/server        Fastify API, proxy, Drizzle schema + migrations
apps/web           React dashboard (Vite dev server proxies /api and /proxy)
packages/shared    Zod schemas and DTOs shared by server and web
```

## Quick start

```bash
pnpm install
cp .env.example apps/server/.env   # optional; defaults are fine for local dev
pnpm dev                   # API :8080 + Vite :5173
```

Open <http://localhost:5173>. The SQLite file defaults to
`apps/server/data/dashboard.db`; migrations are applied on boot.

For a production-style run, build both apps and start the server; it serves the built
frontend and the API from one origin:

```bash
pnpm build
NODE_ENV=production pnpm start   # http://localhost:8080
```

```bash
curl localhost:8080/api/health
```

## Scripts (root)

| Command            | What it does                                  |
| ------------------ | --------------------------------------------- |
| `pnpm dev`         | Run API + Vite dev server in parallel         |
| `pnpm dev:server`  | Run only the API with `tsx watch`             |
| `pnpm dev:web`     | Run only the Vite dev server                  |
| `pnpm build`       | Bundle the server (`tsup`) + frontend (`vite`)|
| `pnpm start`       | Run the built server (serves `apps/web/dist`) |
| `pnpm test`        | Vitest                                        |
| `pnpm typecheck`   | TypeScript, all packages                      |
| `pnpm db:generate` | Generate a Drizzle migration after schema edits |

## Implemented so far

**Phase 1 — foundation**

- Monorepo + shared Zod contract (`packages/shared`)
- Fastify app factory with zod error handling, logs, graceful shutdown
- SQLite schema + generated migrations, applied at startup
- Services CRUD with per-kind validation and slug uniqueness

**Phase 2 — auth**

- First-run registration UI for the super-admin (no credentials baked into config or env)
- Argon2id password hashing; setup is public only while the `users` table is empty and
  returns `409 SETUP_COMPLETE` afterwards
- Opaque session tokens (only their SHA-256 is stored in SQLite), `HttpOnly` /
  `SameSite=Lax` cookie, expiry + cleanup
- CSRF double-submit token required in `x-csrf-token` on mutating requests
- Login + setup rate limiting (5 attempts / minute / IP)
- Every `/api` route is guarded except setup status/setup, login, and `GET /api/health`

```http
GET    /api/health              # public
GET    /api/auth/setup-status   # public, { needsSetup }
POST   /api/auth/setup          # public while empty, creates the super-admin + session
POST   /api/auth/login          # public, sets session cookie
GET    /api/auth/me             # session
POST   /api/auth/logout         # session + CSRF
GET    /api/services            # session
GET    /api/services/:id        # session
POST   /api/services            # session + CSRF
PATCH  /api/services/:id        # session + CSRF
DELETE /api/services/:id        # session + CSRF
```

Service kinds: `command` (`startCommand`, optional `stopCommand`, optional `machineId`) and
`docker_compose` (a `composeStackId`, which supplies the compose file/workdir/machine, plus
optional `composeService`). `targetUrl` is the upstream used by the proxy.

**Compose stacks**

- A `compose_stack` owns one `composeFile`, `workdir`, optional Docker `projectName` and
  optional `machineId`. Services created from it only store `composeStackId` +
  `composeService`, so a compose file with several web containers is declared once.
- `GET/POST /api/stacks`, `GET/PATCH/DELETE /api/stacks/:id`; a stack in use cannot be
  deleted (`409 STACK_IN_USE`). Service responses resolve `composeFile` / `composeProjectName`
  from the stack for the runner and UI.

**Machines**

- A `machine` is a host inventory record: name, description, `localIp`, SSH `username` +
  `sshPort`, **OS** (`linux`, `macos`, `windows`), auth type (`password` or `key`), the
  password/private key, an optional **sudo password**, labels, a `showOnDashboard` flag and
  the list of `metrics` shown there (`cpu`, `memory`, `load`, `storage`, `temperature`,
  `uptime`).
- OS-aware execution: POSIX hosts run `cd … && docker …`; Windows hosts get a PowerShell
  script through `powershell -EncodedCommand` (works with either cmd.exe or PowerShell as the
  SSH default shell). Metrics use `/proc`+`free`+`top` on Linux, `sysctl`+`vm_stat`+`top` on
  macOS, and CIM/PowerShell queries on Windows (load average is null on Windows).
- Usernames with non-ASCII characters (e.g. Cyrillic) are rejected by the OpenSSH CLI, so
  those machines are connected through the `ssh2` library client instead (UTF-8 username,
  same key/password credentials).
- Stacks point at a machine; command services can too. Compose services inherit their
  stack's machine (`machineId` is resolved in the service DTO).
- `GET/POST /api/machines`, `GET/PATCH/DELETE /api/machines/:id`, and
  `POST /api/machines/:id/restart`. Passwords, keys and the sudo password are stored in
  SQLite and **never returned** by the API (only `hasPassword` / `hasPrivateKey` /
  `hasSudoPassword`); a machine in use cannot be deleted (`409 MACHINE_IN_USE`).
- Restart runs `sudo -n shutdown -r now` (Linux/macOS) or `shutdown /r /t 0 /f` (Windows).
  If a sudo password is stored, it is fed to `sudo -S` (falling back to the SSH password for
  password-auth machines); otherwise key-auth hosts need passwordless sudo for `shutdown`.
- Compose lifecycle commands run on the stack's machine over SSH using the stored
  credentials (system `ssh` client; key or password via `SSH_ASKPASS`). The dashboard host
  needs OpenSSH but not Docker when stacks are assigned to a machine.
- Command services are still executed on the dashboard host (their `machineId` is metadata
  for now).

> The SSH password/private key and sudo password are stored in plaintext in SQLite (as
> requested). Protect the database file and prefer key auth; do not expose the dashboard to
> untrusted networks.

**Phase 3 — process manager + live status**

- In-memory runtime registry per service (`stopped | starting | running | stopping | error`)
- `command` services run in their own process group (`shell: true, detached: true`), so stop
  signals the whole tree (`SIGTERM`, then `SIGKILL` after a 5s grace period). An optional
  `stopCommand` runs first; otherwise the process group is signalled.
- Compose actions operate on the **whole stack file** (all services in that compose file):
  `up -d`, `stop` (not `down` — volumes/networks are kept) and `restart`. Commands run
  locally or over SSH when the stack belongs to a machine.
- After start/stop/restart and on boot, the real state is read from
  `docker compose -f <file> ps --format json` (local or SSH) and applied to every dashboard
  service created from that stack, so a stack with several web services stays in sync.
- Per-service ring buffer of the last `LOG_BUFFER_LINES` lines (stdout/stderr/system)
- SSE stream at `GET /api/events`: `snapshot`, `status`, and `log` events + heartbeat
- Deleting a service terminates any command process it started
- On dashboard shutdown, command processes are signalled; compose containers keep running

```http
GET  /api/dashboard                 # dashboard-pinned machines + live SSH metrics
POST /api/machines/:id/restart      # session + CSRF, reboot the host
GET  /api/runtimes                  # runtime of every service
GET  /api/services/:id/runtime      # one runtime
GET  /api/services/:id/logs?limit=  # buffered log lines (default 200, max 2000)
GET  /api/services/:id/docker-logs/stream # SSE: last 512 container lines, then 1s polls
POST /api/services/:id/start        # 202, session + CSRF
POST /api/services/:id/stop         # 202, session + CSRF
POST /api/services/:id/restart      # 202, session + CSRF
POST /api/services/:id/check-health # session + CSRF, immediate probe
GET  /api/events                    # SSE, session
```

Actions return `202` immediately; the outcome arrives over SSE. Starting an already-running,
disabled, or transitional service returns `409` (`INVALID_STATE` / `SERVICE_DISABLED`).

**Phase 4 — health checks + boot reconciliation**

- Each service has two probe URLs: `healthcheckIntranetUrl` (LAN; falls back to
  `targetUrl`) and `healthcheckInternetUrl` (WAN). Both are optional and probed
  independently on the service's `healthcheckIntervalMs` (one scheduler, bounded
  concurrency, 3s timeout by default). `2xx`/`3xx` = `healthy`, `4xx`/`5xx`/network
  error/timeout = `unhealthy`.
- Runtime exposes the aggregate `health`, `healthCheckedAt`, `healthLatencyMs`,
  `healthMessage` plus per-scope `intranet` / `internet` probe objects
  (`url`, `health`, `checkedAt`, `latencyMs`, `message`). The aggregate is `unhealthy` if
  either checked probe failed and `healthy` only when all checked probes pass.
  Health is probed regardless of process state, so externally started services are visible.
- `POST /api/services/:id/check-health` triggers an immediate probe and returns the runtime.
- Boot reconciliation: `docker_compose` services are queried with
  `docker compose ps --format json`; running containers are restored as `running`
  (`pid: null`, `startedAt: null`, `message: "Reconciled from Docker on boot"`).
  `command` services are marked `stopped` because their PIDs are not owned after a restart.
- Config: `HEALTH_CHECK_ENABLED`, `HEALTH_CHECK_TIMEOUT_MS`, `HEALTH_CHECK_CONCURRENCY`
  (monitoring is disabled automatically when `NODE_ENV=test`).

### First login

There are no default credentials. On a fresh database the dashboard opens the
**Create super-admin** screen; that account is written to SQLite and signs in
automatically. Setup is public only while the `users` table is empty, then returns
`409 SETUP_COMPLETE`. Username: 1–64 chars. Password: min. 8 chars.

```bash
curl localhost:8080/api/auth/setup-status            # {"needsSetup":true}
curl -c cookies.txt -X POST localhost:8080/api/auth/setup \
  -H 'content-type: application/json' \
  -d '{"username":"owner","password":"change-me-please"}'

# the response contains csrfToken; send it on mutations
curl -b cookies.txt -X POST localhost:8080/api/services \
  -H 'content-type: application/json' -H 'x-csrf-token: <token>' -d '{...}'
```

Afterwards use the normal login screen (`POST /api/auth/login`). Delete
`apps/server/data/dashboard.db` if you need to run first-time setup again.

**Phase 5 — reverse proxy**

- Path-based proxy at `/proxy/<slug>/*`, so every service shares the dashboard origin
  (no wildcard DNS/TLS on the LAN).
- HTTP forwarding with hop-by-hop header stripping, streaming request bodies, and
  `x-forwarded-*` propagation. `GET /proxy/<slug>` redirects to the trailing-slash form.
- Response rewriting (size-capped, streamed past 5 MiB):
  HTML attributes, `srcset`, inline styles, CSS `url()`/`@import`, common JS path strings,
  absolute URLs pointing at the target origin.
- `Location` redirects are mapped back under `/proxy/<slug>/`; `Set-Cookie` loses `Domain`
  and gets its `Path` scoped to the proxy prefix so upstream cookies stay isolated.
- The dashboard's session cookie is stripped before forwarding; framing headers
  (`X-Frame-Options`, CSP) from the upstream are removed so the UI can be embedded/opened.
- WebSocket upgrades are tunnelled and require a valid dashboard session (401 otherwise).

**Phase 6 — React frontend**

- Login screen; session bootstrap from `/api/auth/me`, CSRF token kept in memory.
- **Dashboard** (`/`) overview: dashboard-pinned services with live status/health (no action
  buttons) and dashboard-pinned machines with ONLINE/OFFLINE status plus the enabled live
  metrics — CPU and RAM/disk meters, load average, temperature and uptime. Machine metrics are
  collected over SSH and refreshed every 10 s.
- **Services** (`/services`) grid with live status/health badges, start/stop/restart, and
  "Open UI". Services opt into the overview with `showOnDashboard`.
- Service detail: runtime + health, configuration, immediate health check, edit and delete.
  The logs pane has **System logs** (dashboard ring buffer via `/api/events`) and
  **Service logs** (Docker container output, compose services only). Opening Service logs
  streams the last 512 lines, then polls the host (local or SSH) once per second over SSE;
  closing the tab/leaving the page stops the server-side polling. An **Auto-scroll**
  checkbox keeps the active pane pinned to the newest line.
- Create/edit form with per-kind fields (`command` vs `docker_compose`) and validation.
- Live updates from `GET /api/events` patched straight into the TanStack Query caches.
- In production the server serves `apps/web/dist` with SPA fallback; Vite proxies `/api`
  and `/proxy` (including WS) during development.

**Phase 7 — hardening + tests**

- Security headers on every dashboard response: strict CSP, `nosniff`, `SAMEORIGIN`,
  `no-referrer`, Permissions-Policy, COOP/CORP; HSTS only over HTTPS.
  Proxied apps are exempt so their own headers/policies keep working.
- Proxy cookie isolation, session stripping and CSRF scoping (proxied apps keep their own
  CSRF; `SameSite=Lax` still protects the dashboard session).
- Test suite (Vitest): auth/CSRF/rate limiting, services CRUD, compose stacks, machines +
  credential masking, process lifecycle + SSE logs, health monitor, boot reconciliation,
  proxy HTTP/rewrite/WebSocket, rewriter units, security headers.

### Data model additions

- `compose_stacks` normalizes compose files for multi-service files; settings that used to be
  duplicated per service (file, workdir, project, machine) live here.
- `machines` stores host connection details and labels. Migration `0003` adds both relations
  and is backward-compatible; existing services/stacks remain unassigned.

### HTTPS / LAN deployment

The server speaks plain HTTP. Terminate TLS in front of it (Caddy, nginx, Traefik) and
forward to `127.0.0.1:8080`, keeping the `Host` header and setting `X-Forwarded-Proto`.

- Run with `NODE_ENV=production` so the session cookie gets the `Secure` flag.
- Only `/api/health` and `POST /api/auth/login` are public; everything else requires a session.
- Bind to the LAN only if you intend it: `HOST=0.0.0.0` exposes machine control, so use a
  strong super-admin password and never expose the dashboard directly to the internet.
- `WEB_DIST_PATH` points at the built frontend (`../web/dist` relative to `apps/server`).

All planned phases are implemented. The API, proxy, and frontend ship from a single
Fastify process in production (`pnpm build && pnpm start`).
