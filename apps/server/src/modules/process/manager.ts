import { spawn, type ChildProcess } from 'node:child_process';
import type {
  HealthProbe,
  HealthStatus,
  LogLine,
  LogStream,
  ProcessEvent,
  ServiceDto,
  ServiceRuntimeDto,
  ServiceStatus,
} from '@nd/shared';
import type { MachineRow } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import {
  openRemoteScript,
  runRemote,
  runRemoteScript,
  type RemoteIoOptions,
  type RemoteResult,
  type RemoteRunOptions,
  type RemoteSession,
} from '../../lib/ssh.js';
import type { ProcessEvents } from './events.js';
import { RingBuffer } from './ring-buffer.js';

const STOP_GRACE_MS = 5_000;
const SHELL_TIMEOUT_MS = 15_000;
const REMOTE_SHELL_TIMEOUT_MS = 60_000;
const DOCKER_TIMEOUT_MS = 120_000;

export type HealthScope = 'intranet' | 'internet';

interface ProbeState {
  url: string | null;
  health: HealthStatus;
  checkedAt: Date | null;
  latencyMs: number | null;
  message: string | null;
}

interface RuntimeState {
  serviceId: string;
  status: ServiceStatus;
  pid: number | null;
  child: ChildProcess | null;
  /** SSH session for a command service running on a machine. */
  remote: RemoteSession | null;
  startedAt: Date | null;
  stoppedAt: Date | null;
  lastExitCode: number | null;
  message: string | null;
  intranet: ProbeState;
  internet: ProbeState;
  updatedAt: Date;
  logs: RingBuffer<LogLine>;
  nextSeq: number;
  stopRequested: boolean;
  operation: Promise<void> | null;
}

type RuntimePatch = Partial<{
  status: ServiceStatus;
  pid: number | null;
  startedAt: Date | null;
  stoppedAt: Date | null;
  lastExitCode: number | null;
  message: string | null;
}>;

export interface HealthResult {
  url: string;
  health: HealthStatus;
  latencyMs: number | null;
  message: string | null;
  checkedAt: Date;
}

function emptyProbe(): ProbeState {
  return { url: null, health: 'unknown', checkedAt: null, latencyMs: null, message: null };
}

function probeDto(probe: ProbeState): HealthProbe {
  return {
    url: probe.url,
    health: probe.health,
    checkedAt: probe.checkedAt?.toISOString() ?? null,
    latencyMs: probe.latencyMs,
    message: probe.message,
  };
}

/** Combines both probes: unknown until one is checked, unhealthy if any checked probe failed. */
function aggregateHealth(intranet: ProbeState, internet: ProbeState) {
  const probes: Array<[HealthScope, ProbeState]> = [
    ['intranet', intranet],
    ['internet', internet],
  ];
  const checked = probes.filter(([, probe]) => probe.checkedAt !== null);
  if (checked.length === 0) {
    return {
      health: 'unknown' as HealthStatus,
      healthCheckedAt: null,
      healthLatencyMs: null,
      healthMessage: null,
    };
  }

  const anyUnhealthy = checked.some(([, probe]) => probe.health === 'unhealthy');
  const latest = checked.reduce((prev, next) =>
    (prev[1].checkedAt as Date).getTime() >= (next[1].checkedAt as Date).getTime() ? prev : next,
  );
  const latencies = checked
    .map(([, probe]) => probe.latencyMs)
    .filter((value): value is number => value !== null);

  return {
    health: anyUnhealthy ? ('unhealthy' as HealthStatus) : ('healthy' as HealthStatus),
    healthCheckedAt: (latest[1].checkedAt as Date).toISOString(),
    healthLatencyMs: latencies.length > 0 ? Math.max(...latencies) : null,
    healthMessage:
      checked.length === 1
        ? checked[0]![1].message
        : checked.map(([scope, probe]) => `${scope}: ${probe.message ?? probe.health}`).join(' · '),
  };
}

function toDto(runtime: RuntimeState): ServiceRuntimeDto {
  return {
    serviceId: runtime.serviceId,
    status: runtime.status,
    pid: runtime.pid,
    startedAt: runtime.startedAt?.toISOString() ?? null,
    stoppedAt: runtime.stoppedAt?.toISOString() ?? null,
    lastExitCode: runtime.lastExitCode,
    message: runtime.message,
    ...aggregateHealth(runtime.intranet, runtime.internet),
    intranet: probeDto(runtime.intranet),
    internet: probeDto(runtime.internet),
    updatedAt: runtime.updatedAt.toISOString(),
  };
}

