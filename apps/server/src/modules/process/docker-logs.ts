import { spawn } from 'node:child_process';
import type { ServiceDto } from '@nd/shared';
import type { MachineRow } from '../../db/schema.js';
import { runRemote, type RemoteResult } from '../../lib/ssh.js';

const LOG_TIMEOUT_MS = 8_000;
const ANSI_PATTERN = /\u001b\[[0-9;]*m/g;
// `docker compose logs --timestamps` prefixes entries like `web  | 2026-...Z message`.
const TIMESTAMP_PATTERN = /^(.+?\|\s*)(\d{4}-\d{2}-\d{2}T\S+)\s(.*)$/;

export interface ComposeLogFetchOptions {
  /** Tail N lines (initial load). Ignored when `since` is set. */
  tail?: number;
  /** Only entries at/after this RFC3339 timestamp (incremental poll). */
  since?: string;
}

export interface ComposeLogFetchResult {
  lines: string[];
  /** Highest docker timestamp seen, used as the next `--since` cursor. */
  cursor: string | null;
  error?: string;
}

export function stripAnsi(value: string): string {
  return value.replace(ANSI_PATTERN, '');
}

export function lineTimestamp(line: string): string | null {
  return TIMESTAMP_PATTERN.exec(line)?.[2] ?? null;
}

function composeLogArgs(service: ServiceDto, options: ComposeLogFetchOptions): string[] {
  if (!service.composeFile) {
    throw new Error('composeFile is missing');
  }
  const args = ['compose', '-f', service.composeFile];
  if (service.composeProjectName) {
    args.push('-p', service.composeProjectName);
  }
  args.push('logs', '--no-color', '--timestamps');
  if (options.since) {
    args.push('--since', options.since);
  } else if (options.tail !== undefined) {
    args.push('--tail', String(options.tail));
  }
  if (service.composeService) {
    args.push(service.composeService);
  }
  return args;
}

function runLocal(args: string[], workdir: string): Promise<RemoteResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn('docker', args, { cwd: workdir, stdio: ['ignore', 'pipe', 'pipe'] });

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
      finish({ code: null, stdout, stderr, error: `Command timed out after ${LOG_TIMEOUT_MS}ms` });
    }, LOG_TIMEOUT_MS);

    child.stdout?.on('data', (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString();
    });
    child.on('error', (error) => finish({ code: null, stdout, stderr, error: error.message }));
    child.on('exit', (code) => finish({ code, stdout, stderr }));
  });
}

/**
 * Reads container logs for a compose service (whole stack when `composeService` is null).
 * Runs locally or over SSH on the stack's machine.
 */
export async function fetchComposeLogs(
  service: ServiceDto,
  machine: MachineRow | undefined,
  options: ComposeLogFetchOptions,
): Promise<ComposeLogFetchResult> {
  let args: string[];
  try {
    args = composeLogArgs(service, options);
  } catch (error) {
    return { lines: [], cursor: null, error: error instanceof Error ? error.message : String(error) };
  }

  const result = machine
    ? await runRemote(machine, service.workdir, 'docker', args, { timeoutMs: LOG_TIMEOUT_MS })
    : await runLocal(args, service.workdir);

  if (result.error) {
    return { lines: [], cursor: null, error: result.error };
  }
  if (result.code !== 0) {
    return {
      lines: [],
      cursor: null,
      error: result.stderr.trim() || `docker compose logs exited with code ${result.code}`,
    };
  }

  const lines = result.stdout
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.length > 0)
    .map(stripAnsi);

  let cursor: string | null = null;
  for (const line of lines) {
    const timestamp = lineTimestamp(line);
    if (timestamp) {
      cursor = timestamp;
    }
  }

  return { lines, cursor };
}

/** Keeps entries strictly newer than the cursor (docker `--since` is inclusive). */
export function newerThanCursor(lines: string[], cursor: string | null): string[] {
  if (!cursor) {
    return lines;
  }
  return lines.filter((line) => {
    const timestamp = lineTimestamp(line);
    return timestamp ? timestamp > cursor : true;
  });
}
