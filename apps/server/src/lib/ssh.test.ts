import type { AddressInfo } from 'node:net';
import { Server, utils } from 'ssh2';
import { describe, expect, it } from 'vitest';
import type { MachineRow } from '../db/schema.js';
import { buildRemoteCommand, buildRemoteShell, needsLibraryClient, runRemote, shellQuote } from './ssh.js';

describe('remote command building', () => {
  it('quotes POSIX workdirs and arguments', () => {
    const command = buildRemoteCommand('linux', '/srv/my stack', 'docker', [
      'compose',
      '-f',
      '/srv/my stack/docker-compose.yml',
      'up',
      '-d',
    ]);

    expect(command).toBe(
      "cd '/srv/my stack' && 'docker' 'compose' '-f' '/srv/my stack/docker-compose.yml' 'up' '-d'",
    );
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });

  it('encodes a PowerShell script for Windows hosts', () => {
    const command = buildRemoteCommand('windows', 'C:\\Stacks\\web', 'docker', [
      'compose',
      '-f',
      'C:\\Stacks\\web\\docker-compose.yml',
      'up',
      '-d',
    ]);

    expect(command.startsWith('powershell -NoProfile -NonInteractive -EncodedCommand ')).toBe(true);
    const encoded = command.split(' ').at(-1)!;
    const script = Buffer.from(encoded, 'base64').toString('utf16le');
    expect(script).toContain("Set-Location -LiteralPath 'C:\\Stacks\\web'");
    expect(script).toContain(
      "& 'docker' 'compose' '-f' 'C:\\Stacks\\web\\docker-compose.yml' 'up' '-d'",
    );
  });

  it('routes non-ASCII usernames through the library client', () => {
    expect(needsLibraryClient('kugichka')).toBe(false);
    expect(needsLibraryClient('deploy.user-1')).toBe(false);
    expect(needsLibraryClient('Вероника')).toBe(true);
    expect(needsLibraryClient('user name')).toBe(true);
  });

  it('passes a Windows command script through PowerShell unchanged', () => {
    const script =
      "schtasks /End /TN Strata; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'strata' }";
    const command = buildRemoteShell('windows', 'C:\\strata', script);
    expect(command.startsWith('powershell -NoProfile -NonInteractive -EncodedCommand ')).toBe(true);
    const body = Buffer.from(command.split(' ').at(-1)!, 'base64').toString('utf16le');
    expect(body).toContain("Set-Location -LiteralPath 'C:\\strata'");
    expect(body).toContain("$ProgressPreference = 'SilentlyContinue'");
    expect(body).toContain(script);
    expect(body).toContain('2>&1 | ForEach-Object { $_.ToString() }');
  });

  it('starts a Windows batch launcher outside the SSH job', () => {
    const command = buildRemoteShell('windows', 'C:\\strata', 'C:\\strata\\start_strata.cmd');
    const body = Buffer.from(command.split(' ').at(-1)!, 'base64').toString('utf16le');
    expect(body).toContain('Invoke-CimMethod -ClassName Win32_Process -MethodName Create');
    expect(body).toContain(`'cmd.exe /d /s /c "C:\\strata\\start_strata.cmd"'`);
    expect(body).toContain("CurrentDirectory = 'C:\\strata'");
  });

  it('runs a POSIX command script after cd without re-quoting it', () => {
    expect(buildRemoteShell('linux', '/srv/my stack', `node -e "process.exit(0)"`)).toBe(
      `cd '/srv/my stack' && node -e "process.exit(0)"`,
    );
  });

  it('doubles single quotes in PowerShell literals', () => {
    const command = buildRemoteCommand('windows', "C:\\O'Brien", 'docker', ['version']);
    const script = Buffer.from(command.split(' ').at(-1)!, 'base64').toString('utf16le');
    expect(script).toContain("'C:\\O''Brien'");
  });

  it('connects with a Cyrillic username through the library client', async () => {
    const hostKey = utils.generateKeyPairSync('ed25519').private;
    const server = new Server({ hostKeys: [hostKey] }, (client) => {
      client.on('authentication', (context) => {
        if (
          context.method === 'password' &&
          context.username === 'Вероника' &&
          context.password === 'secret'
        ) {
          context.accept();
        } else {
          context.reject();
        }
      });
      client.on('ready', () => {
        client.on('session', (accept) => {
          const session = accept();
          session.on('exec', (acceptExec, _reject, info) => {
            const stream = acceptExec();
            stream.write(`ran: ${info.command}`);
            stream.exit(0);
            stream.end();
          });
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const machine = {
        name: 'NikaPC',
        localIp: '127.0.0.1',
        username: 'Вероника',
        sshPort: port,
        os: 'linux',
        authType: 'password',
        password: 'secret',
        privateKey: null,
        sudoPassword: null,
      } as unknown as MachineRow;

      const result = await runRemote(machine, '/srv', 'echo', ['hi'], { timeoutMs: 5_000 });
      expect(result.error).toBeUndefined();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("ran: cd '/srv' && 'echo' 'hi'");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