function idleRuntime(serviceId: string): ServiceRuntimeDto {
  const now = new Date().toISOString();
  return {
    serviceId,
    status: 'stopped',
    pid: null,
    startedAt: null,
    stoppedAt: null,
    lastExitCode: null,
    message: null,
    health: 'unknown',
    healthCheckedAt: null,
    healthLatencyMs: null,
    healthMessage: null,
    intranet: probeDto(emptyProbe()),
    internet: probeDto(emptyProbe()),
    updatedAt: now,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    child.once('exit', () => resolve());
  });
}

function isRunningEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') {
    return false;
  }
  const record = entry as Record<string, unknown>;
  const state = String(record.State ?? record.state ?? '').toLowerCase();
  const status = String(record.Status ?? record.status ?? '').toLowerCase();
  return state === 'running' || state === 'up' || status.startsWith('up');
}

/**
 * Parses `docker compose ps --format json`, which is a JSON array in newer Compose
 * versions and newline-delimited JSON in older ones.
 */
function parseComposeEntries(output: string): unknown[] {
  const trimmed = output.trim();
  if (!trimmed) {
    return [];
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return trimmed
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        try {
          return JSON.parse(line) as unknown;
        } catch {
          return null;
        }
      })
      .filter((entry) => entry !== null);
  }
}

export function isComposeRunning(output: string): boolean {
  return parseComposeEntries(output).some(isRunningEntry);
}

/** Maps compose service name → running state from `docker compose ps --format json`. */
export function composeServiceStates(output: string): Map<string, boolean> {
  const states = new Map<string, boolean>();
  for (const entry of parseComposeEntries(output)) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const name = String(record.Service ?? record.service ?? '');
    if (name) {
      states.set(name, isRunningEntry(entry));
    }
  }
  return states;
}

/**
 * Owns service lifecycles in memory. Local commands are spawned in their own process group so
 * the whole tree can be signalled; commands assigned to a machine run over SSH. Compose actions
 * shell out to the Docker CLI.
 */
export interface ProcessManagerDeps {
  /** Resolves the machine (with SSH secrets) that a service or compose stack lives on. */
  getMachine?: (id: string) => MachineRow | undefined;
  /** Used to refresh sibling services that share a compose stack. */
  listServices?: () => ServiceDto[];
  openRemoteScript?: (
    machine: MachineRow,
    workdir: string,
    script: string,
    options?: RemoteIoOptions,
  ) => RemoteSession;
  runRemoteScript?: (
    machine: MachineRow,
    workdir: string,
    script: string,
    options: RemoteRunOptions,
  ) => Promise<RemoteResult>;
}

export class ProcessManager {
  private readonly runtimes = new Map<string, RuntimeState>();
  private readonly openRemoteScript: NonNullable<ProcessManagerDeps['openRemoteScript']>;
  private readonly runRemoteScript: NonNullable<ProcessManagerDeps['runRemoteScript']>;

  constructor(
    private readonly events: ProcessEvents,
    private readonly logBufferLines: number,
    private readonly deps: ProcessManagerDeps = {},
  ) {
    this.openRemoteScript = deps.openRemoteScript ?? openRemoteScript;
    this.runRemoteScript = deps.runRemoteScript ?? runRemoteScript;
  }

  subscribe(listener: (event: ProcessEvent) => void): () => void {
    return this.events.subscribe(listener);
  }

  list(): ServiceRuntimeDto[] {
    return [...this.runtimes.values()].map(toDto);
  }

  getRuntime(serviceId: string): ServiceRuntimeDto {
    const runtime = this.runtimes.get(serviceId);
    return runtime ? toDto(runtime) : idleRuntime(serviceId);
  }

  getLogs(serviceId: string, limit = 200): LogLine[] {
    const runtime = this.runtimes.get(serviceId);
    if (!runtime) {
      return [];
    }
    const all = runtime.logs.toArray();
    return limit >= all.length ? all : all.slice(-limit);
  }

