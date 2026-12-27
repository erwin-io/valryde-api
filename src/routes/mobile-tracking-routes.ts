import type { FastifyPluginAsync } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type pg from 'pg';
import type { ReadPrivateLive } from '../tracking/adaptive-mobile-projection.js';
import { Type, type TSchema } from 'typebox';

import { ApiError } from '../lib/api-error.js';
import { OpenApiTags } from '../openapi.js';
import { ErrorSchema } from '../schemas/common.js';
import { AdminTrackingReadService } from '../tracking/admin-tracking-read-service.js';
import { MobileTrackingReadService } from '../tracking/mobile-tracking-read-service.js';

const uuid = Type.String({ format: 'uuid' });
const timestamp = Type.String({ format: 'date-time' });
const noExtras = { additionalProperties: false };
const commonVehicle = {
  jeepneyId: uuid,
  routeId: Type.Union([uuid, Type.Null()]),
  directionId: Type.Union([uuid, Type.Null()]),
  routeCompliance: Type.Union([Type.Literal('ON_ROUTE'), Type.Literal('OFF_ROUTE'), Type.Literal('UNKNOWN')]),
  availableUntil: timestamp,
  position: Type.Object({ latitude: Type.Number(), longitude: Type.Number(),
    heading: Type.Number(), fixTime: timestamp }, noExtras),
};
const commuterVehicle = Type.Object({
  ...commonVehicle,
  plateNo: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
  colorHex: Type.Optional(Type.String({ pattern: '^#[0-9A-Fa-f]{6}$' })),
}, noExtras);
const routeVehicle = Type.Object({
  ...commonVehicle,
  plateNo: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
  colorHex: Type.Optional(Type.String({ pattern: '^#[0-9A-Fa-f]{6}$' })),
  position: Type.Object({ latitude: Type.Number(), longitude: Type.Number(), heading: Type.Number(),
    fixTime: timestamp, speedKph: Type.Optional(Type.Number({ minimum: 0, maximum: 300 })) }, noExtras),
}, noExtras);
const fleetVehicle = Type.Object(commonVehicle, noExtras);
const response = <T extends TSchema>(vehicle: T) => ({
  200: Type.Object({
    schemaVersion: Type.Literal(1),
    scope: Type.Object({ kind: Type.Union([Type.Literal('route-direction'), Type.Literal('route'), Type.Literal('fleet-group')]),
      id: uuid }, noExtras),
    snapshotAt: timestamp,
    availability: Type.Union([Type.Literal('AVAILABLE'), Type.Literal('UNAVAILABLE')]),
    vehicles: Type.Array(vehicle),
  }, noExtras),
  401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema, 422: ErrorSchema,
});

export const mobileTrackingRoutes: FastifyPluginAsync<{ pool: Pick<pg.Pool, 'query'>; readLive?: ReadPrivateLive }> = async (
  instance, { pool, readLive },
) => {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  const read = new MobileTrackingReadService(pool, readLive);
  const tags = [OpenApiTags.liveTracking];
  const security = [{ bearerAuth: [] }];
  app.addHook('onSend', async (_request, reply) => { reply.header('cache-control', 'no-store'); });

  const operator = new AdminTrackingReadService(pool, readLive);
  app.get('/operator/vehicles', {
    preHandler: app.requireRoles('OPERATOR'),
    schema: { tags, security, operationId: 'getOperatorFleetTrackingSnapshot',
      summary: 'Tracking and assignment snapshot for the signed-in operator’s fleet',
      description: 'Includes only this operator’s registered fleet, current owned group membership and effective assignment, with nullable tracking and no provider or account identifiers.',
      querystring: Type.Object({}, noExtras),
      response: { 200: Type.Object({ schemaVersion: Type.Literal(1), complete: Type.Literal(true), snapshotAt: timestamp,
        vehicles: Type.Array(Type.Object({
          ...commonVehicle, plateNo: Type.String(), colorHex: Type.String(), assignedRouteId: Type.Union([uuid, Type.Null()]),
          groupIds: Type.Array(uuid), trackerStatus: Type.Union([Type.Literal('ONLINE'), Type.Literal('OFFLINE'), Type.Literal('UNKNOWN')]),
          motionStatus: Type.Union([Type.Literal('MOVING'), Type.Literal('STOPPED'), Type.Literal('UNKNOWN')]),
          locationStatus: Type.Union([Type.Literal('CURRENT'), Type.Literal('LAST_KNOWN'), Type.Literal('NONE')]),
          availableUntil: Type.Union([timestamp, Type.Null()]),
          position: Type.Union([Type.Object({ latitude: Type.Number(), longitude: Type.Number(), heading: Type.Number(),
            speedKph: Type.Number(), fixTime: timestamp }, noExtras), Type.Null()]),
        }, noExtras)) }, noExtras), 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 422: ErrorSchema } },
  }, request => {
    if (request.currentUser === null) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication required');
    return operator.operatorVehicles(request.currentUser.id);
  });

  app.get('/route-directions/:directionId/vehicles', {
    preHandler: app.requireRoles('COMMUTER'),
    schema: { tags, security, operationId: 'getCommuterDirectionSnapshot',
      summary: 'Current public-service vehicle positions for one active direction',
      description: 'Commuter-only fresh on-corridor positions and registered public plate/color for the selected active transit direction. No position history or private identity is returned.',
      params: Type.Object({ directionId: uuid }, noExtras), response: response(commuterVehicle) },
  }, (request) => read.direction(request.params.directionId));

  app.get('/routes/:routeId/vehicles', {
    preHandler: app.requireRoles('COMMUTER'),
    schema: { tags, security, operationId: 'getCommuterRouteSnapshot',
      summary: 'Current public-service vehicle positions on an active route',
      description: 'Fresh route-assigned on-corridor vehicles across active directions. Unresolved direction is returned as null with UNKNOWN compliance, only on positive corridor evidence.',
      params: Type.Object({ routeId: uuid }, noExtras), response: response(routeVehicle) },
  }, request => read.route(request.params.routeId));

  app.get('/me/vehicle', {
    preHandler: app.requireRoles('DRIVER'),
    schema: { tags, security, operationId: 'getDriverOwnTrackingSnapshot',
      summary: 'Current position of the driver’s own assigned vehicle',
      description: 'Uses only the signed-in active driver’s assignment, independent of fleet group membership. No caller-provided vehicle or operator ID is accepted.',
      querystring: Type.Object({}, noExtras),
      response: { ...response(fleetVehicle), 200: Type.Object({
        schemaVersion: Type.Literal(1), scope: Type.Object({ kind: Type.Literal('driver-self'), id: uuid }, noExtras),
        snapshotAt: timestamp, availability: Type.Union([Type.Literal('AVAILABLE'), Type.Literal('UNAVAILABLE')]),
        vehicles: Type.Array(fleetVehicle, { maxItems: 1 }),
      }, noExtras) } },
  }, request => {
    if (request.currentUser === null) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication required');
    return read.driverVehicle(request.currentUser.id);
  });

  app.get('/groups/:groupId/vehicles', {
    preHandler: app.requireRoles('OPERATOR', 'DRIVER'),
    schema: { tags, security, operationId: 'getFleetGroupTrackingSnapshot',
      summary: 'Current positions for an owned fleet group or explicit driver membership',
      description: 'Requires current active ownership or driver membership in the selected group. Foreign groups and missing groups both return 404.',
      params: Type.Object({ groupId: uuid }, noExtras), response: response(fleetVehicle) },
  }, (request) => {
    if (request.currentUser === null) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication required');
    return read.group(request.params.groupId, request.currentUser);
  });
};
