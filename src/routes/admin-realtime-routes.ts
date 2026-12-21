import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyPluginAsync } from 'fastify';
import Pusher from 'pusher';
import { Type } from 'typebox';

import { ApiError } from '../lib/api-error.js';
import { OpenApiTags } from '../openapi.js';
import { ErrorSchema } from '../schemas/common.js';

const channel = 'private-valryde-admin-tracking-v1';
type Authorize = (socketId: string, channelName: string) => { auth: string };

function configuredAuthorizer(): Authorize | undefined {
  if (process.env.PUSHER_ADMIN_TRACKING_ENABLED !== 'true') return undefined;
  const { PUSHER_APP_ID: appId, PUSHER_KEY: key, PUSHER_SECRET: secret, PUSHER_CLUSTER: cluster } = process.env;
  if (!appId || !key || !secret || !cluster || !/^[a-z0-9-]{1,20}$/.test(cluster)) return undefined;
  const pusher = new Pusher({ appId, key, secret, cluster, useTLS: true, timeout: 2_000 });
  return (socketId, channelName) => pusher.authorizeChannel(socketId, channelName);
}

export const adminRealtimeRoutes: FastifyPluginAsync<{ authorize?: Authorize }> = async (instance, options) => {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  const authorize = options.authorize ?? configuredAuthorizer();
  app.post('/realtime/authorize', {
    preHandler: app.requireRoles('ADMIN'),
    schema: {
      tags: [OpenApiTags.realtime], operationId: 'authorizeAdminTrackingChannel', summary: 'Authorize the Admin tracking channel',
      description: 'Authorizes exactly the Admin tracking invalidation channel. Live vehicle data must still be requested from role-checked REST endpoints.',
      security: [{ bearerAuth: [] }],
      body: Type.Object({
        socket_id: Type.String({ pattern: '^[0-9]{1,20}\\.[0-9]{1,20}$' }),
        channel_name: Type.Literal(channel),
      }, { additionalProperties: false }),
      response: { 200: Type.Object({ auth: Type.String() }), 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 503: ErrorSchema },
    },
  }, (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (authorize === undefined) {
      throw new ApiError(503, 'REALTIME_UNAVAILABLE', 'Admin realtime is not configured');
    }
    return authorize(request.body.socket_id, request.body.channel_name);
  });
};