  /**
   * Starts a service. State validation happens synchronously so routes can return 409;
   * the returned promise resolves when the runner finishes (it never rejects).
   */
  start(service: ServiceDto): Promise<void> {
    const runtime = this.ensureRuntime(service.id);

    if (runtime.status === 'starting' || runtime.status === 'running' || runtime.status === 'stopping') {
      throw new HttpError(409, 'INVALID_STATE', `Service is already ${runtime.status}`);
    }
    if (!service.enabled) {
      throw new HttpError(409, 'SERVICE_DISABLED', 'Service is disabled');
    }

    runtime.stopRequested = false;
    runtime.lastExitCode = null;
    runtime.message = null;
    this.setState(runtime, { status: 'starting' });

    return this.track(runtime, async () => {
      try {
        if (service.kind === 'command') {
          await this.startCommand(service, runtime);
        } else {
          await this.startCompose(service, runtime);
        }
      } catch (error) {
        this.fail(runtime, error);
      }
    });
  }

  stop(service: ServiceDto): Promise<void> {
    const runtime = this.ensureRuntime(service.id);

    if (runtime.status === 'stopped') {
      throw new HttpError(409, 'INVALID_STATE', 'Service is already stopped');
    }
    if (runtime.status === 'stopping') {
      throw new HttpError(409, 'INVALID_STATE', 'Service is already stopping');
    }

    runtime.stopRequested = true;
    this.setState(runtime, { status: 'stopping', message: null });

    return this.track(runtime, async () => {
      try {
        await this.stopInternal(service, runtime);
        runtime.child = null;
        runtime.pid = null;
        this.setState(runtime, {
          status: 'stopped',
          startedAt: null,
          stoppedAt: new Date(),
          lastExitCode: null,
          message: null,
        });
      } catch (error) {
        this.fail(runtime, error);
      } finally {
        runtime.stopRequested = false;
      }
    });
  }

  restart(service: ServiceDto): Promise<void> {
    const runtime = this.ensureRuntime(service.id);

    if (runtime.status === 'starting' || runtime.status === 'stopping') {
      throw new HttpError(409, 'INVALID_STATE', `Service is currently ${runtime.status}`);
    }
    if (!service.enabled) {
      throw new HttpError(409, 'SERVICE_DISABLED', 'Service is disabled');
    }

    return this.track(runtime, async () => {
      try {
        // Compose "restart" restarts the whole stack file, not a single container.
        if (service.kind === 'docker_compose') {
          runtime.lastExitCode = null;
          this.setState(runtime, { status: 'starting', message: null });
          await this.restartCompose(service, runtime);
          return;
        }

        if (runtime.status !== 'stopped') {
          runtime.stopRequested = true;
          this.setState(runtime, { status: 'stopping', message: null });
          try {
            await this.stopInternal(service, runtime);
          } finally {
            runtime.stopRequested = false;
          }
        }

        runtime.lastExitCode = null;
        this.setState(runtime, { status: 'starting', message: null });
        await this.startCommand(service, runtime);
      } catch (error) {
        runtime.stopRequested = false;
        this.fail(runtime, error);
      }
    });
  }

  /** Stores the latest probe result for one scope (intranet/internet) and notifies subscribers. */
  recordHealth(serviceId: string, scope: HealthScope, result: HealthResult): void {
    const runtime = this.ensureRuntime(serviceId);
    runtime[scope] = {
      url: result.url,
      health: result.health,
      checkedAt: result.checkedAt,
      latencyMs: result.latencyMs,
      message: result.message,
    };
    this.setState(runtime, {});
  }

  /**
   * Boot reconciliation: command services are treated as stopped (we do not own their PIDs
   * after a restart), while compose services are queried through the Docker CLI.
   */
  async reconcile(services: ServiceDto[]): Promise<void> {
    // One probe per compose stack (a file can back several dashboard services).
    const byStack = new Map<string, ServiceDto>();
    for (const service of services) {
      if (service.kind !== 'docker_compose' || !service.composeFile) {
        continue;
      }
      const key = service.composeStackId ?? service.id;
      if (!byStack.has(key)) {
        byStack.set(key, service);
      }
    }

    await Promise.all(
      [...byStack.values()].map(async (service) => {
        const runtime = this.ensureRuntime(service.id);
        await this.refreshComposeStack(service, runtime, {
          message: 'Reconciled from Docker on boot',
        });
      }),
    );
  }

