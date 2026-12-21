import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyPluginAsync } from 'fastify';
import type pg from 'pg';
import { Type } from 'typebox';

import { OpenApiTags } from '../openapi.js';
import { ErrorSchema } from '../schemas/common.js';
import { TraccarClient } from '../tracking/traccar-client.js';
import { loadTraccarConfig } from '../tracking/traccar-config.js';

type Status = 'READY' | 'NOT_READY' | 'NOT_CONFIGURED' | 'UNKNOWN';
type Probe = () => Promise<void>;
interface Options { pool: Pick<pg.Pool, 'query'>; traccarProbe?: Probe }
const status = Type.Union([
  Type.Literal('READY'), Type.Literal('NOT_READY'), Type.Literal('NOT_CONFIGURED'), Type.Literal('UNKNOWN'),
]);
const health = Type.Object({
  checkedAt: Type.String({ format: 'date-time' }),
  api: Type.Literal('READY'),
  database: status,
  bridgeWriter: status,
  traccarRest: status,
});

export const adminComponentHealthRoutes: FastifyPluginAsync<Options> = async (instance, options) => {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  const configured = options.traccarProbe !== undefined || process.env.TRACCAR_ADMIN_HISTORY_ENABLED === 'true';
  let traccarProbe = options.traccarProbe;
  if (configured && traccarProbe === undefined) {
    try {
      const traccar = new TraccarClient({ ...loadTraccarConfig(), timeoutMs: 1_500, maxRetries: 0 });
      traccarProbe = () => traccar.checkServer();
    } catch {
      // Keep unrelated Admin routes available. The status will be NOT_READY, without config details.
    }
  }
  let previousProbe: { at: number; result: Promise<Status> } | undefined;
  function providerStatus(): Promise<Status> {
    if (!configured) return Promise.resolve('NOT_CONFIGURED');
    if (traccarProbe === undefined) return Promise.resolve('NOT_READY');
    const at = Date.now();
    if (previousProbe !== undefined && at - previousProbe.at < 10_000) return previousProbe.result;
    const result = traccarProbe().then<Status, Status>(() => 'READY', () => 'NOT_READY');
    previousProbe = { at, result };
    return result;
  }
  app.get('/component-health', {
    preHandler: app.requireRoles('ADMIN'),
    schema: {
      tags: [OpenApiTags.system],
      operationId: 'getAdminComponentHealth', summary: 'Check Admin system component health',
      description: 'Reports separate application database, Bridge writer lease and authenticated Traccar REST checks. It does not certify a physical tracker or realtime client delivery.',
      security: [{ bearerAuth: [] }],
      response: { 200: health, 401: ErrorSchema, 403: ErrorSchema, 503: health },
    },
  }, async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    const checkedAt = new Date().toISOString();
    const traccarRest = providerStatus();
    const leaseQuery = {
      text: `SELECT EXISTS (
        SELECT 1 FROM tracking_bridge_leases WHERE deployment_key='primary'
          AND phase='RUNNING' AND owner_id IS NOT NULL AND expires_at>statement_timestamp()
      ) AS ready`,
      query_timeout: 2_500,
    };
    const result = await options.pool.query<{ ready: boolean }>(leaseQuery).catch(() => null);
    if (result === null) return reply.code(503).send({
      checkedAt, api: 'READY', database: 'UNKNOWN', bridgeWriter: 'UNKNOWN', traccarRest: await traccarRest,
    });
    return reply.code(200).send({ checkedAt, api: 'READY', database: 'READY',
      bridgeWriter: result.rows[0]?.ready === true ? 'READY' : 'NOT_READY', traccarRest: await traccarRest });
  });
};
