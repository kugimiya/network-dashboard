import type { MachineActionResponse } from '@nd/shared';
import type { MachineRow } from '../../db/schema.js';
import { runRemote } from '../../lib/ssh.js';

const RESTART_TIMEOUT_MS = 20_000;

/**
 * Asks the OS to reboot. Linux/macOS need passwordless sudo for `shutdown`; Windows needs the
 * SSH account to have the shutdown privilege. The result is surfaced to the caller.
 */
export async function restartMachine(machine: MachineRow): Promise<MachineActionResponse> {
  const isWindows = machine.os === 'windows';
  const workdir = isWindows ? 'C:\\' : '/';
  const command = isWindows ? 'shutdown' : 'sudo';

  // Use only the dedicated sudo password. Reusing the SSH password would widen the blast
  // radius of a leaked login credential; without it, rely on passwordless sudo (`-n`).
  const sudoPassword = isWindows ? undefined : (machine.sudoPassword ?? undefined);
  const args = isWindows
    ? ['/r', '/t', '0', '/f']
    : sudoPassword
      ? ['-S', 'shutdown', '-r', 'now']
      : ['-n', 'shutdown', '-r', 'now'];

  const result = await runRemote(machine, workdir, command, args, {
    timeoutMs: RESTART_TIMEOUT_MS,
    stdin: sudoPassword ? `${sudoPassword}\n` : undefined,
  });

  if (result.error) {
    return { ok: false, message: result.error };
  }
  if (result.code !== 0) {
    return {
      ok: false,
      message: result.stderr.trim() || `Restart command exited with code ${result.code}`,
    };
  }

  return { ok: true, message: `Restart requested on ${machine.name}` };
}
