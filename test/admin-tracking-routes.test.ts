import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../src/lib/api-error.js';
import { adminTrackingRoutes } from '../src/routes/admin-tracking-routes.js';

const vehicleId = '3e3754ca-f1f1-4057-9121-609bf004d923';
const eventId = '43e39fdd-197c-4773-9711-f75171d5fdde';
const directionId = '903c14ad-1304-4f60-94af-909cabe43af1';
const routeId = 'beef171a-1400-4aa0-8f00-babc23248cbc';
const now = new Date('2026-12-22T00:00:10Z');
const before = new Date('2026-12-22T00:00:00Z');
const later = new Date('2026-12-22T00:00:30Z');
const live = {
  jeepney_id: vehicleId, plate_no: 'FIXTURE', color_hex: '#112233', operator_id: null,
  route_id: routeId, active_direction_ids: [directionId], route_direction_id: directionId, revision: '9007199254740993',
  context_current: true, lease_current: true, fresh: true, fix_not_future: true, db_now: now,
  fix_time: before, available_until: later, latitude: 10.5, longitude: 123.9,
  speed_kph: 20, heading: 0, tracker_status: 'ONLINE', motion_status: 'MOVING',
  route_compliance: 'OFF_ROUTE', distance_m: 120, traccar_device_id: 'never-serialize',
};

describe('Admin tracking routes and privacy', () => {
  const query = vi.fn();
  let app: FastifyInstance | undefined;
  const prefix = '/api/admin/tracking';

  async function boot() {
    const instance = Fastify();
    app = instance;
    instance.setErrorHandler((err, _request, reply) => {
      if (err instanceof ApiError) {
        void reply.code(err.statusCode).send({ error: { code: err.code, message: err.message, requestId: 'fixture' } });
      } else {
        void reply.send(err);
      }
    });
    instance.decorate('requireRoles', (...roles: string[]) => async (request: FastifyRequest, reply: FastifyReply) => {
      const role = request.headers.authorization;
      if (role === undefined) {
        await reply.code(401).send({ error: { code: 'AUTH_REQUIRED', message: 'Required', requestId: 'fixture' } });
      } else if (!roles.includes(role)) {
        await reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'Forbidden', requestId: 'fixture' } });
      }
    });
    await instance.register(adminTrackingRoutes, { prefix, pool: { query } as unknown as pg.Pool });
    return instance;
  }

  afterEach(async () => { await app?.close(); query.mockReset(); });

  it('does not touch the DB for unauthenticated or non-Admin callers', async () => {
    const api = await boot();
    expect((await api.inject(prefix + '/vehicles')).statusCode).toBe(401);
    expect((await api.inject({ url: prefix + '/vehicles', headers: { authorization: 'DRIVER' } })).statusCode).toBe(403);
    expect(query).not.toHaveBeenCalled();
  });

  it('uses private snapshots, exposes exact revisions, and omits provider identifiers', async () => {
    const api = await boot();
    query.mockResolvedValueOnce({ rows: [live] });
    const response = await api.inject({ url: prefix + '/vehicles', headers: { authorization: 'ADMIN' } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({ summary: { total: 1, online: 1, current: 1, offRoute: 1 },
      vehicles: [{ jeepneyId: vehicleId, stateRevision: '9007199254740993', locationStatus: 'CURRENT',
        routeCompliance: 'OFF_ROUTE', position: { latitude: 10.5 } }] });
    expect(response.body).not.toContain('traccar');
    expect(response.body).not.toContain('never-serialize');
  });

  it.each([
    [{ fresh: false }, 'LAST_KNOWN', 'ONLINE'],
    [{ lease_current: false }, 'LAST_KNOWN', 'UNKNOWN'],
    [{ context_current: false }, 'NONE', 'UNKNOWN'],
    [{ fix_time: later, fix_not_future: false }, 'NONE', 'ONLINE'],
  ])('does not show inactive positions as current: %o', async (patch, locationStatus, trackerStatus) => {
    const api = await boot();
    query.mockResolvedValueOnce({ rows: [{ ...live, ...patch }] });
    const res = await api.inject({ url: prefix + '/vehicles/' + vehicleId, headers: { authorization: 'ADMIN' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ vehicle: { locationStatus, trackerStatus, motionStatus: 'UNKNOWN',
      routeCompliance: 'UNKNOWN', availableUntil: null } });
    if (locationStatus === 'NONE') expect(res.json<{ vehicle: { position: unknown } }>().vehicle.position).toBeNull();
  });

  it('retains a measured route-wide deviation without inventing an observed direction', async () => {
    const api=await boot();
    query.mockResolvedValueOnce({rows:[{...live,route_direction_id:null}]});
    const response=await api.inject({url:prefix+'/vehicles',headers:{authorization:'ADMIN'}});
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({vehicles:[{routeId,directionId:null,routeCompliance:'OFF_ROUTE',deviationDistanceM:120}]});
  });

  it('validates and limits compliance history, exposing no provider or mapping identifiers', async () => {
    const api = await boot();
    const url = prefix + '/compliance-events?from=2026-12-01T00:00:00Z&to=2026-12-22T00:00:00Z&limit=1';
    const headers = { authorization: 'ADMIN' };
    expect((await api.inject({ url: url.replace('12-01', '10-01'), headers })).statusCode).toBe(400);
    expect(query).not.toHaveBeenCalled();
    const event = { id: eventId, jeepney_id: vehicleId, route_id: routeId, route_direction_id: directionId,
      event_type: 'ROUTE_DEVIATION', state_revision: '2', fix_time: before, distance_m: 120,
      corridor_m: 100, traccar_position_id: 'not-in-contract', mapping_id: 'not-in-contract',
    };
    query.mockResolvedValueOnce({ rows: [event, event] });
    const response = await api.inject({ url, headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ nextOffset: 1, events: [{ id: eventId, jeepneyId: vehicleId,
      routeId, directionId, type: 'ROUTE_DEVIATION', stateRevision: '2', fixTime: before.toISOString(),
      distanceM: 120, corridorM: 100 }] });
  });
});
