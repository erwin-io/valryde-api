import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyPluginAsync } from 'fastify';
import { Type } from 'typebox';

import { ApiError } from '../lib/api-error.js';
import { OpenApiTags } from '../openapi.js';
import { ErrorSchema } from '../schemas/common.js';
import type { TrackingHistoryService } from '../tracking/tracking-history-service.js';
import { TraccarError, validateHistoryRange } from '../tracking/traccar-client.js';

const timestamp = Type.String({ format: 'date-time', maxLength: 35 });
const point = Type.Object({
  jeepneyId: Type.String({ format: 'uuid' }),
  latitude: Type.Number({ minimum: -90, maximum: 90 }),
  longitude: Type.Number({ minimum: -180, maximum: 180 }),
  fixTime: timestamp, deviceTime: timestamp, serverTime: timestamp,
  speedKph: Type.Number(), heading: Type.Number(),
});
const maxWindowMs = 24 * 60 * 60 * 1000;

// Register under /api. Only the Admin surface receives this bounded position-history contract.
export const adminTrackingHistoryRoutes: FastifyPluginAsync<{
  service: Pick<TrackingHistoryService, 'history'> | undefined;
}> = async (instance, { service }) => {
  const fastify = instance.withTypeProvider<TypeBoxTypeProvider>();
  fastify.get('/admin/tracking/jeepneys/:jeepneyId/history', {
    preHandler: fastify.requireRoles('ADMIN'),
    schema: {
      tags: [OpenApiTags.trackingHistory], operationId: 'getAdminJeepneyPositionHistory',
      summary: 'Read sampled GPS position history for one jeepney',
      description: 'ADMIN only. Retained genuine Bridge checkpoints (up to one per UTC minute). At most 24 hours per request. Empty is distinct from unavailable history.',
      security: [{ bearerAuth: [] }],
      params: Type.Object({ jeepneyId: Type.String({ format: 'uuid' }) }),
      querystring: Type.Object({
        from: timestamp,
        to: timestamp,
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 250 })),
        offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 12000 })),
      }, { additionalProperties: false }),
      response: {
        200: Type.Object({ positions: Type.Array(point), nextOffset: Type.Union([Type.Integer(), Type.Null()]) }),
        400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema, 503: ErrorSchema,
      },
    },
  }, async (request, reply) => {
    const actor = request.currentUser;
    if (actor === null) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication is required');
    reply.header('Cache-Control', 'no-store');
    const { from, to, limit = 100, offset = 0 } = request.query;
    try { validateHistoryRange({ from, to }); } catch {
      throw new ApiError(400, 'VALIDATION_ERROR', 'An ordered ISO time range is required');
    }
    if (Date.parse(to) - Date.parse(from) > maxWindowMs) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Request at most 24 hours of GPS history');
    }
    const unavailable = () => reply.code(503).send({
      error: { code: 'TRACKING_HISTORY_UNAVAILABLE', message: 'GPS history is unavailable for this request',
        requestId: request.id },
    });
    if (service === undefined) return unavailable();
    try {
      const positions = await service.history(actor, request.params.jeepneyId, { from, to });
      return {
        positions: positions.slice(offset, offset + limit),
        nextOffset: offset + limit < positions.length ? offset + limit : null,
      };
    } catch (error) {
      if (error instanceof TraccarError) return unavailable();
      throw error;
    }
  });
};
