import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyPluginAsync } from 'fastify';
import type pg from 'pg';
import { Type } from 'typebox';

import { OpenApiTags } from '../openapi.js';
import { ErrorSchema } from '../schemas/common.js';

type Status = 'READY' | 'NOT_READY' | 'NOT_CONFIGURED' | 'UNKNOWN';
interface Options { pool: Pick<pg.Pool, 'query'> }
interface LeaseObservation {
  phase: string;
  heartbeat_at: Date | null;
  lease_live: boolean;
}
const status = Type.Union([
  Type.Literal('READY'), Type.Literal('NOT_READY'), Type.Literal('NOT_CONFIGURED'), Type.Literal('UNKNOWN'),
]);
const health = Type.Object({
  checkedAt: Type.String({ format: 'date-time' }),
  api: Type.Literal('READY'),
  database: status,
  bridgeWriter: status,
  traccarConnection: status,
  bridgeLastHeartbeatAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
  // Keep the old field for existing clients; this MVP never probes private Traccar from the hosted API.
  traccarRest: Type.Literal('NOT_CONFIGURED'),
});

export const adminComponentHealthRoutes: FastifyPluginAsync<Options> = async (instance, options) => {
  const app = instance.withTypeProvider<TypeBoxTypeProvider>();
  app.get('/component-health', {
    preHandler: app.requireRoles('ADMIN'),
    schema: {
      tags: [OpenApiTags.system],
      operationId: 'getAdminComponentHealth', summary: 'Check Admin system component health',
      description: 'Reports the application database, the Bridge writer lease, and the Traccar connection state observed through its fresh Bridge heartbeat. It does not directly probe the Traccar server or certify physical trackers or realtime client delivery.',
      security: [{ bearerAuth: [] }],
      response: { 200: health, 401: ErrorSchema, 403: ErrorSchema, 503: health },
    },
  }, async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    const leaseQuery = {
      // The Bridge heartbeats every five seconds and extends its lease by fifteen seconds.
      // Its phase RUNNING follows an authenticated socket connection and REST reconciliation.
      // Use the database clock rather than inferring provider status from old positions.
      text: `SELECT phase, heartbeat_at, (
        owner_id IS NOT NULL AND expires_at>statement_timestamp()
        AND heartbeat_at>statement_timestamp()-interval '15 seconds'
        AND heartbeat_at<=statement_timestamp()
      ) AS lease_live
      FROM tracking_bridge_leases WHERE deployment_key='primary'`,
      query_timeout: 2_500,
    };
    const result = await options.pool.query<LeaseObservation>(leaseQuery).catch(() => null);
    const checkedAt = new Date().toISOString();
    if (result === null) return reply.code(503).send({
      checkedAt, api: 'READY', database: 'UNKNOWN', bridgeWriter: 'UNKNOWN',
      traccarConnection: 'UNKNOWN', bridgeLastHeartbeatAt: null, traccarRest: 'NOT_CONFIGURED',
    });
    const lease = result.rows[0];
    const live = lease?.lease_live === true;
    const running = live && lease.phase === 'RUNNING';
    const heartbeat = lease?.heartbeat_at;
    const traccarConnection: Status = !live ? 'UNKNOWN' : running ? 'READY' : 'NOT_READY';
    return reply.code(200).send({
      checkedAt, api: 'READY', database: 'READY',
      bridgeWriter: running ? 'READY' : 'NOT_READY',
      traccarConnection, bridgeLastHeartbeatAt: heartbeat instanceof Date && Number.isFinite(heartbeat.getTime())
        ? heartbeat.toISOString() : null, traccarRest: 'NOT_CONFIGURED',
    });
  });
};
