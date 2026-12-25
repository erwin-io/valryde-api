import type { FastifyPluginAsync } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { ApiError } from '../lib/api-error.js';
import { OpenApiTags } from '../openapi.js';
import { ErrorSchema } from '../schemas/common.js';
import type { User } from '../domain/identity.js';
import type { OperatingPlanService } from '../services/operating-plan-service.js';

const Uuid = Type.String({ format: 'uuid' });
const DateTime = Type.String({ format: 'date-time' });
const nullableDate = Type.Union([DateTime, Type.Null()]);
const nullableUuid = Type.Union([Uuid, Type.Null()]);
const kind = Type.Union([Type.Literal('NORMAL'), Type.Literal('EVENT')]);
const serviceType = Type.Union([Type.Literal('TWO_WAY'), Type.Literal('ONE_WAY'), Type.Literal('CIRCULAR')]);
const status = Type.Union([
  Type.Literal('DRAFT'),
  Type.Literal('IN_REVIEW'),
  Type.Literal('APPROVED'),
  Type.Literal('ARCHIVED'),
  Type.Literal('LEGACY'),
]);
const directionStatus = Type.Union([
  Type.Literal('DRAFT'),
  Type.Literal('ACTIVE'),
  Type.Literal('INACTIVE'),
  Type.Literal('ARCHIVED'),
]);
const scheduleStatus = Type.Union([
  Type.Literal('NONE'),
  Type.Literal('SCHEDULED'),
  Type.Literal('APPLIED'),
  Type.Literal('COMPLETED'),
  Type.Literal('CANCELLED'),
  Type.Literal('OVERDUE'),
]);
const geometry = Type.Object(
  {
    type: Type.Literal('LineString'),
    coordinates: Type.Array(Type.Tuple([Type.Number(), Type.Number()]), { minItems: 2, maxItems: 10000 }),
  },
  { additionalProperties: false },
);
const name = Type.String({ minLength: 1, maxLength: 120 });
const address = Type.String({ minLength: 1, maxLength: 160 });
const corridor = Type.Integer({ minimum: 1, maximum: 5000 });
const revision = Type.Integer({ minimum: 1 });
const summaryFields = {
  id: Uuid,
  routeId: Uuid,
  name: Type.String(),
  kind,
  serviceType,
  status,
  revision,
  effectiveStart: nullableDate,
  effectiveEnd: nullableDate,
  scheduleStatus,
  lastReconcileError: Type.Union([Type.String(), Type.Null()]),
  createdAt: DateTime,
  updatedAt: DateTime,
};
const direction = Type.Object({
  id: Uuid,
  planId: Uuid,
  directionId: Uuid,
  directionLabel: Type.String(),
  originName: Type.String(),
  destinationName: Type.String(),
  geometry,
  corridorM: corridor,
  status: directionStatus,
});
const validation = Type.Object({
  canSubmit: Type.Boolean(),
  requiredDirectionCount: Type.Integer(),
  errors: Type.Array(Type.String()),
  warnings: Type.Array(Type.String()),
  matches: Type.Array(Type.Unknown()),
});
const state = { livePlanId: nullableUuid, defaultPlanId: nullableUuid };
const aggregate = Type.Object({
  plan: Type.Object({ ...summaryFields, directions: Type.Array(direction), validation }),
  ...state,
});
const routeParams = Type.Object({ routeId: Uuid });
const planParams = Type.Object({ routeId: Uuid, planId: Uuid });
const directionParams = Type.Object({ routeId: Uuid, planId: Uuid, planDirectionId: Uuid });
const responses = {
  200: aggregate,
  400: ErrorSchema,
  401: ErrorSchema,
  403: ErrorSchema,
  404: ErrorSchema,
  409: ErrorSchema,
  503: ErrorSchema,
};
const common = { tags: [OpenApiTags.transit], security: [{ bearerAuth: [] }] };
const base = '/admin/transit-routes/:routeId/plans';
function user(value: User | null): User {
  if (value === null) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication is required');
  return value;
}

