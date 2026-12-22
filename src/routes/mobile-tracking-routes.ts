import type { FastifyPluginAsync } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type pg from 'pg';
import type { ReadPrivateLive } from '../tracking/adaptive-mobile-projection.js';
import { Type } from 'typebox';

import { ApiError } from '../lib/api-error.js';
import { OpenApiTags } from '../openapi.js';
import { ErrorSchema } from '../schemas/common.js';
import { MobileTrackingReadService } from '../tracking/mobile-tracking-read-service.js';

const uuid = Type.String({ format: 'uuid' });
const timestamp = Type.String({ format: 'date-time' });
const noExtras = { additionalProperties: false };
const response = {
  200: Type.Object({
    schemaVersion: Type.Literal(1),
    scope: Type.Object({ kind: Type.Union([Type.Literal('route-direction'), Type.Literal('fleet-group')]),
      id: uuid }, noExtras),
    snapshotAt: timestamp,
    availability: Type.Union([Type.Literal('AVAILABLE'), Type.Literal('UNAVAILABLE')]),
    vehicles: Type.Array(Type.Object({
      jeepneyId: uuid,
      directionId: Type.Union([uuid, Type.Null()]),
      routeCompliance: Type.Union([Type.Literal('ON_ROUTE'), Type.Literal('OFF_ROUTE'), Type.Literal('UNKNOWN')]),
      availableUntil: timestamp,
      position: Type.Object({ latitude: Type.Number(), longitude: Type.Number(),
        heading: Type.Number(), fixTime: timestamp }, noExtras),
    }, noExtras)),
  }, noExtras),
  401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema, 422: ErrorSchema,
};

export const mobileTrackingRoutes: FastifyPluginAsync<{ pool: Pick<pg.Pool, 'query'>; readLive?: ReadPrivateLive }> = async (
  instance, { pool, readLive },
) => {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  const read = new MobileTrackingReadService(pool, readLive);
  const tags = [OpenApiTags.liveTracking];
  const security = [{ bearerAuth: [] }];
  app.addHook('onSend', async (_request, reply) => { reply.header('cache-control', 'no-store'); });

  app.get('/route-directions/:directionId/vehicles', {
    preHandler: app.requireRoles('COMMUTER'),
    schema: { tags, security, operationId: 'getCommuterDirectionSnapshot',
      summary: 'Current public-service vehicle positions for one active direction',
      description: 'Commuter-only fresh on-corridor positions for the selected active transit direction. No position history is returned.',
      params: Type.Object({ directionId: uuid }, noExtras), response },
  }, (request) => read.direction(request.params.directionId));

  app.get('/groups/:groupId/vehicles', {
    preHandler: app.requireRoles('OPERATOR', 'DRIVER'),
    schema: { tags, security, operationId: 'getFleetGroupTrackingSnapshot',
      summary: 'Current positions for an owned fleet group or explicit driver membership',
      description: 'Requires current active ownership or driver membership in the selected group. Foreign groups and missing groups both return 404.',
      params: Type.Object({ groupId: uuid }, noExtras), response },
  }, (request) => {
    if (request.currentUser === null) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication required');
    return read.group(request.params.groupId, request.currentUser);
  });
};
