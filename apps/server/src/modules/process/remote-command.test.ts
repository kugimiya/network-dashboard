import type { ServiceDto } from '@nd/shared';
import { describe, expect, it } from 'vitest';
import type { MachineRow } from '../../db/schema.js';
import type { RemoteResult, RemoteSession } from '../../lib/ssh.js';
import { ProcessEvents } from './events.js';
import { ProcessManager } from './manager.js';

const machine = {
  id: 'machine-1',
  name: 'NikaPC',
  localIp: '192.168.1.241',
  username: 'Вероника',
  sshPort: 22,
  os: 'windows',
  authType: 'password',
  password: 'secret',
  privateKey: null,
} as MachineRow;

function service(overrides: Partial<ServiceDto> = {}): ServiceDto {
  return {
    id: 'svc-1',
    slug: 'strata',
    name: 'strata',
    description: '',
    kind: 'command',
    workdir: 'C:\\strata',
    startCommand: 'C:\\strata\\start_strata.cmd',
    stopCommand: 'taskkill /F /IM strata-inkling.exe',
    composeStackId: null,
    machineId: machine.id,
    composeFile: null,
    composeProjectName: null,
    composeService: null,
    targetUrl: null,
    healthcheckIntranetUrl: null,
    healthcheckInternetUrl: null,
    healthcheckIntervalMs: 10_000,
    enabled: true,
    showOnDashboard: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function pendingSession(): RemoteSession & { resolve: (result: RemoteResult) => void; closed: boolean } {
  let resolve: (result: RemoteResult) => void = () => {};
  const done = new Promise<RemoteResult>((settle) => {
    resolve = settle;
  });
  const session = {
    done,
    closed: false,
    resolve,
    close: () => {
      session.closed = true;
    },
  };
  return session;
}

describe('remote command services', () => {
  it('starts a command on its machine over SSH instead of the dashboard host', async () => {
    const events = new ProcessEvents();
    const session = pendingSession();
    let opened: { workdir: string; script: string; host: string } | undefined;
    const manager = new ProcessManager(events, 100, {
      getMachine: () => machine,
      openRemoteScript: (target, workdir, script) => {
        opened = { workdir, script, host: target.localIp };
        return session;
      },
    });

    await manager.start(service());

    expect(opened).toEqual({
      workdir: 'C:\\strata',
      script: 'C:\\strata\\start_strata.cmd',
      host: '192.168.1.241',
    });
    expect(manager.getRuntime('svc-1').status).toBe('running');
    expect(manager.getRuntime('svc-1').pid).toBeNull();
    expect(manager.getLogs('svc-1').some((line) => line.line.includes('192.168.1.241'))).toBe(true);
    expect(session.closed).toBe(false);
  });

  it('keeps a launcher running when the start script exits 0 and a stop command exists', async () => {
    const session = pendingSession();
    const manager = new ProcessManager(new ProcessEvents(), 100, {
      getMachine: () => machine,
      openRemoteScript: () => session,
    });

    await manager.start(service());
    session.resolve({ code: 0, stdout: 'started', stderr: '' });
    await session.done;

    expect(manager.getRuntime('svc-1').status).toBe('running');
    expect(
      manager.getLogs('svc-1').some((line) => line.line.includes('stays running until stop')),
    ).toBe(true);
  });

  it('marks a remote start failure as an error', async () => {
    const manager = new ProcessManager(new ProcessEvents(), 100, {
      getMachine: () => machine,
      openRemoteScript: () => ({
        done: Promise.resolve({
          code: 1,
          stdout: '',
          stderr: 'The system cannot find the path specified.',
        }),
        close: () => {},
      }),
    });

    await manager.start(service());

    const runtime = manager.getRuntime('svc-1');
    expect(runtime.status).toBe('error');
    expect(runtime.lastExitCode).toBe(1);
    expect(runtime.message).toContain('code 1');
  });

  it('reports an SSH connection failure', async () => {
    const manager = new ProcessManager(new ProcessEvents(), 100, {
      getMachine: () => machine,
      openRemoteScript: () => ({
        done: Promise.resolve({ code: null, stdout: '', stderr: '', error: 'connect ECONNREFUSED' }),
        close: () => {},
      }),
    });

    await manager.start(service());

    const runtime = manager.getRuntime('svc-1');
    expect(runtime.status).toBe('error');
    expect(runtime.message).toContain('ECONNREFUSED');
  });

  it('stops by running the stop script on the machine and closing the session', async () => {
    const session = pendingSession();
    let stopped: string | undefined;
    const manager = new ProcessManager(new ProcessEvents(), 100, {
      getMachine: () => machine,
      openRemoteScript: () => session,
      runRemoteScript: async (_target, workdir, script) => {
        stopped = `${workdir} :: ${script}`;
        return { code: 0, stdout: 'killed', stderr: '' };
      },
    });
    const current = service();

    await manager.start(current);
    await manager.stop(current);

    expect(stopped).toBe('C:\\strata :: taskkill /F /IM strata-inkling.exe');
    expect(session.closed).toBe(true);
    expect(manager.getRuntime('svc-1').status).toBe('stopped');
  });

  it('does not treat a clean exit as running when there is no stop command', async () => {
    const session = pendingSession();
    const manager = new ProcessManager(new ProcessEvents(), 100, {
      getMachine: () => machine,
      openRemoteScript: () => session,
    });

    await manager.start(service({ stopCommand: null }));
    session.resolve({ code: 0, stdout: '', stderr: '' });
    await session.done;

    expect(manager.getRuntime('svc-1').status).toBe('stopped');
  });

  it('fails when the assigned machine no longer exists', async () => {
    let opened = false;
    const manager = new ProcessManager(new ProcessEvents(), 100, {
      getMachine: () => undefined,
      openRemoteScript: () => {
        opened = true;
        return pendingSession();
      },
    });

    await manager.start(service());

    expect(opened).toBe(false);
    expect(manager.getRuntime('svc-1').status).toBe('error');
    expect(manager.getRuntime('svc-1').message).toContain('was not found');
  });
});
