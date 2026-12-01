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

export interface RemoteIoOptions {
  /** Optional stdin payload (e.g. a password for `sudo -S`). */
  stdin?: string;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface RemoteRunOptions extends RemoteIoOptions {
  timeoutMs: number;
}

/** A remote command that may outlive the caller (a service process kept open over SSH). */
export interface RemoteSession {
  done: Promise<RemoteResult>;
  /** Ends the SSH session. Safe to call more than once. */
  close: () => void;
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
 * Runs an admin-authored shell script on the remote host. Windows gets the script as a
 * PowerShell body (so pipelines and `.cmd` launchers both work under cmd.exe or PowerShell
 * SSH shells). POSIX hosts run it after `cd` in the login shell.
 */
/** A single .cmd/.bat path, as opposed to a PowerShell pipeline. */
function isBatchLauncher(script: string): boolean {
  return /^[A-Za-z]:\\[^\r\n|&<>"]+\.(cmd|bat)$/i.test(script.trim());
}

/**
 * PowerShell turns a native command's stderr into CLIXML error records (`#< CLIXML`).
 * A `.cmd` launcher is started through WMI so it is not part of the SSH job: Windows
 * OpenSSH kills every process in that job when the launcher returns, which takes the
 * service down with the session. Other scripts stringify error records onto stdout.
 */
function buildWindowsShell(workdir: string, script: string): string {
  const lines = [
    "$ProgressPreference = 'SilentlyContinue'",
    "$ErrorActionPreference = 'Continue'",
    `Set-Location -LiteralPath ${powerShellQuote(workdir)}`,
  ];
  const trimmed = script.trim();
  if (isBatchLauncher(trimmed)) {
    const commandLine = `cmd.exe /d /s /c "${trimmed}"`;
    lines.push(
      `$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${powerShellQuote(commandLine)}; CurrentDirectory = ${powerShellQuote(workdir)} }`,
      'if ($null -eq $created -or $created.ReturnValue -ne 0) { Write-Output "Failed to start process: $($created.ReturnValue)"; exit 1 }',
      'Write-Output "Started process $($created.ProcessId)"',
    );
  } else {
    lines.push('& {', script, '} 2>&1 | ForEach-Object { $_.ToString() }');
  }
  return lines.join('\n');
}

export function buildRemoteShell(os: string, workdir: string, script: string): string {
  if (os === 'windows') {
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShell(buildWindowsShell(workdir, script))}`;
  }
  return `cd ${shellQuote(workdir)} && ${script}`;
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
  return connectRemote(machine, remoteCommand, options).done;
}

/** Runs a shell script to completion. The timeout covers connect plus the whole script. */
export function runRemoteScript(
  machine: MachineRow,
  workdir: string,
  script: string,
  options: RemoteRunOptions,
): Promise<RemoteResult> {
  return connectRemote(machine, buildRemoteShell(machine.os, workdir, script), options).done;
}

/**
 * Starts a shell script and leaves the session open until it exits or `close()` is called.
 * Used for command services, which may be long-running servers or launchers that return.
 */
export function openRemoteScript(
  machine: MachineRow,
  workdir: string,
  script: string,
  options: RemoteIoOptions = {},
): RemoteSession {
  return connectRemote(machine, buildRemoteShell(machine.os, workdir, script), options);
}

function connectRemote(
  machine: MachineRow,
  remoteCommand: string,
  options: RemoteIoOptions & { timeoutMs?: number },
): RemoteSession {
  const hasKey = machine.authType === 'key' && Boolean(machine.privateKey);
  const hasPassword = machine.authType === 'password' && Boolean(machine.password);
  if (!hasKey && !hasPassword) {
    return {
      done: Promise.resolve({
        code: null,
        stdout: '',
        stderr: '',
        error: `Machine "${machine.name}" has no stored SSH credentials`,
      }),
      close: () => {},
    };
  }

  let close = (): void => {};
  const done = new Promise<RemoteResult>((resolve) => {
    const client = new Client();
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: RemoteResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      client.end();
      resolve(result);
    };

    close = () => finish({ code: null, stdout, stderr });

    if (options.timeoutMs !== undefined) {
      const timeoutMs = options.timeoutMs;
      timer = setTimeout(() => {
        finish({
          code: null,
          stdout,
          stderr,
          error: `SSH command timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);
    }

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
        // An open stdin pipe makes PowerShell and cmd wait forever. EOF unless a
        // caller is feeding the process (sudo -S).
        stream.end(options.stdin);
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
        readyTimeout: Math.min(options.timeoutMs ?? 15_000, 15_000),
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

  return { done, close: () => close() };
}
