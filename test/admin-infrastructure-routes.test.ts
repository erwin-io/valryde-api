import Fastify from 'fastify';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';

import { ApiError } from '../src/lib/api-error.js';
import { adminComponentHealthRoutes } from '../src/routes/admin-component-health-routes.js';

describe('Admin infrastructure APIs', () => {
  it('reports the Bridge-observed Traccar connection separately from a direct REST probe', async () => {
    const { app } = boot();
    const heartbeat = new Date();
    const query = vi.fn().mockResolvedValue({ rows: [{ phase: 'RUNNING', heartbeat_at: heartbeat, lease_live: true }] });
    await app.register(adminComponentHealthRoutes, { pool: { query } as unknown as pg.Pool });
    try {
      const inspect = (role?: string) => app.inject({ url: '/component-health', headers: role ? { authorization: role } : {} });
      expect((await inspect()).statusCode).toBe(401);
      expect((await inspect('DRIVER')).statusCode).toBe(403);
      expect(query).not.toHaveBeenCalled();
      const ready = await inspect('ADMIN');
      expect(ready.statusCode).toBe(200);
      expect(ready.headers['cache-control']).toBe('no-store');
      expect(ready.json()).toMatchObject({
        api: 'READY', database: 'READY', bridgeWriter: 'READY',
        traccarConnection: 'READY', traccarRest: 'NOT_CONFIGURED', bridgeLastHeartbeatAt: heartbeat.toISOString(),
      });
      const leaseQuery = query.mock.calls[0]?.[0] as { text: string; query_timeout: number };
      expect(leaseQuery.text).toContain("heartbeat_at>statement_timestamp()-interval '15 seconds'");
      expect(leaseQuery.query_timeout).toBe(2500);
      query.mockRejectedValueOnce(new Error('db details stay private'));
      const down = await inspect('ADMIN');
      expect(down.statusCode).toBe(503);
      expect(down.json()).toMatchObject({
        api: 'READY', database: 'UNKNOWN', bridgeWriter: 'UNKNOWN',
        traccarConnection: 'UNKNOWN', bridgeLastHeartbeatAt: null, traccarRest: 'NOT_CONFIGURED',
      });
      expect(down.body).not.toContain('db details');
    } finally {
      await app.close();
    }
  });

  it.each(['AUTHENTICATING', 'CONNECTING', 'RECONCILING', 'BACKOFF', 'STOPPING', 'STOPPED'])(
    'does not infer readiness from a fresh %s heartbeat', async (phase) => {
      const { app } = boot();
      const query = vi.fn().mockResolvedValue({ rows: [{ phase, heartbeat_at: new Date(), lease_live: true }] });
      await app.register(adminComponentHealthRoutes, { pool: { query } as unknown as pg.Pool });
      try {
        const result = await app.inject({ url: '/component-health', headers: { authorization: 'ADMIN' } });
        expect(result.statusCode).toBe(200);
        expect(result.json()).toMatchObject({ database: 'READY', bridgeWriter: 'NOT_READY',
          traccarConnection: 'NOT_READY', traccarRest: 'NOT_CONFIGURED' });
      } finally {
        await app.close();
      }
    },
  );

  it('keeps stale Bridge evidence distinct from missing provider health', async () => {
    const { app } = boot();
    const heartbeat = new Date(Date.now() - 60_000);
    const query = vi.fn().mockResolvedValue({ rows: [{ phase: 'RUNNING', heartbeat_at: heartbeat, lease_live: false }] });
    await app.register(adminComponentHealthRoutes, { pool: { query } as unknown as pg.Pool });
    try {
      const inspect = () => app.inject({ url: '/component-health', headers: { authorization: 'ADMIN' } });
      const stale = await inspect();
      expect(stale.json()).toMatchObject({ database: 'READY', bridgeWriter: 'NOT_READY', traccarConnection: 'UNKNOWN',
        bridgeLastHeartbeatAt: heartbeat.toISOString(), traccarRest: 'NOT_CONFIGURED' });
      query.mockResolvedValueOnce({ rows: [] });
      expect((await inspect()).json()).toMatchObject({ database: 'READY', bridgeWriter: 'NOT_READY',
        traccarConnection: 'UNKNOWN', bridgeLastHeartbeatAt: null });
    } finally {
      await app.close();
    }
  });
});

function boot() {
  const app = Fastify();
  app.setErrorHandler((err, request, reply) => {
    if (err instanceof ApiError) {
      void reply.code(err.statusCode).send({ error: { code: err.code, message: err.message, requestId: request.id } });
    } else if (err instanceof Error && 'validation' in err) {
      void reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', requestId: request.id } });
    } else {
      void reply.send(err);
    }
  });
  app.decorate('requireRoles', (...roles: string[]) => async (request) => {
    const role = request.headers.authorization;
    if (!role) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication is required');
    if (!roles.includes(role)) throw new ApiError(403, 'FORBIDDEN', 'Forbidden');
  });
  return { app };
}
