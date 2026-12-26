import type { FastifyPluginAsync } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import type pg from 'pg';
import type { ReadPrivateLive } from '../tracking/adaptive-mobile-projection.js';

import { OpenApiTags } from '../openapi.js';
import { ErrorSchema } from '../schemas/common.js';
import { AdminTrackingReadService } from '../tracking/admin-tracking-read-service.js';

const uuid = Type.String({ format: 'uuid' });
const dateTime = Type.String({ format: 'date-time' });
const nullableUuid = Type.Union([uuid, Type.Null()]);
const count = Type.Integer({ minimum: 0 });
const revision = Type.String({ pattern: '^[1-9][0-9]*$' });
const tracker = Type.Union([Type.Literal('ONLINE'), Type.Literal('OFFLINE'), Type.Literal('UNKNOWN')]);
const motion = Type.Union([Type.Literal('MOVING'), Type.Literal('STOPPED'), Type.Literal('UNKNOWN')]);
const compliance = Type.Union([Type.Literal('ON_ROUTE'), Type.Literal('OFF_ROUTE'), Type.Literal('UNKNOWN')]);
const location = Type.Union([Type.Literal('CURRENT'), Type.Literal('LAST_KNOWN'), Type.Literal('NONE')]);
const position = Type.Object({
  latitude: Type.Number({ minimum: -90, maximum: 90 }),
  longitude: Type.Number({ minimum: -180, maximum: 180 }),
  speedKph: Type.Number({ minimum: 0, maximum: 300 }),
  heading: Type.Number({ minimum: 0, exclusiveMaximum: 360 }),
  fixTime: dateTime,
}, { additionalProperties: false });
const vehicle = Type.Object({
  jeepneyId: uuid,
  plateNo: Type.String(),
  physicalColorHex: Type.String({ pattern: '^#[0-9A-Fa-f]{6}$' }),
  operatorId: nullableUuid,
  routeId: nullableUuid,
  directionId: nullableUuid,
  stateRevision: Type.Union([revision, Type.Null()]),
  trackerStatus: tracker,
  motionStatus: motion,
  locationStatus: location,
  routeCompliance: compliance,
  deviationDistanceM: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
  availableUntil: Type.Union([dateTime, Type.Null()]),
  position: Type.Union([position, Type.Null()]),
}, { additionalProperties: false });
const filters = {
  operatorId: Type.Optional(uuid),
  routeId: Type.Optional(uuid),
  directionId: Type.Optional(uuid),
};
const event = Type.Object({
  id: uuid,
  jeepneyId: uuid,
  routeId: uuid,
  directionId: nullableUuid,
  type: Type.Union([Type.Literal('ROUTE_DEVIATION'), Type.Literal('ROUTE_REENTRY')]),
  stateRevision: revision,
  fixTime: dateTime,
  distanceM: Type.Number({ minimum: 0 }),
  corridorM: Type.Integer({ minimum: 1, maximum: 5_000 }),
}, { additionalProperties: false });

export const adminTrackingRoutes: FastifyPluginAsync<{ pool: Pick<pg.Pool, 'query'>; readLive?: ReadPrivateLive }> = async (
  instance, { pool, readLive },
) => {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  const read = new AdminTrackingReadService(pool, readLive);
  const preHandler = app.requireRoles('ADMIN');
  const security = [{ bearerAuth: [] }];
  const tags = [OpenApiTags.liveTracking];
  app.addHook('onSend', async (_request, reply) => { reply.header('cache-control', 'no-store'); });

  app.get('/vehicles', { preHandler, schema: {
    tags, security, operationId: 'listAdminTrackingVehicles', summary: 'Authorized fleet tracking snapshot', description: 'Returns a bounded, complete Admin-only snapshot of registered vehicles and current availability.',
    querystring: Type.Object(filters, { additionalProperties: false }),
    response: { 200: Type.Object({
      schemaVersion: Type.Literal(1), snapshotAt: dateTime, complete: Type.Literal(true),
      summary: Type.Object({ total: count, online: count, offline: count, unknown: count,
        current: count, offRoute: count }, { additionalProperties: false }),
      vehicles: Type.Array(vehicle),
    }, { additionalProperties: false }), 401: ErrorSchema, 403: ErrorSchema, 422: ErrorSchema },
  } }, (request) => read.vehicles(request.query));

  app.get('/vehicles/:jeepneyId', { preHandler, schema: {
    tags, security, operationId: 'getAdminTrackingVehicle', summary: 'Authorized tracking snapshot for one jeepney', description: 'Returns the current or explicitly last-known position for one registered jeepney.',
    params: Type.Object({ jeepneyId: uuid }, { additionalProperties: false }),
    response: { 200: Type.Object({ snapshotAt: dateTime, vehicle }, { additionalProperties: false }),
      401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema },
  } }, (request) => read.vehicle(request.params.jeepneyId));

  app.get('/compliance-events', { preHandler, schema: {
    tags, security, operationId: 'listAdminComplianceEvents', summary: 'Authorized deviation and re-entry history', description: 'Returns a bounded date range of normalized deviation and re-entry events.',
    querystring: Type.Object({
      ...filters, jeepneyId: Type.Optional(uuid), from: dateTime, to: dateTime,
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000 })),
    }, { additionalProperties: false }),
    response: { 200: Type.Object({
      events: Type.Array(event), nextOffset: Type.Union([count, Type.Null()]),
    }, { additionalProperties: false }), 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema },
  } }, (request) => read.events(request.query));
};
