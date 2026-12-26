import type { FastifyPluginAsync } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';

import type { User } from '../domain/identity.js';
import {
  serializeEffectiveRoute,
  serializeRouteDirection,
  serializeTransitRoute,
  serializeVehicleRouteAssignment,
} from '../domain/transit.js';
import { ApiError } from '../lib/api-error.js';
import { OpenApiTags } from '../openapi.js';
import { ErrorSchema } from '../schemas/common.js';
import type { TransitService } from '../services/transit-service.js';

export interface TransitRoutesOptions {
  transitService: TransitService;
}

const Uuid = Type.String({ format: 'uuid' });
const DateTime = Type.String({ format: 'date-time' });
const NullableString = Type.Union([Type.String(), Type.Null()]);
const ColorHex = Type.String({ pattern: '^#[0-9A-Fa-f]{6}$', examples: ['#43A047'] });
const RecordStatusSchema = Type.Union([
  Type.Literal('DRAFT'),
  Type.Literal('ACTIVE'),
  Type.Literal('INACTIVE'),
  Type.Literal('ARCHIVED'),
]);
const GeometrySchema = Type.Object(
  {
    type: Type.Literal('LineString'),
    coordinates: Type.Array(Type.Tuple([Type.Number(), Type.Number()]), {
      minItems: 2,
      maxItems: 10000,
      examples: [[[123.86, 10.26], [123.90, 10.30]]],
    }),
  },
  { additionalProperties: false },
);
const DirectionSchema = Type.Object({
  id: Uuid,
  routeId: Uuid,
  directionLabel: Type.String(),
  originName: Type.String(),
  destinationName: Type.String(),
  geometry: GeometrySchema,
  corridorM: Type.Integer(),
  status: RecordStatusSchema,
  createdAt: DateTime,
  updatedAt: DateTime,
});
const RouteFields = {
  id: Uuid,
  routeCode: Type.String(),
  publicName: Type.String(),
  description: NullableString,
  routeColorHex: ColorHex,
  status: RecordStatusSchema,
  createdAt: DateTime,
  updatedAt: DateTime,
};
const RouteSchema = Type.Object(RouteFields);
const RouteWithDirectionsSchema = Type.Object({
  ...RouteFields,
  directions: Type.Array(DirectionSchema),
});
const AssignmentSchema = Type.Object({
  id: Uuid,
  jeepneyId: Type.Union([Uuid, Type.Null()]),
  groupId: Type.Union([Uuid, Type.Null()]),
  routeId: Uuid,
  routeDirectionId: Type.Union([Uuid, Type.Null()]),
  assignedByUserId: Uuid,
  activeFrom: DateTime,
  activeTo: Type.Union([DateTime, Type.Null()]),
});
const EffectiveRouteSchema = Type.Object({
  source: Type.Union([Type.Literal('DIRECT'), Type.Literal('GROUP')]),
  assignmentId: Uuid,
  groupId: Type.Union([Uuid, Type.Null()]),
  activeFrom: DateTime,
  routeId: Uuid,
  route: RouteSchema,
  directions: Type.Array(DirectionSchema),
  direction: Type.Union([DirectionSchema, Type.Null()]),
});
const AffectedJeepneySchema = Type.Object({
  jeepneyId: Uuid,
  plateNo: Type.String(),
  source: Type.Union([Type.Literal('DIRECT'), Type.Literal('GROUP')]),
  assignmentId: Uuid,
  groupId: Type.Union([Uuid, Type.Null()]),
});
const PaginationSchema = Type.Object({
  page: Type.Integer({ minimum: 1 }),
  pageSize: Type.Integer({ minimum: 1 }),
  total: Type.Integer({ minimum: 0 }),
  totalPages: Type.Integer({ minimum: 0 }),
});

