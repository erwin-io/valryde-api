import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyPluginAsync } from 'fastify';
import { Type } from 'typebox';

import { toPublicUser } from '../domain/identity.js';
import { ApiError } from '../lib/api-error.js';
import { OpenApiTags } from '../openapi.js';
import type { IdentityRepository } from '../repositories/identity-repository.js';
import { EmailSchema, ErrorSchema, UserSchema } from '../schemas/common.js';
import type { AuthService } from '../services/auth-service.js';

interface Options {
  repository: IdentityRepository;
  authService: AuthService;
}

const DisplayName = Type.String({ minLength: 1, maxLength: 120, pattern: '\\S' });

export const adminOperatorRoutes: FastifyPluginAsync<Options> = async (instance, options) => {
  const fastify = instance.withTypeProvider<TypeBoxTypeProvider>();
  fastify.post('/invitations', {
    preHandler: fastify.requireRoles('ADMIN'),
    schema: {
      tags: [OpenApiTags.accounts],
      operationId: 'inviteOperatorAsAdmin', summary: 'Invite a new Operator',
      description: 'Provisions a new OPERATOR identity without a password or vehicle approval. Email acceptance by the transport does not imply inbox delivery.',
      security: [{ bearerAuth: [] }],
      body: Type.Object({ email: EmailSchema, displayName: DisplayName }, { additionalProperties: false }),
      response: {
        201: Type.Object({
          user: UserSchema,
          verificationEmail: Type.Union([Type.Literal('SUBMITTED'), Type.Literal('NOT_SUBMITTED')]),
        }),
        400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 409: ErrorSchema,
      },
    },
  }, async (request, reply) => {
    const actor = request.currentUser;
    if (actor === null) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication is required');
    return reply.code(201).send(await options.authService.inviteOperator(actor, request.body));
  });

  fastify.patch('/accounts/:userId', {
    preHandler: fastify.requireRoles('ADMIN'),
    schema: {
      tags: [OpenApiTags.accounts],
      operationId: 'updateOperatorAccountAsAdmin', summary: 'Update an Operator account',
      description: 'Updates the shared display name on a non-Admin Operator user. Email and role are not editable here.',
      security: [{ bearerAuth: [] }],
      params: Type.Object({ userId: Type.String({ format: 'uuid' }) }),
      body: Type.Object({ displayName: DisplayName }, { additionalProperties: false }),
      response: { 200: Type.Object({ user: UserSchema }), 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema },
    },
  }, async (request) => {
    const actor = request.currentUser;
    if (actor === null) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication is required');
    const target = await options.repository.findUserById(request.params.userId);
    if (target === null || !target.roles.includes('OPERATOR') || target.roles.includes('ADMIN')) {
      throw new ApiError(404, 'NOT_FOUND', 'Operator account not found');
    }
    const user = await options.repository.updateProfile(target.id, request.body.displayName.trim());
    await options.repository.writeAudit({
      actorUserId: actor.id, action: 'OPERATOR_ACCOUNT_UPDATED', entityType: 'USER', entityId: user.id,
    });
    return { user: toPublicUser(user) };
  });
};
