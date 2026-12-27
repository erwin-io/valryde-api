import Fastify from 'fastify';
import type { User } from '../src/domain/identity.js';
import type pg from 'pg';
import { expect, it, vi } from 'vitest';

import { ApiError } from '../src/lib/api-error.js';
import { mobileTrackingRoutes } from '../src/routes/mobile-tracking-routes.js';

const id = '903c14ad-1304-4f60-94af-909cabe43af1';
const actor = '43e39fdd-197c-4773-9711-f75171d5fdde';
const jeepney = '3e3754ca-f1f1-4057-9121-609bf004d923';
const at = new Date('2026-12-22T00:00:10Z');

it('enforces endpoint roles, does not disclose unknown scopes, and only returns allowlisted fields', async () => {
  const query = vi.fn();
  const app = Fastify();
  app.decorateRequest('currentUser', null);
  app.decorate('requireRoles', (...roles) => async (request, reply) => {
    const role = request.headers.authorization;
    if (role === undefined || !roles.some((allowed) => allowed === role)) {
      await reply.code(role === undefined ? 401 : 403).send();
      return;
    }
    request.currentUser = { id: actor, roles: [role] } as User;
  });
  app.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof ApiError)) { void reply.send(error); return; }
    void reply.code(error.statusCode).send({ error: {
      code: error.code, message: error.message, requestId: 'test',
    } });
  });
  await app.register(mobileTrackingRoutes, { prefix: '/api/tracking', pool: { query } as unknown as pg.Pool });
  try {
    const direction = '/api/tracking/route-directions/' + id + '/vehicles';
    const route = '/api/tracking/routes/' + id + '/vehicles';
    const group = '/api/tracking/groups/' + id + '/vehicles';
    const get = (url: string, authorization: string) => app.inject({ url, headers: { authorization } });
    expect((await app.inject(direction)).statusCode).toBe(401);
    expect((await get(direction, 'DRIVER')).statusCode).toBe(403);
    expect((await app.inject(route)).statusCode).toBe(401);
    expect((await get(route, 'DRIVER')).statusCode).toBe(403);
    expect((await get(group, 'COMMUTER')).statusCode).toBe(403);
    expect((await get(group, 'ADMIN')).statusCode).toBe(403);
    expect(query).not.toHaveBeenCalled();

    expect((await get('/api/tracking/me/vehicle','COMMUTER')).statusCode).toBe(403);
    expect((await get('/api/tracking/operator/vehicles','DRIVER')).statusCode).toBe(403);
    expect(query).not.toHaveBeenCalled();

    query.mockResolvedValueOnce({ rows: [{ authorized: false, snapshot_at: at, available: true }] });
    const denied = await get(group, 'DRIVER');
    expect(denied.statusCode).toBe(404);
    expect(denied.headers['cache-control']).toBe('no-store');
    expect(query.mock.calls[0]?.[1]).toEqual([id, actor, false, true, 1001]);

    query.mockResolvedValueOnce({ rows: [{ authorized: true, snapshot_at: at, available: false, jeepney_id: null }] });
    const unavailable = await get(group, 'OPERATOR');
    expect(unavailable.json()).toEqual({ schemaVersion: 1, scope: { kind: 'fleet-group', id },
      snapshotAt: at.toISOString(), availability: 'UNAVAILABLE', vehicles: [] });
    expect(query.mock.calls[1]?.[1]).toEqual([id, actor, true, false, 1001]);

    query.mockResolvedValueOnce({ rows: [{ authorized: true, snapshot_at: at, available: true, jeepney_id: jeepney,
      route_id: id, direction_id: id, latitude: 10, longitude: 123, fix_time: at, available_until: at, compliance: 'ON_ROUTE',
      heading: 0, traccar_device_id: 'private', plate_no: 'ABC 1234', color_hex: '#33aacc', operator_id: 'private', revision: 'private' }] });
    const allowed = await get(direction, 'COMMUTER');
    expect(allowed.headers['cache-control']).toBe('no-store');
    expect(allowed.json()).toEqual({ schemaVersion: 1, scope: { kind: 'route-direction', id },
      snapshotAt: at.toISOString(), availability: 'AVAILABLE', vehicles: [{
        jeepneyId: jeepney, routeId: id, directionId: id, routeCompliance: 'ON_ROUTE', availableUntil: at.toISOString(),
        plateNo: 'ABC 1234', colorHex: '#33AACC',
        position: { latitude: 10, longitude: 123, heading: 0, fixTime: at.toISOString() },
      }] });
    expect(query.mock.calls[2]?.[1]).toEqual([id, 1001]);
    expect(query.mock.calls[2]?.[0]).toContain('j.plate_no::text');
    const row = { authorized: true, snapshot_at: at, available: true, jeepney_id: jeepney,
      route_id: id, direction_id: id, latitude: 10, longitude: 123, fix_time: at, available_until: at, compliance: 'ON_ROUTE', heading: 0 };
    query.mockResolvedValueOnce({ rows: [{ ...row, plate_no: 'ABC 1234', color_hex: '#112233' }] });
    const fleet = await get(group, 'OPERATOR');
    expect(fleet.json<{ vehicles: unknown[] }>().vehicles[0]).toEqual({ jeepneyId: jeepney, routeId: id, directionId: id, routeCompliance: 'ON_ROUTE',
      availableUntil: at.toISOString(), position: { latitude: 10, longitude: 123, heading: 0, fixTime: at.toISOString() } });
    expect(query.mock.calls[3]?.[0]).not.toContain('j.plate_no::text');
    query.mockResolvedValueOnce({ rows: [{ ...row, plate_no: ' ', color_hex: 'invalid' }] });
    const invalidMetadata = await get(direction, 'COMMUTER');
    expect(invalidMetadata.json<{ vehicles: unknown[] }>().vehicles[0]).not.toHaveProperty('plateNo');
    expect(invalidMetadata.json<{ vehicles: unknown[] }>().vehicles[0]).not.toHaveProperty('colorHex');
    query.mockResolvedValueOnce({rows:[{...row,scope_id:jeepney}]});
    const own=await get('/api/tracking/me/vehicle','DRIVER');
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({scope:{kind:'driver-self',id:jeepney},vehicles:[{jeepneyId:jeepney,routeId:id}]});
    expect(query.mock.calls.at(-1)?.[1]).toEqual([actor,2]);
    query.mockResolvedValueOnce({rows:[{...row,plate_no:'ABC 1234',color_hex:'#112233',speed_kph:0}]});
    const wide=await get(route,'COMMUTER');
    expect(wide.statusCode).toBe(200);
    expect(wide.json()).toMatchObject({scope:{kind:'route',id},vehicles:[{jeepneyId:jeepney,routeId:id,plateNo:'ABC 1234',position:{speedKph:0}}]});
    expect(query.mock.calls.at(-1)?.[1]).toEqual([id,1001]);
    query.mockResolvedValueOnce({rows:[{authorized:false,snapshot_at:at,available:true}]});
    expect((await get(route,'COMMUTER')).statusCode).toBe(404);
  } finally { await app.close(); }
});