// Philippines envelope (G6 proposal §2); keep in step with philippinesBounds in geocoder-service.
const Latitude = Type.Number({ minimum: 4.0, maximum: 21.5, examples: [10.3157] });
const Longitude = Type.Number({ minimum: 116.0, maximum: 127.0, examples: [123.8854] });
const DirectRouteCandidateSchema = Type.Object({
  route: Type.Object({
    id: Uuid,
    routeCode: Type.String(),
    publicName: Type.String(),
    routeColorHex: ColorHex,
  }),
  direction: Type.Object({
    id: Uuid,
    directionLabel: Type.String(),
    originName: Type.String(),
    destinationName: Type.String(),
  }),
  originDistanceM: Type.Integer({ minimum: 0 }),
  destinationDistanceM: Type.Integer({ minimum: 0 }),
});

export const transitRoutes: FastifyPluginAsync<TransitRoutesOptions> = async (instance, options) => {
  const fastify = instance.withTypeProvider<TypeBoxTypeProvider>();

  fastify.get(
    '/transit-routes',
    {
      schema: {
        tags: [OpenApiTags.transit],
        operationId: 'listPublicTransitRoutes',
        summary: 'List active public transit routes',
        description: 'Public searchable, paginated endpoint returning only active routes and active directions with canonical Admin-owned GeoJSON geometry.',
        querystring: Type.Object(
          {
            q: Type.Optional(Type.String({ minLength: 1, maxLength: 160, examples: ['Colon'] })),
            page: Type.Optional(Type.Integer({ minimum: 1, default: 1 })),
            pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 20 })),
          },
          { additionalProperties: false },
        ),
        response: { 200: Type.Object({ routes: Type.Array(RouteWithDirectionsSchema), pagination: PaginationSchema }) },
      },
    },
    async (request) => {
      const page = request.query.page ?? 1;
      const pageSize = request.query.pageSize ?? 20;
      const result = await options.transitService.listPublicRoutes({
        ...(request.query.q === undefined ? {} : { q: request.query.q }),
        page,
        pageSize,
      });
      return {
      routes: result.routes.map((route) => ({
        ...serializeTransitRoute(route),
        directions: route.directions.map(serializeRouteDirection),
      })),
      pagination: { page, pageSize, total: result.total, totalPages: Math.ceil(result.total / pageSize) },
    };
    },
  );

  fastify.get(
    '/transit-routes/discover',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags: [OpenApiTags.placeSearch],
        operationId: 'discoverDirectTransitRoutes',
        summary: 'Find direct routes between two points',
        description:
          'Public. Returns active route directions passing within maxWalkM of both the origin and the destination, in travel order. Direct rides only: no transfers are planned. An empty list with directRouteFound=false means "No direct route found". Coordinates are not stored or logged.',
        querystring: Type.Object(
          {
            lat: Latitude,
            lng: Longitude,
            destinationLat: Latitude,
            destinationLng: Longitude,
            maxWalkM: Type.Optional(Type.Integer({ minimum: 50, maximum: 1000, default: 500 })),
            limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 5 })),
          },
          { additionalProperties: false },
        ),
        response: {
          200: Type.Object({
            candidates: Type.Array(DirectRouteCandidateSchema),
            directRouteFound: Type.Boolean(),
          }),
          400: ErrorSchema,
          429: ErrorSchema,
        },
      },
    },
    async (request) => {
      const query = request.query;
      const candidates = await options.transitService.discoverDirectRoutes({
        origin: { lat: query.lat, lng: query.lng },
        destination: { lat: query.destinationLat, lng: query.destinationLng },
        maxWalkM: query.maxWalkM ?? 500,
        limit: query.limit ?? 5,
      });
      return { candidates, directRouteFound: candidates.length > 0 };
    },
  );

  fastify.get(
    '/transit-routes/:routeId',
    {
      schema: {
        tags: [OpenApiTags.transit],
        operationId: 'getPublicTransitRoute',
        summary: 'Get active public transit route details',
        description: 'Returns one active route with its active directions and canonical Admin-owned GeoJSON geometry.',
        params: Type.Object({ routeId: Uuid }),
        response: { 200: Type.Object({ route: RouteWithDirectionsSchema }), 404: ErrorSchema },
      },
    },
    async (request) => {
      const route = await options.transitService.getPublicRoute(request.params.routeId);
      return {
        route: {
          ...serializeTransitRoute(route),
          directions: route.directions.map(serializeRouteDirection),
        },
      };
    },
  );

  fastify.get(
    '/admin/transit-routes',
    {
      preHandler: fastify.requireRoles('ADMIN'),
      schema: {
        tags: [OpenApiTags.transit],
        operationId: 'listTransitRoutesAsAdmin',
        summary: 'List all transit routes',
        description: 'ADMIN-only view including draft, inactive, and archived routes and directions.',
        security: [{ bearerAuth: [] }],
        response: {
          200: Type.Object({ routes: Type.Array(RouteWithDirectionsSchema) }),
          401: ErrorSchema,
          403: ErrorSchema,
        },
      },
    },
    async () => ({
      routes: (await options.transitService.listAdminRoutes()).map((route) => ({
        ...serializeTransitRoute(route),
        directions: route.directions.map(serializeRouteDirection),
      })),
    }),
  );

  fastify.post(
    '/admin/transit-routes',
    {
      preHandler: fastify.requireRoles('ADMIN'),
      schema: {
        tags: [OpenApiTags.transit],
        operationId: 'createTransitRoute',
        summary: 'Create a canonical transit route',
        description: 'ADMIN-only creation of route identity, public name, description, and display color.',
        security: [{ bearerAuth: [] }],
        body: Type.Object(
          {
            routeCode: Type.String({ minLength: 1, maxLength: 32, examples: ['10F'] }),
            publicName: Type.String({ minLength: 1, maxLength: 160, examples: ['Bulacao — Colon'] }),
            description: Type.Optional(Type.String({ maxLength: 2000 })),
            routeColorHex: ColorHex,
          },
          { additionalProperties: false },
        ),
        response: {
          201: Type.Object({ route: RouteSchema }),
          400: ErrorSchema,
          401: ErrorSchema,
          403: ErrorSchema,
          409: ErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const route = await options.transitService.createRoute(requireUser(request.currentUser), request.body);
      return reply.code(201).send({ route: serializeTransitRoute(route) });
    },
  );

  fastify.patch(
    '/admin/transit-routes/:routeId',
    {
      preHandler: fastify.requireRoles('ADMIN'),
      schema: {
        tags: [OpenApiTags.transit],
        operationId: 'updateTransitRoute',
        summary: 'Update a canonical transit route',
        description: 'ADMIN-only update of canonical route metadata and lifecycle status.',
        security: [{ bearerAuth: [] }],
        params: Type.Object({ routeId: Uuid }),
        body: Type.Object(
          {
            publicName: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
            description: Type.Optional(NullableString),
            routeColorHex: Type.Optional(ColorHex),
            status: Type.Optional(RecordStatusSchema),
          },
          { additionalProperties: false, minProperties: 1 },
        ),
        response: {
          200: Type.Object({ route: RouteSchema }),
          400: ErrorSchema,
          401: ErrorSchema,
          403: ErrorSchema,
          404: ErrorSchema,
          422: ErrorSchema,
          503: ErrorSchema,
        },
      },
    },
    async (request) => ({
      route: serializeTransitRoute(
        await options.transitService.updateRoute(
          requireUser(request.currentUser),
          request.params.routeId,
          request.body,
        ),
      ),
    }),
  );

  fastify.post(
    '/admin/transit-routes/:routeId/directions',
    {
      preHandler: fastify.requireRoles('ADMIN'),
      schema: {
        tags: [OpenApiTags.transit],
        operationId: 'createRouteDirection',
        summary: 'Create a route direction',
        description: 'Deprecated direct Admin write, returns PLAN_EDIT_REQUIRED; create directions in a draft operating plan.',
        security: [{ bearerAuth: [] }],
        params: Type.Object({ routeId: Uuid }),
        body: Type.Object(
          {
            directionLabel: Type.String({ minLength: 1, maxLength: 120 }),
            originName: Type.String({ minLength: 1, maxLength: 160 }),
            destinationName: Type.String({ minLength: 1, maxLength: 160 }),
            geometry: GeometrySchema,
            corridorM: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })),
          },
          { additionalProperties: false },
        ),
        response: {
          201: Type.Object({ direction: DirectionSchema }),
          400: ErrorSchema,
          401: ErrorSchema,
          403: ErrorSchema,
          404: ErrorSchema,
          409: ErrorSchema,
        },
      },
    },
    async () => { throw new ApiError(409, 'PLAN_EDIT_REQUIRED', 'Edit directions through a draft operating plan'); },
  );

  fastify.patch(
    '/admin/route-directions/:directionId',
    {
      preHandler: fastify.requireRoles('ADMIN'),
      schema: {
        tags: [OpenApiTags.transit],
        operationId: 'updateRouteDirection',
        summary: 'Update a route direction',
        description: 'Deprecated direct Admin write, returns PLAN_EDIT_REQUIRED; edit directions in a draft operating plan.',
        security: [{ bearerAuth: [] }],
        params: Type.Object({ directionId: Uuid }),
        body: Type.Object(
          {
            directionLabel: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
            originName: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
            destinationName: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
            geometry: Type.Optional(GeometrySchema),
            corridorM: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })),
            status: Type.Optional(RecordStatusSchema),
          },
          { additionalProperties: false, minProperties: 1 },
        ),
        response: {
          200: Type.Object({ direction: DirectionSchema }),
          400: ErrorSchema,
          401: ErrorSchema,
          403: ErrorSchema,
          404: ErrorSchema,
          409: ErrorSchema,
          422: ErrorSchema,
          503: ErrorSchema,
        },
      },
    },
    async () => { throw new ApiError(409, 'PLAN_EDIT_REQUIRED', 'Edit directions through a draft operating plan'); },
  );

  fastify.post(
    '/route-assignments',
    {
      preHandler: fastify.requireRoles('OPERATOR'),
      schema: {
        tags: [OpenApiTags.transit],
        operationId: 'assignTransitRoute',
        summary: 'Assign an active route',
        description: 'Initial assignment only for an owned jeepney or fleet group. A different currently assigned route requires an approved route-change request.',
        security: [{ bearerAuth: [] }],
        body: Type.Object(
          {
            routeId: Uuid,
            jeepneyId: Type.Optional(Uuid),
            groupId: Type.Optional(Uuid),
          },
          { additionalProperties: false },
        ),
        response: {
          201: Type.Object({ assignment: AssignmentSchema }),
          400: ErrorSchema,
          401: ErrorSchema,
          403: ErrorSchema,
          409: ErrorSchema,
          422: ErrorSchema,
          503: ErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const assignment = await options.transitService.assignRoute(
        requireUser(request.currentUser),
        request.body,
      );
      return reply.code(201).send({ assignment: serializeVehicleRouteAssignment(assignment) });
    },
  );

  fastify.get(
    '/route-assignments',
    {
      preHandler: fastify.requireRoles('OPERATOR', 'ADMIN'),
      schema: {
        tags: [OpenApiTags.transit],
        operationId: 'listRouteAssignments',
        summary: 'List authorized route assignments',
        description:
          'ADMIN can read all assignment history. OPERATOR results are restricted to owned jeepneys and fleet groups.',
        security: [{ bearerAuth: [] }],
        querystring: Type.Object(
          {
            routeId: Type.Optional(Uuid),
            jeepneyId: Type.Optional(Uuid),
            groupId: Type.Optional(Uuid),
            activeOnly: Type.Optional(Type.Boolean({ default: true })),
            page: Type.Optional(Type.Integer({ minimum: 1, default: 1 })),
            pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 20 })),
          },
          { additionalProperties: false },
        ),
        response: {
          200: Type.Object({ assignments: Type.Array(AssignmentSchema), pagination: PaginationSchema }),
          401: ErrorSchema,
          403: ErrorSchema,
        },
      },
    },
    async (request) => {
      const page = request.query.page ?? 1;
      const pageSize = request.query.pageSize ?? 20;
      const result = await options.transitService.listRouteAssignments(
        requireUser(request.currentUser),
        {
          ...(request.query.routeId === undefined
            ? {}
            : { routeId: request.query.routeId }),
          ...(request.query.jeepneyId === undefined ? {} : { jeepneyId: request.query.jeepneyId }),
          ...(request.query.groupId === undefined ? {} : { groupId: request.query.groupId }),
          activeOnly: request.query.activeOnly ?? true,
          page,
          pageSize,
        },
      );
      return {
        assignments: result.assignments.map(serializeVehicleRouteAssignment),
        pagination: { page, pageSize, total: result.total, totalPages: Math.ceil(result.total / pageSize) },
      };
    },
  );

  fastify.get(
    '/admin/transit-routes/:routeId/assignment-impact',
    {
      preHandler: fastify.requireRoles('ADMIN'),
      schema: {
        tags: [OpenApiTags.transit],
        operationId: 'getRouteAssignmentImpact',
        summary: 'Preview active vehicles affected by a route change',
        description:
          'ADMIN-only bounded preview. Effective vehicles use direct-over-group precedence; ambiguous inherited group assignments return ROUTE_ASSIGNMENT_CONFLICT.',
        security: [{ bearerAuth: [] }],
        params: Type.Object({ routeId: Uuid }),
        querystring: Type.Object(
          {
            page: Type.Optional(Type.Integer({ minimum: 1, default: 1 })),
            pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 20 })),
          },
          { additionalProperties: false },
        ),
        response: {
          200: Type.Object({
            impact: Type.Object({
              routeId: Uuid,
              activeDirectAssignmentCount: Type.Integer({ minimum: 0 }),
              activeGroupAssignmentCount: Type.Integer({ minimum: 0 }),
              affectedJeepneyCount: Type.Integer({ minimum: 0 }),
              affectedJeepneys: Type.Array(AffectedJeepneySchema),
            }),
            pagination: PaginationSchema,
          }),
          401: ErrorSchema,
          403: ErrorSchema,
          404: ErrorSchema,
          409: ErrorSchema,
        },
      },
    },
    async (request) => {
      const page = request.query.page ?? 1;
      const pageSize = request.query.pageSize ?? 20;
      const impact = await options.transitService.getRouteAssignmentImpact(request.params.routeId, {
        page,
        pageSize,
      });
      return {
        impact,
        pagination: {
          page,
          pageSize,
          total: impact.affectedJeepneyCount,
          totalPages: Math.ceil(impact.affectedJeepneyCount / pageSize),
        },
      };
    },
  );

  fastify.get(
    '/jeepneys/:jeepneyId/effective-route',
    {
      preHandler: fastify.requireRoles('DRIVER', 'OPERATOR', 'ADMIN'),
      schema: {
        tags: [OpenApiTags.transit],
        operationId: 'getJeepneyEffectiveRoute',
        summary: 'Resolve a jeepney effective route',
        description:
          'Returns the server-authoritative route identity and current active directions; observed direction is nullable. An active direct jeepney assignment takes precedence; otherwise exactly one active fleet-group assignment is used. Multiple inherited group assignments produce ROUTE_ASSIGNMENT_CONFLICT.',
        security: [{ bearerAuth: [] }],
        params: Type.Object({ jeepneyId: Uuid }),
        response: {
          200: Type.Object({
            effectiveRoute: Type.Union([EffectiveRouteSchema, Type.Null()]),
          }),
          401: ErrorSchema,
          403: ErrorSchema,
          404: ErrorSchema,
          409: ErrorSchema,
        },
      },
    },
    async (request) => {
      const effective = await options.transitService.getEffectiveRoute(
        requireUser(request.currentUser),
        request.params.jeepneyId,
      );
      return {
        effectiveRoute:
          effective === null ? null : serializeEffectiveRoute(effective),
      };
    },
  );
};

function requireUser(user: User | null): User {
  if (user === null) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication is required');
  return user;
}
