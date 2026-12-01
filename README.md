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

> Internet-facing deployments must follow the mandatory
> [Deployment](#deployment-internet-facing--mandatory-steps) section: separate
> `dashboard.*` / `proxy.*` hostnames, TLS, encrypted secrets and a bootstrapped admin.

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
- Command services with a machine run their start and stop scripts on that host over SSH
  (PowerShell on Windows, the login shell on Linux/macOS). Unassigned commands still run on
  the dashboard host.

> The SSH password/private key and sudo password are stored in plaintext in SQLite (as
> requested). Protect the database file and prefer key auth; do not expose the dashboard to
> untrusted networks.

**Phase 3 — process manager + live status**

- In-memory runtime registry per service (`stopped | starting | running | stopping | error`)
- Local `command` services run in their own process group (`shell: true, detached: true`), so
  stop signals the whole tree (`SIGTERM`, then `SIGKILL` after a 5s grace period). An optional
  `stopCommand` runs first; otherwise the process group is signalled. Commands assigned to a
  machine run over SSH instead: a start script that exits 0 while a stop command is set stays
  `running` (the script launched the real process), and stop runs `stopCommand` on that host.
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

## Deployment (internet-facing) — mandatory steps

The app controls SSH, Docker and `sudo`, so treat it as a root-equivalent tool. Do not skip
any step below.

### 0. Prerequisites

- Node.js **22+**, `pnpm`, a TLS-terminating **nginx** on the host (with your existing
  certificates and optional auth), and
  two DNS names pointing at the same server:
  - `dashboard.example.com` — the UI + `/api`
  - `proxy.example.com` — proxied apps only
- Never expose port `8080` directly to the internet.

### 1. Build

```bash
pnpm install --frozen-lockfile
pnpm build
```

### 2. Create the production environment

```bash
cp .env.example apps/server/.env
```

Set at minimum:

```env
NODE_ENV=production
PORT=8080
HOST=127.0.0.1            # only reachable through the reverse proxy

DASHBOARD_HOST=dashboard.example.com
PROXY_HOST=proxy.example.com
PROXY_PROTOCOL=https

TRUST_PROXY=true          # only if the proxy is trusted and sets X-Forwarded-*
COOKIE_SECURE=true

DATABASE_PATH=./data/dashboard.db
SECRET_KEY_PATH=./data/secret.key
SSH_KNOWN_HOSTS_PATH=./data/known_hosts
SSH_HOST_KEY_POLICY=strict
SETUP_DISABLED=false      # flip to true after the admin account exists
```

The app refuses to start with `COOKIE_SECURE=false` in production, and warns if
`PROXY_HOST` is missing (which would disable origin isolation).

### 3. Prepare directories, secrets and permissions

```bash
mkdir -p apps/server/data
chmod 700 apps/server/data
# The app generates data/secret.key (0600) and data/known_hosts on first boot.
```

- Run the server as a **dedicated unprivileged user**.
- Note: membership in the `docker` group is root-equivalent. Prefer a hardened remote
  Docker endpoint instead of the host socket where possible.
- Back up `data/secret.key` **separately** from the database. Without it, stored SSH/sudo
  secrets cannot be decrypted.
- If using `SSH_HOST_KEY_POLICY=strict`, pre-populate `data/known_hosts` (JSON map of
  `host:port` → fingerprint, lowercase `sha256:` prefix):

  ```bash
  ssh-keyscan -p 22 192.168.1.10 2>/dev/null | ssh-keygen -lf - | awk '{print $2}'
  # SHA256:AbC...  ->  store as {"192.168.1.10:22":"sha256:AbC..."}
  ```

  For the first rollout you may temporarily use `SSH_HOST_KEY_POLICY=accept-new`: the key is
  pinned on first connection and later changes are rejected.

### 4. Bootstrap the admin before exposing the service

1. Start the server with `SETUP_DISABLED=false`, bound to `127.0.0.1` (or behind an
   IP allowlist at the proxy).
2. Open the dashboard and register the super-admin (password ≥ 12 chars).
3. Set `SETUP_DISABLED=true` and restart. Setup is then permanently closed.

Registration is also automatically closed as soon as any account exists.

### 5. Reverse proxy configuration

Both hostnames must proxy to `127.0.0.1:8080` while preserving the original `Host` header
and setting `X-Forwarded-Proto` / `X-Forwarded-For`. The app routes by hostname, so the
dashboard and proxy origins must not be mixed. A complete example is in
[`deploy/nginx.conf.example`](./deploy/nginx.conf.example); the essentials:

```nginx
proxy_pass http://127.0.0.1:8080;
proxy_http_version 1.1;
proxy_set_header Host $host;                    # mandatory
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
proxy_set_header Upgrade $http_upgrade;         # WebSocket tunnels
proxy_set_header Connection $connection_upgrade;
```

Additional requirements:

- **SSE** (`/api/events`, `/api/services/:id/docker-logs/stream`) must not be buffered or
  timed out: `proxy_buffering off; proxy_cache off; gzip off; proxy_read_timeout 1h;`
  (a dedicated `location` is included in the example).
- `proxy_http_version 1.1` is required for SSE and WebSocket.
- If nginx performs its own auth (`auth_basic`), keep it on the dashboard host. On the
  **proxy** host set `proxy_set_header Authorization "";` so your nginx credentials are not
  forwarded to third-party proxied apps.
- Do not cache API/proxy responses at the nginx layer.

### 6. Verify after deploy

```bash
curl -fsS https://dashboard.example.com/api/health
```

Then check in a browser / with curl:

- `https://dashboard.example.com/api/auth/setup-status` → `needsSetup:false`.
- Session cookie is `HttpOnly; Secure; SameSite=Lax`.
- `https://dashboard.example.com/proxy/<slug>/` → **404** (path-based proxy is disabled).
- `https://proxy.example.com/proxy/<slug>/` without a session → **401**.
- Opening a service in the UI works (one-time ticket → per-service proxy cookie).
- `https://proxy.example.com/api/services` → **404** (API is never exposed on the proxy host).
- Response headers include CSP, `nosniff`, COOP/CORP and HSTS over HTTPS.

### 7. Backups and updates

- Back up together but store separately: `dashboard.db` (+ `-wal`/`-shm`), `data/secret.key`,
  `data/known_hosts`. Lose the key → secrets are unrecoverable; leak the key together with
  the DB → full SSH compromise.
- On update: `pnpm install --frozen-lockfile && pnpm build && pnpm audit --prod`, then
  restart; migrations run automatically on boot.
- Rotate the super-admin password/credentials if the host or backups were ever exposed.

## Docker Compose deployment (recommended)

`docker-compose.yml` runs only the app; TLS and (optionally) extra auth are handled by the
existing **host nginx**. The image builds the server and frontend, installs the Docker CLI +
Compose plugin, and runs as the unprivileged `node` user with a read-only root filesystem.
The container publishes `127.0.0.1:${APP_PORT}` for nginx to proxy to.

### 1. Configure

```bash
cp deploy/compose.env.example .env
```

Edit `.env`:

- `DASHBOARD_DOMAIN`, `PROXY_DOMAIN` — DNS A/AAAA records pointing at this host; both are
  served by your existing nginx with TLS certificates.
- `APP_PORT` — loopback port the container publishes (default `8080`); nginx proxies to it.
- `DOCKER_GID` — host socket group: `stat -c '%g' /var/run/docker.sock` (Linux).
- `STACKS_ROOT` — host directory containing local compose stacks (mounted at `/srv`).
  Any `workdir`/`composeFile` stored for **local** stacks must be reachable inside the
  container at the same absolute path; add more bind mounts if they live elsewhere.
- `SSH_HOST_KEY_POLICY` — starts as `accept-new`; switch to `strict` once
  `known_hosts` is populated.

### 2. Build and start

```bash
docker compose build
docker compose up -d
docker compose logs -f app
```

The app listens on `127.0.0.1:${APP_PORT}` only. Install the nginx config from
[`deploy/nginx.conf.example`](./deploy/nginx.conf.example) (adjust domains/cert paths),
run `nginx -t && systemctl reload nginx`, and make sure **both** `dashboard.*` and `proxy.*`
proxy to that port with `Host` preserved. nginx remains responsible for TLS and any
`auth_basic` you already use.

### 3. Bootstrap the admin, then close setup

1. Open `https://$DASHBOARD_DOMAIN` and register the super-admin (password ≥ 12 chars).
2. Set `SETUP_DISABLED=true` in `.env`.
3. `docker compose up -d` (recreates the container with the new env).

### 4. Operate

- Data lives in the `network-dashboard_app-data` volume (`dashboard.db`, `secret.key`,
  `known_hosts`). Back it up together with the key, stored separately.
- `docker compose pull` / `docker compose build --pull` + `up -d` to update.
- Health: `docker compose ps` and `curl -fsS https://$DASHBOARD_DOMAIN/api/health`.

> **Security:** mounting `/var/run/docker.sock` is root-equivalent on the host. Remove
> that mount and the `group_add` entry if you only manage remote machines over SSH. Run the
> stack on a dedicated host, keep `.env` out of version control, and never publish the app
> port directly.

All planned phases are implemented. The API, proxy, and frontend ship from a single
Fastify process in production (`pnpm build && pnpm start`, or the Docker image above).