  /** Drops a runtime when its service is deleted, terminating any command it started. */
  forget(serviceId: string): void {
    const runtime = this.runtimes.get(serviceId);
    if (!runtime) {
      return;
    }
    this.discardRemote(runtime);
    this.killGroup(runtime, 'SIGTERM');
    this.detachStreams(runtime);
    runtime.child = null;
    runtime.pid = null;
    this.runtimes.delete(serviceId);
  }

  /**
   * Detaches from running processes on shutdown. Command processes are signalled (they belong
   * to the dashboard); compose containers are left running on purpose.
   */
  shutdown(): void {
    for (const runtime of this.runtimes.values()) {
      this.discardRemote(runtime);
      this.killGroup(runtime, 'SIGTERM');
      this.detachStreams(runtime);
      runtime.child = null;
      runtime.pid = null;
    }
    this.runtimes.clear();
  }

  private ensureRuntime(serviceId: string): RuntimeState {
    let runtime = this.runtimes.get(serviceId);
    if (!runtime) {
      runtime = {
        serviceId,
        status: 'stopped',
        pid: null,
        child: null,
        remote: null,
        startedAt: null,
        stoppedAt: null,
        lastExitCode: null,
        message: null,
        intranet: emptyProbe(),
        internet: emptyProbe(),
        updatedAt: new Date(),
        logs: new RingBuffer<LogLine>(this.logBufferLines),
        nextSeq: 1,
        stopRequested: false,
        operation: null,
      };
      this.runtimes.set(serviceId, runtime);
    }
    return runtime;
  }

  private track(runtime: RuntimeState, operation: () => Promise<void>): Promise<void> {
    const promise = operation();
    runtime.operation = promise;
    void promise.finally(() => {
      if (runtime.operation === promise) {
        runtime.operation = null;
      }
    });
    return promise;
  }

  private setState(runtime: RuntimeState, patch: RuntimePatch): void {
    Object.assign(runtime, patch, { updatedAt: new Date() });
    this.events.emit({ type: 'status', runtime: toDto(runtime) });
  }

  private appendLog(runtime: RuntimeState, stream: LogStream, chunk: string): void {
    const normalized = chunk.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const parts = normalized.split('\n');

    if (parts[parts.length - 1] === '') {
      parts.pop();
    }

    for (const line of parts) {
      if (line.length === 0) {
        continue;
      }
      const entry: LogLine = {
        seq: runtime.nextSeq,
        stream,
        line,
        at: new Date().toISOString(),
      };
      runtime.nextSeq += 1;
      runtime.logs.push(entry);
      this.events.emit({ type: 'log', serviceId: runtime.serviceId, line: entry });
    }
  }

  private bindOutput(runtime: RuntimeState, child: ChildProcess): void {
    child.stdout?.on('data', (data: Buffer) => this.appendLog(runtime, 'stdout', data.toString()));
    child.stderr?.on('data', (data: Buffer) => this.appendLog(runtime, 'stderr', data.toString()));
  }

  private detachStreams(runtime: RuntimeState): void {
    const child = runtime.child;
    if (!child) {
      return;
    }
    child.stdout?.removeAllListeners();
    child.stderr?.removeAllListeners();
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
  }

