import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'ssh2';
import type { MachineRow } from '../db/schema.js';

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
 * The OpenSSH CLI rejects non-ASCII usernames ("remote username contains invalid characters").
 * Windows/macOS accounts with Cyrillic names must go through the library client instead.
 */
export function needsLibraryClient(username: string): boolean {
  return !/^[A-Za-z0-9._-]+$/.test(username);
}

function sshEnv(machine: MachineRow, askPassPath?: string): NodeJS.ProcessEnv {
  if (machine.authType !== 'password' || !askPassPath) {
    return process.env;
  }
  return {
    ...process.env,
    // Force ssh to read the password from the helper instead of a tty.
    SSH_ASKPASS: askPassPath,
    SSH_ASKPASS_REQUIRE: 'force',
    DISPLAY: process.env.DISPLAY ?? ':0',
  };
}

function buildSshArgs(
  machine: MachineRow,
  remoteCommand: string,
  keyPath: string | undefined,
  timeoutMs: number,
): string[] {
  const args = [
    '-T',
    '-p',
    String(machine.sshPort),
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'LogLevel=ERROR',
    '-o',
    `ConnectTimeout=${Math.min(30, Math.max(5, Math.ceil(timeoutMs / 1000)))}`,
  ];

  if (machine.authType === 'key' && keyPath) {
    args.push('-i', keyPath, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes');
  } else {
    args.push(
      '-o',
      'BatchMode=no',
      '-o',
      'PubkeyAuthentication=no',
      '-o',
      'PreferredAuthentications=password,keyboard-interactive',
      '-o',
      'NumberOfPasswordPrompts=1',
    );
  }

  args.push(`${machine.username}@${machine.localIp}`, remoteCommand);
  return args;
}

/** Library-based transport for usernames the OpenSSH CLI refuses (e.g. Cyrillic). */
function runRemoteLibrary(
  machine: MachineRow,
  remoteCommand: string,
  options: RemoteRunOptions,
): Promise<RemoteResult> {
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
        readyTimeout: Math.min(options.timeoutMs, 15_000),
        keepaliveInterval: 0,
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

/**
 * Runs a command on a remote machine through the system OpenSSH client, streaming output.
 * Uses the stored private key or password (via an SSH_ASKPASS helper). Resolves, never rejects.
 */
export function runRemote(
  machine: MachineRow,
  workdir: string,
  command: string,
  args: string[],
  options: RemoteRunOptions,
): Promise<RemoteResult> {
  const remoteCommand = buildRemoteCommand(machine.os, workdir, command, args);

  if (needsLibraryClient(machine.username)) {
    return runRemoteLibrary(machine, remoteCommand, options);
  }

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

  let tempDir: string;
  try {
    tempDir = mkdtempSync(join(tmpdir(), 'nd-ssh-'));
  } catch (error) {
    return Promise.resolve({
      code: null,
      stdout: '',
      stderr: '',
      error: error instanceof Error ? error.message : String(error),
    });
  }

  let keyPath: string | undefined;
  let askPassPath: string | undefined;

  try {
    if (hasKey) {
      keyPath = join(tempDir, 'id_key');
      writeFileSync(keyPath, `${machine.privateKey ?? ''}\n`, { mode: 0o600 });
    } else if (hasPassword) {
      askPassPath = join(tempDir, 'askpass.sh');
      const password = machine.password ?? '';
      const script = `#!/bin/sh\nprintf '%s\\n' '${password.replace(/'/g, `'\\''`)}'\n`;
      writeFileSync(askPassPath, script, { mode: 0o700 });
    }
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    return Promise.resolve({
      code: null,
      stdout: '',
      stderr: '',
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const sshArgs = buildSshArgs(machine, remoteCommand, keyPath, options.timeoutMs);

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const child = spawn('ssh', sshArgs, {
      env: sshEnv(machine, askPassPath),
      stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.end(options.stdin);
    }

    const finish = (result: RemoteResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      rmSync(tempDir, { recursive: true, force: true });
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
      finish({
        code: null,
        stdout,
        stderr,
        error: `SSH command timed out after ${options.timeoutMs}ms`,
      });
    }, options.timeoutMs);

    child.stdout?.on('data', (data: Buffer) => {
      const chunk = data.toString();
      stdout += chunk;
      options.onStdout?.(chunk);
    });
    child.stderr?.on('data', (data: Buffer) => {
      const chunk = data.toString();
      stderr += chunk;
      options.onStderr?.(chunk);
    });
    child.on('error', (error) => {
      finish({ code: null, stdout, stderr, error: error.message });
    });
    child.on('exit', (code) => {
      finish({ code, stdout, stderr });
    });
  });
}