export const operatingPlanRoutes: FastifyPluginAsync<{ service: OperatingPlanService }> = async (
  instance,
  { service },
) => {
  const f = instance.withTypeProvider<TypeBoxTypeProvider>();
  const admin = f.requireRoles('ADMIN');
  f.get(
    base,
    {
      preHandler: admin,
      schema: {
        ...common,
        operationId: 'listRouteOperatingPlans',
        summary: 'List route operating plans',
        description: 'Admin-only normal and event plans and the actual applied plan pointer.',
        params: routeParams,
        response: {
          200: Type.Object({ plans: Type.Array(Type.Object(summaryFields)), ...state }),
          401: ErrorSchema,
          403: ErrorSchema,
          404: ErrorSchema,
        },
      },
    },
    (req) => service.list(req.params.routeId),
  );
  f.get(
    base + '/:planId',
    {
      preHandler: admin,
      schema: {
        ...common,
        operationId: 'getRouteOperatingPlan',
        summary: 'Get operating plan detail',
        description: 'Admin-only selected plan geometry and validation; draft data is not public.',
        params: planParams,
        response: responses,
      },
    },
    (req) => service.detail(req.params.routeId, req.params.planId),
  );
  f.post(
    base,
    {
      preHandler: admin,
      schema: {
        ...common,
        operationId: 'createRouteOperatingPlan',
        summary: 'Create draft operating plan',
        description:
          'Create a new draft, optionally copying an existing immutable snapshot and stable direction slots.',
        params: routeParams,
        body: Type.Object(
          { name, kind, serviceType, copyFromPlanId: Type.Optional(Uuid) },
          { additionalProperties: false },
        ),
        response: {
          201: aggregate,
          400: ErrorSchema,
          401: ErrorSchema,
          403: ErrorSchema,
          404: ErrorSchema,
          409: ErrorSchema,
          503: ErrorSchema,
        },
      },
    },
    async (req, reply) =>
      reply.code(201).send(await service.create(user(req.currentUser), req.params.routeId, req.body)),
  );
  f.patch(
    base + '/:planId',
    {
      preHandler: admin,
      schema: {
        ...common,
        operationId: 'editRouteOperatingPlan',
        summary: 'Edit draft operating plan',
        description:
          'Revise draft metadata, service type and elective paired effective dates; no activation.',
        params: planParams,
        body: Type.Object(
          {
            expectedRevision: revision,
            name: Type.Optional(name),
            serviceType: Type.Optional(serviceType),
            effectiveStart: Type.Optional(nullableDate),
            effectiveEnd: Type.Optional(nullableDate),
          },
          { additionalProperties: false },
        ),
        response: responses,
      },
    },
    (req) => service.patch(user(req.currentUser), req.params.routeId, req.params.planId, req.body),
  );
  f.post(
    base + '/:planId/directions',
    {
      preHandler: admin,
      schema: {
        ...common,
        operationId: 'addPlanDirection',
        summary: 'Add draft plan direction',
        description:
          'Add a direction in a draft, optionally reusing a stable slot. Same-plan duplicate geometry is rejected before saving. Does not edit live route data.',
        params: planParams,
        body: Type.Object(
          {
            expectedRevision: revision,
            directionId: Type.Optional(Uuid),
            directionLabel: name,
            originName: address,
            destinationName: address,
            geometry,
            corridorM: Type.Optional(corridor),
          },
          { additionalProperties: false },
        ),
        response: responses,
      },
    },
    (req) => service.addDirection(user(req.currentUser), req.params.routeId, req.params.planId, req.body),
  );
  f.patch(
    base + '/:planId/directions/:planDirectionId',
    {
      preHandler: admin,
      schema: {
        ...common,
        operationId: 'editPlanDirection',
        summary: 'Edit a draft plan direction',
        description: 'Admin-only draft snapshot edit. Duplicate geometry is rejected before saving. Approved/live geometry is not modified.',
        params: directionParams,
        body: Type.Object(
          {
            expectedRevision: revision,
            directionLabel: Type.Optional(name),
            originName: Type.Optional(address),
            destinationName: Type.Optional(address),
            geometry: Type.Optional(geometry),
            corridorM: Type.Optional(corridor),
            status: Type.Optional(directionStatus),
          },
          { additionalProperties: false },
        ),
        response: responses,
      },
    },
    (req) =>
      service.patchDirection(
        user(req.currentUser),
        req.params.routeId,
        req.params.planId,
        req.params.planDirectionId,
        req.body,
      ),
  );
  f.delete(
    base + '/:planId/directions/:planDirectionId',
    {
      preHandler: admin,
      schema: {
        ...common,
        operationId: 'removePlanDirection',
        summary: 'Remove a draft plan direction',
        description: 'Remove only a draft snapshot direction. Stable slot, historical and live rows remain.',
        params: directionParams,
        querystring: Type.Object({ expectedRevision: revision }, { additionalProperties: false }),
        response: responses,
      },
    },
    (req) =>
      service.deleteDirection(
        user(req.currentUser),
        req.params.routeId,
        req.params.planId,
        req.params.planDirectionId,
        req.query.expectedRevision,
      ),
  );
  for (const action of [
    'submit',
    'approve',
    'return-to-draft',
    'activate',
    'schedule',
    'cancel-schedule',
    'archive',
  ] as const) {
    f.post(
      base + '/:planId/' + action,
      {
        preHandler: admin,
        schema: {
          ...common,
          operationId: 'routeOperatingPlan_' + action,
          summary: `Operating plan: ${action}`,
          description:
            'Admin-only reviewed plan lifecycle transition with optimistic revision protection. Only explicit activation applies the complete approved plan.',
          params: planParams,
          body: Type.Object(
            {
              expectedRevision: revision,
              reason: Type.Optional(Type.String({ maxLength: 500 })),
              effectiveStart: Type.Optional(DateTime),
              effectiveEnd: Type.Optional(DateTime),
            },
            { additionalProperties: false },
          ),
          response: responses,
        },
      },
      (req) => service.action(user(req.currentUser), req.params.routeId, req.params.planId, action, req.body),
    );
  }
};
