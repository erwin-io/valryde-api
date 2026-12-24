import type { FastifyPluginAsync } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { OpenApiTags } from '../openapi.js';
import { ErrorSchema } from '../schemas/common.js';
import type { RoadNetworkService } from '../services/road-network-service.js';

const fields = { region: Type.Literal('cebu'), bytes: Type.Integer(), sha256: Type.String(), sourceDate: Type.String() };
const status = Type.Object({
  available: Type.Boolean(), active: Type.Union([Type.Null(), Type.Object({ ...fields, version: Type.String(), url: Type.String() })]),
  prepared: Type.Union([Type.Null(), Type.Object(fields)]), attribution: Type.String(),
});
export const adminRoadNetworkRoutes: FastifyPluginAsync<{ service: RoadNetworkService }> = async (instance, { service }) => {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  const response = { 200: status, 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 429: ErrorSchema, 503: ErrorSchema };
  app.get('/', { prefixTrailingSlash: 'no-slash', preHandler: app.requireRoles('ADMIN'), schema: {
    tags: [OpenApiTags.system], operationId: 'getRoadNetwork', summary: 'Read shared Cebu road network version', description: 'Admin only. Reads the shared Cloudinary public road graph version and immutable bundled OpenStreetMap snapshot metadata; never uploads on GET.', security: [{ bearerAuth: [] }], response,
  } }, async (_request, reply) => { reply.header('cache-control', 'no-store'); return service.status(); });
  app.post('/import', { preHandler: app.requireRoles('ADMIN'), config: { rateLimit: { max: 2, timeWindow: '1 minute', hook: 'preHandler', keyGenerator: (request) => request.currentUser?.id ?? request.ip } }, schema: {
    tags: [OpenApiTags.system], operationId: 'importRoadNetwork', summary: 'Activate prepared Cebu road network snapshot', description: 'Admin only. Validates and uploads the prepared Cebu snapshot to its fixed Cloudinary raw asset, verifies the active version, and skips an identical import. Does not fetch a new live OpenStreetMap snapshot.', security: [{ bearerAuth: [] }], body: Type.Object({ region: Type.Literal('cebu') }, { additionalProperties: false }), response,
  } }, async (_request, reply) => { reply.header('cache-control', 'no-store'); return service.import(); });
};
