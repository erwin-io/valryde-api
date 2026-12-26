import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyPluginAsync } from 'fastify';
import { Type } from 'typebox';
import type { User } from '../domain/identity.js';
import { ApiError } from '../lib/api-error.js';
import { OpenApiTags } from '../openapi.js';
import { ErrorSchema } from '../schemas/common.js';
import type { RouteAssignmentService } from '../services/route-assignment-service.js';

const uuid = Type.String({ format: 'uuid' });
const date = Type.String({ format: 'date-time' });
const nullable = <T extends ReturnType<typeof Type.String>>(t: T) => Type.Union([t, Type.Null()]);
const status = Type.Union([
  Type.Literal('PENDING'),
  Type.Literal('APPROVED'),
  Type.Literal('REJECTED'),
  Type.Literal('WITHDRAWN'),
]);
const decision = Type.Union([Type.Literal('APPROVED'), Type.Literal('REJECTED')]);
const notes = Type.Optional(Type.String({ maxLength: 2000 }));
const dto = Type.Object(
  {
    id: uuid,
    operatorId: uuid,
    submittedByUserId: uuid,
    submittedByName: Type.String(),
    operatorName: Type.String(),
    jeepneyId: nullable(uuid),
    groupId: nullable(uuid),
    jeepneyPlateNo: nullable(Type.String()),
    groupName: nullable(Type.String()),
    currentAssignmentId: uuid,
    currentRouteId: uuid,
    currentRouteCode: Type.String(),
    routeId: uuid,
    routeCode: Type.String(),
    reason: nullable(Type.String()),
    status,
    reviewNotes: nullable(Type.String()),
    reviewedByUserId: nullable(uuid),
    reviewedAt: nullable(date),
    approvedAssignmentId: nullable(uuid),
    createdAt: date,
    updatedAt: date,
  },
  { additionalProperties: false },
);
const PaginationSchema = Type.Object({
  page: Type.Integer(),
  pageSize: Type.Integer(),
  total: Type.Integer(),
  totalPages: Type.Integer(),
});
const response = Type.Object({ request: dto });
const params = Type.Object({ requestId: uuid }, { additionalProperties: false });
const errors = {
  400: ErrorSchema,
  401: ErrorSchema,
  403: ErrorSchema,
  404: ErrorSchema,
  409: ErrorSchema,
  422: ErrorSchema,
  429: ErrorSchema,
  503: ErrorSchema,
};
const options = { tags: [OpenApiTags.transit], security: [{ bearerAuth: [] }] };
function actor(user: User | null) {
  if (!user) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication is required');
  return user;
}

export const routeChangeRequestRoutes: FastifyPluginAsync<{
  service: RouteAssignmentService;
}> = async (instance, { service }) => {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  app.addHook('onSend', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
  });
  app.post(
    '/route-change-requests',
    {
      preHandler: app.requireRoles('OPERATOR'),
      schema: {
        ...options,
        operationId: 'submitRouteChangeRequest',
        summary: 'Request a new route for an assigned vehicle or fleet group',
        description:
          'The existing assignment remains in effect until an authorized administrator approves this request.',
        body: Type.Object(
          {
            routeId: uuid,
            jeepneyId: Type.Optional(uuid),
            groupId: Type.Optional(uuid),
            reason: notes,
          },
          { additionalProperties: false },
        ),
        response: { 201: response, ...errors },
      },
    },
    async (req, reply) =>
      reply.code(201).send({ request: await service.submit(actor(req.currentUser), req.body) }),
  );
  app.get(
    '/route-change-requests',
    {
      preHandler: app.requireRoles('ADMIN', 'OPERATOR'),
      schema: {
        ...options,
        operationId: 'listRouteChangeRequests',
        summary: 'List authorized route change requests',
        description:
          'Admins see all requests and may filter by operator; operators see only their own active profile. Newest first and paginated.',
        querystring: Type.Object(
          {
            status: Type.Optional(status),
            routeId: Type.Optional(uuid),
            jeepneyId: Type.Optional(uuid),
            groupId: Type.Optional(uuid),
            operatorId: Type.Optional(uuid),
            page: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000 })),
            pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          },
          { additionalProperties: false },
        ),
        response: {
          200: Type.Object({ requests: Type.Array(dto), pagination: PaginationSchema }),
          ...errors,
        },
      },
    },
    (req) =>
      service.list(actor(req.currentUser), {
        ...req.query,
        page: req.query.page ?? 1,
        pageSize: req.query.pageSize ?? 20,
      }),
  );
  app.get(
    '/route-change-requests/:requestId',
    {
      preHandler: app.requireRoles('ADMIN', 'OPERATOR'),
      schema: {
        ...options,
        operationId: 'getRouteChangeRequest',
        summary: 'Read an authorized request',
        description:
          'Read an operator-owned request or an administrator-visible request. Foreign requests are not found.',
        params,
        response: { 200: response, ...errors },
      },
    },
    async (req) => ({ request: await service.get(actor(req.currentUser), req.params.requestId) }),
  );
  app.post(
    '/route-change-requests/:requestId/withdraw',
    {
      preHandler: app.requireRoles('OPERATOR'),
      schema: {
        ...options,
        operationId: 'withdrawRouteChangeRequest',
        summary: 'Withdraw a pending request',
        description:
          'The submitting operator can withdraw before Admin review without changing the active assignment.',
        params,
        response: { 200: response, ...errors },
      },
    },
    async (req) => ({
      request: await service.withdraw(actor(req.currentUser), req.params.requestId),
    }),
  );
  app.patch(
    '/admin/route-change-requests/:requestId/review',
    {
      preHandler: app.requireRoles('ADMIN'),
      schema: {
        ...options,
        operationId: 'reviewRouteChangeRequest',
        summary: 'Approve or reject a pending route change',
        description:
          'Approval reverifies ownership, the effective assignment, and route eligibility and atomically applies the new permanent route.',
        params,
        body: Type.Object({ decision, reviewNotes: notes }, { additionalProperties: false }),
        response: { 200: response, ...errors },
      },
    },
    async (req) => ({
      request: await service.review(
        actor(req.currentUser),
        req.params.requestId,
        req.body.decision,
        req.body.reviewNotes,
      ),
    }),
  );
};
