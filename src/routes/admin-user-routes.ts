import argon2 from 'argon2';
import type { FastifyPluginAsync } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';

import { toPublicUser } from '../domain/identity.js';
import { ApiError } from '../lib/api-error.js';
import { OpenApiTags } from '../openapi.js';
import type { IdentityRepository } from '../repositories/identity-repository.js';
import { EmailSchema, ErrorSchema, RoleSchema, UserSchema } from '../schemas/common.js';

export interface AdminUserRoutesOptions {
  repository: IdentityRepository;
}

export const adminUserRoutes: FastifyPluginAsync<AdminUserRoutesOptions> = async (
  instance,
  options,
) => {
  const fastify = instance.withTypeProvider<TypeBoxTypeProvider>();

  fastify.post(
    '/administrators',
    {
      preHandler: fastify.requireRoles('ADMIN'),
      // Fastify otherwise removes additional properties before validation. Reject role overrides.
      preValidation: async request => {
        if (request.body && typeof request.body === 'object' &&
            Object.keys(request.body).some(key => !['email', 'displayName', 'password', 'currentPassword'].includes(key))) {
          throw new ApiError(400, 'VALIDATION_ERROR', 'Unexpected administrator creation field');
        }
      },
      config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
      schema: {
        tags: [OpenApiTags.accounts],
        operationId: 'createAdministrator',
        summary: 'Provision a verified administrator',
        description: 'Only a verified authenticated administrator with current password proof may create a new administrator. Email verification is administratively attested; no email is sent. Existing accounts are not modified.',
        security: [{ bearerAuth: [] }],
        body: Type.Object({
          email: EmailSchema,
          displayName: Type.String({ minLength: 1, maxLength: 120, pattern: '\\S' }),
          password: Type.String({ minLength: 8, maxLength: 128 }),
          currentPassword: Type.String({ minLength: 8, maxLength: 128 }),
        }, { additionalProperties: false }),
        response: {
          201: Type.Object({ user: UserSchema }),
          400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 409: ErrorSchema, 429: ErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const actor = request.currentUser;
      if (!actor) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication is required');
      if (!actor.passwordHash || !(await argon2.verify(actor.passwordHash, request.body.currentPassword).catch(() => false))) {
        throw new ApiError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect');
      }
      const user = await options.repository.createAdministrator({
        actorId: actor.id,
        actorCredentialVersion: actor.credentialsVersion,
        email: request.body.email.trim().toLowerCase(),
        displayName: request.body.displayName.trim(),
        passwordHash: await argon2.hash(request.body.password, { type: argon2.argon2id }),
      });
      return reply.code(201).send({ user: toPublicUser(user) });
    },
  );

  fastify.get(
    '/',
    {
      preHandler: fastify.requireRoles('ADMIN'),
      schema: {
        tags: [OpenApiTags.accounts],
        operationId: 'listUsersAsAdmin',
        summary: 'List user accounts',
        description: 'ADMIN-only bounded account directory with role membership, literal name/email search, and status filters.',
        security: [{ bearerAuth: [] }],
        querystring: Type.Object({
          role: Type.Optional(RoleSchema),
          status: Type.Optional(Type.Union([Type.Literal('ACTIVE'), Type.Literal('DISABLED')])),
          q: Type.Optional(Type.String({ maxLength: 254 })),
          page: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000000, default: 1 })),
          pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 25 })),
        }, { additionalProperties: false }),
        response: {
          200: Type.Object({ users: Type.Array(UserSchema), pagination: Type.Object({
            page: Type.Integer(), pageSize: Type.Integer(), total: Type.Integer(), totalPages: Type.Integer(),
          }) }),
          400: ErrorSchema,
          401: ErrorSchema,
          403: ErrorSchema,
        },
      },
    },
    async (request) => {
      const { page = 1, pageSize = 25, role, status, q } = request.query;
      const result = await options.repository.listUsers({
        page, pageSize, ...(role ? { role } : {}), ...(status ? { status } : {}), ...(q?.trim() ? { q: q.trim() } : {}),
      });
      return { users: result.users.map(toPublicUser), pagination: result.pagination };
    },
  );

  fastify.get(
    '/:userId',
    {
      preHandler: fastify.requireRoles('ADMIN'),
      schema: {
        tags: [OpenApiTags.accounts],
        operationId: 'getUserAsAdmin',
        summary: 'Read one account by ID',
        description: 'ADMIN-only single account lookup for scoped directory and existing deep links; requires a valid JWT.',
        security: [{ bearerAuth: [] }],
        params: Type.Object({ userId: Type.String({ format: 'uuid' }) }),
        response: { 200: Type.Object({ user: UserSchema }), 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema },
      },
    },
    async (request) => {
      const user = await options.repository.findUserById(request.params.userId);
      if (!user) throw new ApiError(404, 'NOT_FOUND', 'User not found');
      return { user: toPublicUser(user) };
    },
  );

  fastify.patch(
    '/:userId/status',
    {
      preHandler: fastify.requireRoles('ADMIN'),
      schema: {
        tags: [OpenApiTags.accounts],
        operationId: 'updateUserStatusAsAdmin',
        summary: 'Enable or disable a user account',
        description: 'ADMIN-only status change. Administrators cannot disable their own account.',
        security: [{ bearerAuth: [] }],
        params: Type.Object({ userId: Type.String({ format: 'uuid' }) }),
        body: Type.Object(
          { status: Type.Union([Type.Literal('ACTIVE'), Type.Literal('DISABLED')]) },
          { additionalProperties: false },
        ),
        response: {
          200: Type.Object({ user: UserSchema }),
          400: ErrorSchema,
          401: ErrorSchema,
          403: ErrorSchema,
          404: ErrorSchema,
        },
      },
    },
    async (request) => {
      const actor = request.currentUser;
      if (actor === null) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication is required');
      if (actor.id === request.params.userId && request.body.status === 'DISABLED') {
        throw new ApiError(400, 'VALIDATION_ERROR', 'Administrators cannot disable themselves');
      }
      const user = await options.repository.updateStatus(
        request.params.userId,
        request.body.status,
      );
      await options.repository.writeAudit({
        actorUserId: actor.id,
        action: 'USER_STATUS_CHANGED',
        entityType: 'USER',
        entityId: user.id,
        metadata: { status: user.status },
      });
      return { user: toPublicUser(user) };
    },
  );
};
