import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyPluginAsync } from 'fastify';
import { Type } from 'typebox';

import { ApiError } from '../lib/api-error.js';
import { OpenApiTags } from '../openapi.js';
import { ErrorSchema } from '../schemas/common.js';
import type { AdminGeofenceService } from '../services/admin-geofence-service.js';

const coordinate = Type.Tuple([
  Type.Number({ minimum: -180, maximum: 180 }),
  Type.Number({ minimum: -90, maximum: 90 }),
]);
const name = Type.String({ minLength: 1, maxLength: 120 });
// The service checks extra shape fields; Fastify's AJV can otherwise strip valid Polygon fields while
// evaluating the first branch of the union.
const shape = Type.Union([
  Type.Object({ type: Type.Literal('Circle'), center: coordinate, radiusMeters: Type.Integer({ minimum: 1, maximum: 100000 }) }),
  Type.Object({ type: Type.Literal('Polygon'), coordinates: Type.Tuple([Type.Array(coordinate, { minItems: 4, maxItems: 500 })]) }),
]);
const uuid = Type.String({ format: 'uuid' });
const params = Type.Object({ id: uuid });
const dateTime = Type.String({ format: 'date-time' });
const geofence = Type.Object({ id: uuid, name, shape, createdAt: dateTime, updatedAt: dateTime,
  archivedAt: Type.Union([dateTime, Type.Null()]) });
const row = Type.Object({ geofence });
const errors = { 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema, 409: ErrorSchema };
const metadata = { tags: [OpenApiTags.compliance], security: [{ bearerAuth: [] }] };

function actorId(actor: { id: string } | null): string {
  if (actor === null) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication is required');
  return actor.id;
}

// Register under /api. This module does not expose Traccar connections or alter route compliance.
export const adminGeofenceRoutes: FastifyPluginAsync<{ service: AdminGeofenceService }> = async (instance, { service }) => {
  const fastify = instance.withTypeProvider<TypeBoxTypeProvider>();
  const preHandler = fastify.requireRoles('ADMIN');
  fastify.get('/admin/geofences', {
    preHandler,
    schema: { ...metadata, operationId: 'listAdminGeofences', summary: 'List bounded Admin geofences', description: 'Lists active or archived Admin geofences with bounded pagination.',
      querystring: Type.Object({
        scope: Type.Optional(Type.Union([Type.Literal('active'), Type.Literal('all')])),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
        offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 100000 })),
      }, { additionalProperties: false }),
      response: { 200: Type.Object({ geofences: Type.Array(geofence), hasMore: Type.Boolean() }), ...errors } },
  }, ({ query }) => service.list(query.scope === 'all', query.limit ?? 50, query.offset ?? 0));

  fastify.get('/admin/geofences/:id', {
    preHandler,
    schema: { ...metadata, operationId: 'getAdminGeofence', summary: 'Read an Admin geofence', description: 'Returns an existing Admin-managed circle or polygon.',
      params, response: { 200: row, ...errors } },
  }, async ({ params: p }) => ({ geofence: await service.get(p.id) }));

  fastify.post('/admin/geofences', {
    preHandler,
    schema: { ...metadata, operationId: 'createAdminGeofence', summary: 'Create an Admin geofence', description: 'Stores an audited circle or validated polygon independently of route corridors.',
      body: Type.Object({ name, shape }, { additionalProperties: false }), response: { 201: row, ...errors } },
  }, async (request, reply) => {
    const geofence = await service.create(actorId(request.currentUser), request.body);
    return reply.code(201).send({ geofence });
  });

  fastify.patch('/admin/geofences/:id', {
    preHandler,
    schema: { ...metadata, operationId: 'updateAdminGeofence', summary: 'Edit an Admin geofence', description: 'Edits the name or geometry of an active geofence.',
      params, body: Type.Object({ name: Type.Optional(name), shape: Type.Optional(shape) },
        { additionalProperties: false, minProperties: 1 }), response: { 200: row, ...errors } },
  }, async (request) => ({ geofence: await service.update(actorId(request.currentUser), request.params.id, request.body) }));

  fastify.delete('/admin/geofences/:id', {
    preHandler,
    schema: { ...metadata, operationId: 'archiveAdminGeofence', summary: 'Archive an Admin geofence', description: 'Safely retires a geofence without removing its audit trail.',
      params, response: { 204: Type.Null(), ...errors } },
  }, async (request, reply) => {
    await service.archive(actorId(request.currentUser), request.params.id);
    return reply.code(204).send(null);
  });
};