  private killGroup(runtime: RuntimeState, signal: NodeJS.Signals): void {
    const pid = runtime.pid;
    if (!runtime.child || pid === null) {
      return;
    }
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        runtime.child.kill(signal);
      } catch {
        // already gone
      }
    }
  }

  private fail(runtime: RuntimeState, error: unknown): void {
    const message = errorMessage(error);
    this.appendLog(runtime, 'system', message);
    runtime.child = null;
    runtime.pid = null;
    this.setState(runtime, {
      status: 'error',
      message,
      stoppedAt: new Date(),
    });
  }

  private async startCommand(service: ServiceDto, runtime: RuntimeState): Promise<void> {
    const command = service.startCommand;
    if (!command) {
      throw new Error('startCommand is missing');
    }

    const machine = this.commandMachine(service);
    if (machine) {
      this.startRemoteCommand(service, runtime, machine, command);
      return;
    }

    this.appendLog(runtime, 'system', `$ ${command}`);
    const child = spawn(command, {
      cwd: service.workdir,
      shell: true,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    runtime.child = child;
    runtime.pid = child.pid ?? null;
    this.bindOutput(runtime, child);

    child.on('exit', (code, signal) => this.handleExit(runtime, code, signal));
    child.on('error', (error) => {
      if (runtime.status === 'starting' || runtime.status === 'running') {
        this.fail(runtime, error);
      }
    });

    this.setState(runtime, {
      status: 'running',
      startedAt: new Date(),
      stoppedAt: null,
      lastExitCode: null,
      message: null,
    });
  }

  /**
   * Command services assigned to a machine run there over SSH, not on the dashboard host.
   * A Windows path such as `C:\strata` does not exist locally, and spawning it fails with
   * `spawn /bin/sh ENOENT` because the missing cwd is reported against the shell.
   */
  private startRemoteCommand(
    service: ServiceDto,
    runtime: RuntimeState,
    machine: MachineRow,
    command: string,
  ): void {
    const label = `${machine.username}@${machine.localIp}`;
    this.appendLog(runtime, 'system', `$ ${command}  (on ${label})`);

    const session = this.openRemoteScript(machine, service.workdir, command, {
      onStdout: (chunk) => this.appendLog(runtime, 'stdout', chunk),
      onStderr: (chunk) => this.appendLog(runtime, 'stderr', chunk),
    });
    runtime.remote = session;
    void session.done.then((result) => {
      if (runtime.remote !== session) {
        return;
      }
      runtime.remote = null;
      this.finishRemoteStart(service, runtime, result);
    });

    if (runtime.stopRequested || runtime.status === 'stopping' || runtime.status === 'stopped') {
      this.discardRemote(runtime);
      return;
    }

    this.setState(runtime, {
      status: 'running',
      startedAt: new Date(),
      stoppedAt: null,
      lastExitCode: null,
      message: null,
    });
  }

  /**
   * A start script that exits 0 while a stop command exists is a launcher: the real process
   * was handed off (scheduled task, `start`, a child outside the SSH job) and stop owns teardown.
   * Without a stop command, exit 0 means the process itself is gone.
   */
  private finishRemoteStart(service: ServiceDto, runtime: RuntimeState, result: RemoteResult): void {
    if (runtime.stopRequested || runtime.status === 'stopping' || runtime.status === 'stopped') {
      return;
    }
    if (runtime.status !== 'running' && runtime.status !== 'starting') {
      return;
    }
    if (result.error) {
      this.fail(runtime, new Error(result.error));
      return;
    }

    const code = result.code;
    if (code === 0 && service.stopCommand) {
      this.appendLog(
        runtime,
        'system',
        'Start command exited 0. Service stays running until stop.',
      );
      return;
    }

    const message =
      code === null ? 'Remote command ended without an exit code' : `Process exited with code ${code}`;
    this.appendLog(runtime, 'system', message);
    this.setState(runtime, {
      status: code === 0 ? 'stopped' : 'error',
      stoppedAt: new Date(),
      lastExitCode: code,
      message,
    });
  }

  private discardRemote(runtime: RuntimeState): void {
    const session = runtime.remote;
    if (!session) {
      return;
    }
    runtime.remote = null;
    session.close();
  }

  /** Machine for a command service. Undefined when the command runs on the dashboard host. */
  private commandMachine(service: ServiceDto): MachineRow | undefined {
    if (service.kind !== 'command' || !service.machineId) {
      return undefined;
    }
    const machine = this.deps.getMachine?.(service.machineId);
    if (!machine) {
      throw new Error(`Machine ${service.machineId} was not found`);
    }
    return machine;
  }

  private async execRemoteScript(
    runtime: RuntimeState,
    machine: MachineRow,
    workdir: string,
    script: string,
  ): Promise<void> {
    const label = `${machine.username}@${machine.localIp}`;
    this.appendLog(runtime, 'system', `$ ${script}  (on ${label})`);
    const result = await this.runRemoteScript(machine, workdir, script, {
      timeoutMs: REMOTE_SHELL_TIMEOUT_MS,
      onStdout: (chunk) => this.appendLog(runtime, 'stdout', chunk),
      onStderr: (chunk) => this.appendLog(runtime, 'stderr', chunk),
    });
    if (result.error) {
      throw new Error(result.error);
    }
    if (result.code !== 0) {
      const detail = result.stderr.trim() || `exited with code ${result.code}`;
      throw new Error(`Command failed: ${detail}`);
    }
  }

  private handleExit(runtime: RuntimeState, code: number | null, signal: NodeJS.Signals | null): void {
    runtime.child = null;
    runtime.pid = null;

    if (runtime.stopRequested || runtime.status === 'stopping') {
      // stop() owns the final transition
      return;
    }

    if (runtime.status !== 'running' && runtime.status !== 'starting') {
      return;
    }

    const healthyExit = code === 0 && signal === null;
    const message = signal ? `Process killed by ${signal}` : `Process exited with code ${code}`;
    this.appendLog(runtime, 'system', message);
    this.setState(runtime, {
      status: healthyExit ? 'stopped' : 'error',
      stoppedAt: new Date(),
      lastExitCode: code,
      message,
    });
  }

  private composeArgs(service: ServiceDto, command: string[]): string[] {
    if (!service.composeFile) {
      throw new Error('composeFile is missing');
    }
    const args = ['compose', '-f', service.composeFile];
    if (service.composeProjectName) {
      args.push('-p', service.composeProjectName);
    }
    args.push(...command);
    return args;
  }

  private composeMachine(service: ServiceDto): MachineRow | undefined {
    return service.machineId ? this.deps.getMachine?.(service.machineId) : undefined;
  }

  /**
   * Runs a docker compose command locally, or over SSH when the stack belongs to a machine.
   * Output is streamed into the service log buffer either way.
   */
  private async execCompose(
    service: ServiceDto,
    runtime: RuntimeState,
    command: string[],
  ): Promise<RemoteResult> {
    const args = this.composeArgs(service, command);
    const machine = this.composeMachine(service);
    const label = machine ? `${machine.username}@${machine.localIp}` : 'locally';
    this.appendLog(runtime, 'system', `$ docker ${args.join(' ')}  (on ${label})`);

    if (machine) {
      return runRemote(machine, service.workdir, 'docker', args, {
        timeoutMs: DOCKER_TIMEOUT_MS,
        onStdout: (chunk) => this.appendLog(runtime, 'stdout', chunk),
        onStderr: (chunk) => this.appendLog(runtime, 'stderr', chunk),
      });
    }

    return this.execLocal('docker', args, service.workdir, DOCKER_TIMEOUT_MS, runtime);
  }

  private execLocal(
    command: string,
    args: string[],
    workdir: string,
    timeoutMs: number,
    runtime: RuntimeState,
  ): Promise<RemoteResult> {
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;

      const child = spawn(command, args, {
        cwd: workdir,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const finish = (result: RemoteResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        finish({ code: null, stdout, stderr, error: `Command timed out after ${timeoutMs}ms` });
      }, timeoutMs);

      child.stdout?.on('data', (data: Buffer) => {
        const chunk = data.toString();
        stdout += chunk;
        this.appendLog(runtime, 'stdout', chunk);
      });
      child.stderr?.on('data', (data: Buffer) => {
        const chunk = data.toString();
        stderr += chunk;
        this.appendLog(runtime, 'stderr', chunk);
      });
      child.on('error', (error) => finish({ code: null, stdout, stderr, error: error.message }));
      child.on('exit', (code) => finish({ code, stdout, stderr }));
    });
  }

  private requireComposeSuccess(result: RemoteResult, action: string): void {
    if (result.error) {
      throw new Error(`${action} failed: ${result.error}`);
    }
    if (result.code !== 0) {
      const detail = result.stderr.trim() || `exited with code ${result.code}`;
      throw new Error(`${action} failed: ${detail}`);
    }
  }

  private composeSiblings(service: ServiceDto): ServiceDto[] {
    if (!service.composeStackId) {
      return [service];
    }
    const all = this.deps.listServices?.() ?? [service];
    return all.filter(
      (candidate) =>
        candidate.kind === 'docker_compose' && candidate.composeStackId === service.composeStackId,
    );
  }

  /**
   * Reads the real state of the compose file from Docker (local or via SSH) and applies it to
   * every dashboard service created from that stack. This is what makes start/stop reflect the
   * machine rather than in-memory assumptions.
   */
  private async refreshComposeStack(
    service: ServiceDto,
    runtime: RuntimeState,
    options: { message?: string; fallbackRunning?: boolean } = {},
  ): Promise<void> {
    const result = await this.execCompose(service, runtime, ['ps', '--format', 'json']);
    const siblings = this.composeSiblings(service);

    if (result.error || result.code !== 0) {
      const reason = result.error ?? result.stderr.trim() ?? `exited with code ${result.code}`;
      this.appendLog(runtime, 'system', `Could not read compose state: ${reason}`);
      const fallback = options.fallbackRunning;
      if (fallback !== undefined) {
        for (const sibling of siblings) {
          this.applyComposeState(this.ensureRuntime(sibling.id), fallback, options.message);
        }
      }
      return;
    }

    const states = composeServiceStates(result.stdout);
    const anyRunning = [...states.values()].some(Boolean);

    for (const sibling of siblings) {
      const running = sibling.composeService
        ? (states.get(sibling.composeService) ?? false)
        : anyRunning;
      const target = this.ensureRuntime(sibling.id);
      this.applyComposeState(target, running, options.message);
    }
  }

  private applyComposeState(
    runtime: RuntimeState,
    running: boolean,
    message?: string,
  ): void {
    this.setState(runtime, {
      status: running ? 'running' : 'stopped',
      pid: null,
      startedAt: running ? (runtime.startedAt ?? new Date()) : null,
      stoppedAt: running ? null : new Date(),
      lastExitCode: null,
      message: message ?? null,
    });
  }

  private async startCompose(service: ServiceDto, runtime: RuntimeState): Promise<void> {
    if (!service.composeFile) {
      throw new Error('composeFile is missing');
    }

    // Start the whole compose file: services from the same stack share containers.
    const result = await this.execCompose(service, runtime, ['up', '-d']);
    this.requireComposeSuccess(result, 'docker compose up');
    await this.refreshComposeStack(service, runtime, { fallbackRunning: true });
  }

  private async restartCompose(service: ServiceDto, runtime: RuntimeState): Promise<void> {
    if (!service.composeFile) {
      throw new Error('composeFile is missing');
    }

    // Restart every container in the compose file, not just this service's container.
    const result = await this.execCompose(service, runtime, ['restart']);
    this.requireComposeSuccess(result, 'docker compose restart');
    await this.refreshComposeStack(service, runtime, { fallbackRunning: true });
  }

  private async stopInternal(service: ServiceDto, runtime: RuntimeState): Promise<void> {
    if (service.kind === 'docker_compose') {
      if (!service.composeFile) {
        throw new Error('composeFile is missing');
      }
      // Stop the whole compose file and read the resulting state from Docker.
      const result = await this.execCompose(service, runtime, ['stop']);
      this.requireComposeSuccess(result, 'docker compose stop');
      await this.refreshComposeStack(service, runtime, { fallbackRunning: false });
      return;
    }

    const machine = this.commandMachine(service);
    if (machine) {
      try {
        if (service.stopCommand) {
          await this.execRemoteScript(runtime, machine, service.workdir, service.stopCommand);
        }
      } finally {
        this.discardRemote(runtime);
      }
      return;
    }

    try {
      if (service.stopCommand) {
        await this.runProcess(runtime, service.stopCommand, [], service.workdir, SHELL_TIMEOUT_MS, true);
      }
    } finally {
      await this.killCommand(runtime);
    }
  }

  private async killCommand(runtime: RuntimeState): Promise<void> {
    const child = runtime.child;
    if (!child) {
      return;
    }

    const pid = child.pid;
    const exited = waitForExit(child);

    if (pid !== undefined) {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
    }

    const timedOut = await Promise.race([exited.then(() => false), delay(STOP_GRACE_MS).then(() => true)]);
    if (timedOut) {
      if (pid !== undefined) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }
      await exited;
    }

    runtime.child = null;
    runtime.pid = null;
  }

  private runProcess(
    runtime: RuntimeState,
    command: string,
    args: string[],
    workdir: string,
    timeoutMs: number,
    shell = false,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: workdir,
        shell,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        reject(new Error(`Command timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.bindOutput(runtime, child);

      child.on('error', (error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(error);
      });

      child.on('exit', (code) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`Command exited with code ${code}`));
        }
      });
    });
  }
}
