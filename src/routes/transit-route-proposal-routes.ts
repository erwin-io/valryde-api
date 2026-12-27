import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyPluginAsync } from 'fastify';
import { Type } from 'typebox';
import type { User } from '../domain/identity.js';
import { ApiError } from '../lib/api-error.js';
import { OpenApiTags } from '../openapi.js';
import { ErrorSchema } from '../schemas/common.js';
import type { TransitRouteProposalService } from '../services/transit-route-proposal-service.js';

const uuid = Type.String({ format: 'uuid' });
const date = Type.String({ format: 'date-time' });
const nullable = <T extends ReturnType<typeof Type.String>>(t: T) => Type.Union([t, Type.Null()]);
const status = Type.Union([Type.Literal('PENDING'), Type.Literal('APPROVED'), Type.Literal('REJECTED'), Type.Literal('WITHDRAWN')]);
const dto = Type.Object({
  id: uuid, operatorId: uuid, operatorName: Type.String(), submittedByUserId: uuid, submittedByName: Type.String(),
  proposedRouteCode: nullable(Type.String()), publicName: Type.String(), originName: Type.String(), destinationName: Type.String(), reason: Type.String(),
  status, reviewNotes: nullable(Type.String()), reviewedByUserId: nullable(uuid), reviewedAt: nullable(date), createdAt: date, updatedAt: date,
}, { additionalProperties: false });
const response = Type.Object({ proposal: dto });
const params = Type.Object({ proposalId: uuid }, { additionalProperties: false });
const errors = { 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema, 409: ErrorSchema, 429: ErrorSchema, 503: ErrorSchema };
const options = { tags: [OpenApiTags.transit], security: [{ bearerAuth: [] }] };
function actor(user: User | null) {
  if (!user) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication is required');
  return user;
}

export const transitRouteProposalRoutes: FastifyPluginAsync<{ service: TransitRouteProposalService }> = async (instance, { service }) => {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  app.addHook('onSend', async (_req, reply) => { reply.header('cache-control', 'no-store'); });
  app.post('/transit-route-proposals', {
    preHandler: app.requireRoles('OPERATOR'),
    schema: { ...options, operationId: 'submitTransitRouteProposal', summary: 'Submit a new official transit route proposal',
      description: 'Proposes a new route for Admin consideration; no route, direction, operating plan, or assignment is created.',
      body: Type.Object({
        proposedRouteCode: Type.Optional(Type.String({ maxLength: 32 })),
        publicName: Type.String({ minLength: 1, maxLength: 160 }),
        originName: Type.String({ minLength: 1, maxLength: 160 }),
        destinationName: Type.String({ minLength: 1, maxLength: 160 }),
        reason: Type.String({ minLength: 1, maxLength: 2000 }),
      }, { additionalProperties: false }),
      response: { 201: response, ...errors },
    },
  }, async (req, reply) => reply.code(201).send({ proposal: await service.submit(actor(req.currentUser), req.body) }));
  app.get('/transit-route-proposals', {
    preHandler: app.requireRoles('ADMIN', 'OPERATOR'),
    schema: { ...options, operationId: 'listTransitRouteProposals', summary: 'List authorized official route proposals',
      description: 'Admins may see all proposals; operators see only their own active profile. Newest first and paginated.',
      querystring: Type.Object({
        status: Type.Optional(status), operatorId: Type.Optional(uuid),
        page: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000 })),
        pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      }, { additionalProperties: false }),
      response: { 200: Type.Object({ proposals: Type.Array(dto), pagination: Type.Object({
        page: Type.Integer(), pageSize: Type.Integer(), total: Type.Integer(), totalPages: Type.Integer(),
      }) }), ...errors },
    },
  }, req => service.list(actor(req.currentUser), { ...req.query, page: req.query.page ?? 1, pageSize: req.query.pageSize ?? 20 }));
  app.get('/transit-route-proposals/:proposalId', {
    preHandler: app.requireRoles('ADMIN', 'OPERATOR'),
    schema: { ...options, operationId: 'getTransitRouteProposal', summary: 'Read an authorized official route proposal',
      description: 'An operator can only read their own proposal; foreign proposals are not found.', params,
      response: { 200: response, ...errors },
    },
  }, async req => ({ proposal: await service.get(actor(req.currentUser), req.params.proposalId) }));
  app.post('/transit-route-proposals/:proposalId/withdraw', {
    preHandler: app.requireRoles('OPERATOR'),
    schema: { ...options, operationId: 'withdrawTransitRouteProposal', summary: 'Withdraw a pending route proposal',
      description: 'The submitting operator may withdraw a proposal before review.', params, response: { 200: response, ...errors },
    },
  }, async req => ({ proposal: await service.withdraw(actor(req.currentUser), req.params.proposalId) }));
  app.patch('/admin/transit-route-proposals/:proposalId/review', {
    preHandler: app.requireRoles('ADMIN'),
    schema: { ...options, operationId: 'reviewTransitRouteProposal', summary: 'Approve or reject a pending official route proposal',
      description: 'Approval records the decision only; official route draft creation, geometry review and activation remain separate Admin actions.', params,
      body: Type.Object({ decision: Type.Union([Type.Literal('APPROVED'), Type.Literal('REJECTED')]),
        reviewNotes: Type.Optional(Type.String({ maxLength: 2000 })) }, { additionalProperties: false }),
      response: { 200: response, ...errors },
    },
  }, async req => ({ proposal: await service.review(actor(req.currentUser), req.params.proposalId, req.body.decision, req.body.reviewNotes) }));
};
