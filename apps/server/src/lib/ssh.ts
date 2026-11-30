import { Client } from 'ssh2';
import type { MachineRow } from '../db/schema.js';
import { verifyHostKey } from './host-keys.js';

export interface RemoteResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Connection/spawn-level failure (e.g. auth or network), as opposed to a non-zero exit. */
  error?: string;
}

export interface RemoteRunOptions {
  timeoutMs: number;
  /** Optional stdin payload (e.g. a password for `sudo -S`). */
  stdin?: string;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

/** Single-quote a value for POSIX shells (compose workdirs/files may contain spaces). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function powerShellQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** UTF-16LE base64, as expected by `powershell -EncodedCommand` (avoids cmd quoting). */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * Builds the command string handed to the remote shell. POSIX hosts get `cd … && …`; Windows
 * hosts run a PowerShell script via `-EncodedCommand`, which works whether the SSH default
 * shell is cmd.exe or PowerShell.
 */
export function buildRemoteCommand(
  os: string,
  workdir: string,
  command: string,
  args: string[],
): string {
  if (os === 'windows') {
    const invocation = [command, ...args].map(powerShellQuote).join(' ');
    const script = `Set-Location -LiteralPath ${powerShellQuote(workdir)}; & ${invocation}`;
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShell(script)}`;
  }
  const line = [command, ...args].map(shellQuote).join(' ');
  return `cd ${shellQuote(workdir)} && ${line}`;
}

/**
 * Kept for callers/tests: non-ASCII usernames used to require the library client. All
 * connections now go through ssh2, so host keys can be verified consistently.
 */
export function needsLibraryClient(username: string): boolean {
  return !/^[A-Za-z0-9._-]+$/.test(username);
}

/**
 * Runs a command on a remote machine through an SSH2 connection, streaming output.
 * Uses the stored private key or password and verifies the host key. Resolves, never rejects.
 * Credentials never touch disk (no temporary key/askpass files).
 */
export function runRemote(
  machine: MachineRow,
  workdir: string,
  command: string,
  args: string[],
  options: RemoteRunOptions,
): Promise<RemoteResult> {
  const remoteCommand = buildRemoteCommand(machine.os, workdir, command, args);
  const hasKey = machine.authType === 'key' && Boolean(machine.privateKey);
  const hasPassword = machine.authType === 'password' && Boolean(machine.password);
  if (!hasKey && !hasPassword) {
    return Promise.resolve({
      code: null,
      stdout: '',
      stderr: '',
      error: `Machine "${machine.name}" has no stored SSH credentials`,
    });
  }

  return new Promise((resolve) => {
    const client = new Client();
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (result: RemoteResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      client.end();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        code: null,
        stdout,
        stderr,
        error: `SSH command timed out after ${options.timeoutMs}ms`,
      });
    }, options.timeoutMs);

    client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finishAuth) => {
      finishAuth(prompts.map(() => machine.password ?? ''));
    });

    client.on('ready', () => {
      client.exec(remoteCommand, (error, stream) => {
        if (error) {
          finish({ code: null, stdout, stderr, error: error.message });
          return;
        }
        stream.on('data', (data: Buffer) => {
          const chunk = data.toString();
          stdout += chunk;
          options.onStdout?.(chunk);
        });
        stream.stderr.on('data', (data: Buffer) => {
          const chunk = data.toString();
          stderr += chunk;
          options.onStderr?.(chunk);
        });
        stream.on('close', (code: number | null) => finish({ code, stdout, stderr }));
        if (options.stdin !== undefined) {
          stream.end(options.stdin);
        }
      });
    });

    client.on('error', (error) => {
      finish({ code: null, stdout, stderr, error: error.message });
    });

    try {
      client.connect({
        host: machine.localIp,
        port: machine.sshPort,
        username: machine.username,
        password:
          machine.authType === 'password' ? (machine.password ?? undefined) : undefined,
        privateKey:
          machine.authType === 'key' ? (machine.privateKey ?? undefined) : undefined,
        tryKeyboard: machine.authType === 'password',
        hostVerifier: (key: Buffer) => verifyHostKey(machine.localIp, machine.sshPort, key),
        readyTimeout: Math.min(options.timeoutMs, 15_000),
        keepaliveInterval: 10_000,
      });
    } catch (error) {
      finish({
        code: null,
        stdout,
        stderr,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
