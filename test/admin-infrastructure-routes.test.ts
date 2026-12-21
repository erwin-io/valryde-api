import Fastify from 'fastify';
import type pg from 'pg';
import Pusher from 'pusher';
import { describe, expect, it, vi } from 'vitest';

import { ApiError } from '../src/lib/api-error.js';
import { adminComponentHealthRoutes } from '../src/routes/admin-component-health-routes.js';
import { adminRealtimeRoutes } from '../src/routes/admin-realtime-routes.js';

describe('Admin infrastructure APIs', () => {
  it('gates realtime authorizations to Admins and one exact private channel', async () => {
    const { app } = boot();
    const sdk = new Pusher({ appId: '1', key: 'staging-fixture-key', secret: 'staging-fixture-secret', cluster: 'ap1', useTLS: true });
    const authorizer = vi.fn((socketId: string, channel: string) => sdk.authorizeChannel(socketId, channel));
    await app.register(adminRealtimeRoutes, { authorize: authorizer });
    try {
      const payload = { socket_id: '12.34', channel_name: 'private-valryde-admin-tracking-v1' };
      const invite = (role?: string, channel = payload.channel_name) => app.inject({
        method: 'POST', url: '/realtime/authorize', payload: { ...payload, channel_name: channel },
        headers: role ? { authorization: role } : {},
      });
      expect((await invite()).statusCode).toBe(401);
      expect((await invite('DRIVER')).statusCode).toBe(403);
      expect((await invite('ADMIN', 'private-unrelated')).statusCode).toBe(400);
      expect(authorizer).not.toHaveBeenCalled();
      const ok = await invite('ADMIN');
      expect(ok.statusCode).toBe(200);
      expect(ok.headers['cache-control']).toBe('no-store');
      expect(ok.json<{ auth: string }>().auth).toMatch(/^staging-fixture-key:/);
      expect(authorizer).toHaveBeenCalledExactlyOnceWith('12.34', payload.channel_name);
    } finally {
      await app.close();
    }
  });

  it('does not infer Traccar readiness from database or writer health', async () => {
    const { app } = boot();
    const query = vi.fn().mockResolvedValue({ rows: [{ ready: true }] });
    const provider = vi.fn().mockRejectedValue(new Error('provider details stay private'));
    await app.register(adminComponentHealthRoutes, { pool: { query } as unknown as pg.Pool, traccarProbe: provider });
    try {
      const inspect = (role: string) => app.inject({ url: '/component-health', headers: { authorization: role } });
      expect((await inspect('DRIVER')).statusCode).toBe(403);
      expect(query).not.toHaveBeenCalled();
      const ready = await inspect('ADMIN');
      expect(ready.statusCode).toBe(200);
      expect(ready.json()).toMatchObject({ api: 'READY', database: 'READY', bridgeWriter: 'READY', traccarRest: 'NOT_READY' });
      expect(ready.body).not.toContain('provider details');
      query.mockRejectedValueOnce(new Error('db details stay private'));
      const down = await inspect('ADMIN');
      expect(down.statusCode).toBe(503);
      expect(down.json()).toMatchObject({ api: 'READY', database: 'UNKNOWN', bridgeWriter: 'UNKNOWN' });
      expect(down.body).not.toContain('db details');
      expect(provider).toHaveBeenCalledTimes(1);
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
