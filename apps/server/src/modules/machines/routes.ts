import { machineInputSchema, machinePatchSchema } from '@nd/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../../lib/errors.js';
import { restartMachine } from './actions.js';
import {
  countMachineReferences,
  createMachine,
  deleteMachine,
  getMachineById,
  getMachineByName,
  getMachineRowById,
  listMachines,
  updateMachine,
} from './repository.js';

export async function machinesRoutes(app: FastifyInstance): Promise<void> {
  app.get('/machines', async () => listMachines(app.db));

  app.get('/machines/:id', async (request) => {
    const { id } = request.params as { id: string };
    const machine = getMachineById(app.db, id);
    if (!machine) {
      throw new HttpError(404, 'NOT_FOUND', 'Machine not found');
    }
    return machine;
  });

  app.post('/machines', async (request, reply) => {
    const input = machineInputSchema.parse(request.body);

    if (getMachineByName(app.db, input.name)) {
      throw new HttpError(409, 'NAME_TAKEN', `Machine "${input.name}" already exists`);
    }

    return reply.code(201).send(createMachine(app.db, input));
  });

  app.patch('/machines/:id', async (request) => {
    const { id } = request.params as { id: string };
    const patch = machinePatchSchema.parse(request.body);

    const current = getMachineById(app.db, id);
    const row = getMachineRowById(app.db, id);
    if (!current || !row) {
      throw new HttpError(404, 'NOT_FOUND', 'Machine not found');
    }

    if (patch.name && patch.name !== current.name && getMachineByName(app.db, patch.name)) {
      throw new HttpError(409, 'NAME_TAKEN', `Machine "${patch.name}" already exists`);
    }

    const authType = patch.authType ?? current.authType;
    const merged = machineInputSchema.parse({
      name: patch.name ?? current.name,
      description: patch.description ?? current.description,
      localIp: patch.localIp ?? current.localIp,
      username: patch.username ?? current.username,
      sshPort: patch.sshPort ?? current.sshPort,
      os: patch.os ?? current.os,
      authType,
      password:
        authType === 'password' ? (patch.password !== undefined ? patch.password : row.password) : null,
      privateKey:
        authType === 'key' ? (patch.privateKey !== undefined ? patch.privateKey : row.privateKey) : null,
      sudoPassword:
        patch.sudoPassword !== undefined ? patch.sudoPassword : row.sudoPassword,
      labels: patch.labels ?? current.labels,
      showOnDashboard: patch.showOnDashboard ?? current.showOnDashboard,
      metrics: patch.metrics ?? current.metrics,
    });

    return updateMachine(app.db, current, merged);
  });

  app.post('/machines/:id/restart', async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = getMachineRowById(app.db, id);
    if (!row) {
      throw new HttpError(404, 'NOT_FOUND', 'Machine not found');
    }

    const result = await restartMachine(row);
    if (!result.ok) {
      throw new HttpError(502, 'RESTART_FAILED', result.message);
    }
    return reply.code(202).send(result);
  });

  app.delete('/machines/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getMachineById(app.db, id)) {
      throw new HttpError(404, 'NOT_FOUND', 'Machine not found');
    }

    const used = countMachineReferences(app.db, id);
    if (used > 0) {
      throw new HttpError(
        409,
        'MACHINE_IN_USE',
        `Cannot delete a machine referenced by ${used} stack(s) or service(s)`,
      );
    }

    deleteMachine(app.db, id);
    return reply.code(204).send();
  });
}
