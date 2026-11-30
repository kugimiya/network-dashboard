import { serviceInputSchema, servicePatchSchema } from '@nd/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../../lib/errors.js';
import { getMachineById } from '../machines/repository.js';
import { getComposeStackById } from '../stacks/repository.js';
import {
  createService,
  deleteService,
  getServiceById,
  getServiceBySlug,
  listServices,
  updateService,
} from './repository.js';

export async function servicesRoutes(app: FastifyInstance): Promise<void> {
  app.get('/services', async () => listServices(app.db));

  app.get('/services/:id', async (request) => {
    const { id } = request.params as { id: string };
    const service = getServiceById(app.db, id);
    if (!service) {
      throw new HttpError(404, 'NOT_FOUND', 'Service not found');
    }
    return service;
  });

  app.post('/services', async (request, reply) => {
    const input = serviceInputSchema.parse(request.body);

    if (input.kind === 'docker_compose' && !getComposeStackById(app.db, input.composeStackId)) {
      throw new HttpError(400, 'STACK_NOT_FOUND', 'Referenced compose stack does not exist');
    }
    if (input.kind === 'command' && input.machineId && !getMachineById(app.db, input.machineId)) {
      throw new HttpError(400, 'MACHINE_NOT_FOUND', 'Referenced machine does not exist');
    }

    if (getServiceBySlug(app.db, input.slug)) {
      throw new HttpError(409, 'SLUG_TAKEN', `Slug "${input.slug}" is already in use`);
    }

    return reply.code(201).send(createService(app.db, input));
  });

  app.patch('/services/:id', async (request) => {
    const { id } = request.params as { id: string };
    const patch = servicePatchSchema.parse(request.body);

    const current = getServiceById(app.db, id);
    if (!current) {
      throw new HttpError(404, 'NOT_FOUND', 'Service not found');
    }

    if (patch.composeStackId && !getComposeStackById(app.db, patch.composeStackId)) {
      throw new HttpError(400, 'STACK_NOT_FOUND', 'Referenced compose stack does not exist');
    }
    if (patch.machineId && !getMachineById(app.db, patch.machineId)) {
      throw new HttpError(400, 'MACHINE_NOT_FOUND', 'Referenced machine does not exist');
    }

    if (patch.slug && patch.slug !== current.slug && getServiceBySlug(app.db, patch.slug)) {
      throw new HttpError(409, 'SLUG_TAKEN', `Slug "${patch.slug}" is already in use`);
    }

    return updateService(app.db, current, patch);
  });

  app.delete('/services/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getServiceById(app.db, id)) {
      throw new HttpError(404, 'NOT_FOUND', 'Service not found');
    }

    // Stop anything this service started before removing its runtime and row.
    app.processManager.forget(id);
    deleteService(app.db, id);

    return reply.code(204).send();
  });
}
