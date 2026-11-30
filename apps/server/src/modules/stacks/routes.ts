import { composeStackInputSchema, composeStackPatchSchema } from '@nd/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../../lib/errors.js';
import { getMachineById } from '../machines/repository.js';
import {
  countStackServices,
  createComposeStack,
  deleteComposeStack,
  getComposeStackById,
  getComposeStackBySlug,
  listComposeStacks,
  updateComposeStack,
} from './repository.js';

export async function stacksRoutes(app: FastifyInstance): Promise<void> {
  app.get('/stacks', async () => listComposeStacks(app.db));

  app.get('/stacks/:id', async (request) => {
    const { id } = request.params as { id: string };
    const stack = getComposeStackById(app.db, id);
    if (!stack) {
      throw new HttpError(404, 'NOT_FOUND', 'Compose stack not found');
    }
    return stack;
  });

  app.post('/stacks', async (request, reply) => {
    const input = composeStackInputSchema.parse(request.body);

    if (input.machineId && !getMachineById(app.db, input.machineId)) {
      throw new HttpError(400, 'MACHINE_NOT_FOUND', 'Referenced machine does not exist');
    }

    if (getComposeStackBySlug(app.db, input.slug)) {
      throw new HttpError(409, 'SLUG_TAKEN', `Slug "${input.slug}" is already in use`);
    }

    return reply.code(201).send(createComposeStack(app.db, input));
  });

  app.patch('/stacks/:id', async (request) => {
    const { id } = request.params as { id: string };
    const patch = composeStackPatchSchema.parse(request.body);

    const current = getComposeStackById(app.db, id);
    if (!current) {
      throw new HttpError(404, 'NOT_FOUND', 'Compose stack not found');
    }

    if (patch.slug && patch.slug !== current.slug && getComposeStackBySlug(app.db, patch.slug)) {
      throw new HttpError(409, 'SLUG_TAKEN', `Slug "${patch.slug}" is already in use`);
    }

    if (patch.machineId && !getMachineById(app.db, patch.machineId)) {
      throw new HttpError(400, 'MACHINE_NOT_FOUND', 'Referenced machine does not exist');
    }

    return updateComposeStack(app.db, current, patch);
  });

  app.delete('/stacks/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getComposeStackById(app.db, id)) {
      throw new HttpError(404, 'NOT_FOUND', 'Compose stack not found');
    }

    const used = countStackServices(app.db, id);
    if (used > 0) {
      throw new HttpError(
        409,
        'STACK_IN_USE',
        `Cannot delete a stack that ${used} service${used === 1 ? ' is' : 's are'} created from`,
      );
    }

    deleteComposeStack(app.db, id);
    return reply.code(204).send();
  });
}
