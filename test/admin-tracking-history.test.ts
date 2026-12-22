import { describe, expect, it, vi } from 'vitest';

import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { User } from '../src/domain/identity.js';
import { adminTrackingHistoryRoutes } from '../src/routes/admin-tracking-history-routes.js';
import type { TrackingHistoryService } from '../src/tracking/tracking-history-service.js';
import { TraccarError } from '../src/tracking/traccar-client.js';
import { MemoryIdentityRepository } from './support/memory-identity-repository.js';

const vehicleId = 'da8bcbcf-b76e-404b-905d-9713bc4fe883';
const base = `/api/admin/tracking/jeepneys/${vehicleId}/history`;
const from = '2026-10-19T00:00:00.000Z', to = '2026-10-19T01:00:00.000Z';
const validQuery = `?from=${from}&to=${to}`;
type Positions = Awaited<ReturnType<TrackingHistoryService['history']>>;
const point = {
  jeepneyId: vehicleId, latitude: 10.3, longitude: 123.89,
  fixTime: from, serverTime: from, deviceTime: from, heading: 90, speedKph: 10,
};

async function setup(service: Pick<TrackingHistoryService, 'history'> | undefined) {
  const repository = new MemoryIdentityRepository();
  const config = loadConfig({ DATABASE_URL: 'postgresql://unused',
    JWT_SECRET: 'test-only-geofence-secret-over-32-characters', NODE_ENV: 'test' });
  const app = await buildApp({ config, repository, logger: false });
  await app.register(adminTrackingHistoryRoutes, { prefix: '/api', service });
  const operator = await repository.createUser({ email: 'operator@example.test', role: 'OPERATOR',
    passwordHash: null, emailVerifiedAt: new Date(), displayName: 'Operator' });
  const account = await repository.createUser({ email: 'admin@example.test', role: 'COMMUTER',
    passwordHash: null, emailVerifiedAt: new Date(), displayName: 'Admin' });
  const admin = await repository.addRole(account.id, 'ADMIN');
  const headers = (u: User) => ({ authorization: `Bearer ${app.jwt.sign({ type: 'access', sub: u.id, ver: u.credentialsVersion, roles: u.roles })}` });
  return { app, authorized: headers(admin), forbidden: headers(operator) };
}

describe('Admin position history HTTP contract', () => {
  it('requires Admin and validates the time window and limits before provider work', async () => {
    const history = vi.fn<TrackingHistoryService['history']>();
    const { app, authorized, forbidden } = await setup({ history });
    try {
      expect((await app.inject({ url: base + validQuery })).statusCode).toBe(401);
      expect((await app.inject({ url: base + validQuery, headers: forbidden })).statusCode).toBe(403);
      for (const suffix of [
        '?from=bad&to=bad', `?from=${to}&to=${from}`,
        `?from=${from}&to=2026-10-20T00:00:00.001Z`, validQuery + '&limit=251',
        validQuery + '&offset=12001',
      ]) expect((await app.inject({ url: base + suffix, headers: authorized })).statusCode).toBe(400);
      expect(history).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('returns stable bounded pages and strips provider-only fields via response schema', async () => {
    const data = [{ ...point, deviceId: 1234 }, { ...point, longitude: 123.91 }, { ...point, longitude: 123.92 }];
    const history = vi.fn<TrackingHistoryService['history']>().mockResolvedValue(data);
    const { app, authorized } = await setup({ history });
    try {
      const first = await app.inject({ url: base + validQuery + '&limit=2', headers: authorized });
      expect(first.statusCode).toBe(200);
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.json()).toEqual({ positions: [point, { ...point, longitude: 123.91 }], nextOffset: 2 });
      const second = await app.inject({ url: base + validQuery + '&limit=2&offset=2', headers: authorized });
      expect(second.json()).toEqual({ positions: [{ ...point, longitude: 123.92 }], nextOffset: null });
      expect(history.mock.calls[0]?.[0].roles).toContain('ADMIN');
      expect(history.mock.calls[0]?.slice(1)).toEqual([vehicleId, { from, to }]);
    } finally { await app.close(); }
  });

  it('distinguishes intentionally disabled history, provider outages and a successful empty result', async () => {
    let controls = await setup(undefined);
    try {
      const disabled = await controls.app.inject({ url: base + validQuery, headers: controls.authorized });
      expect(disabled.statusCode).toBe(503);
      expect(disabled.json()).toMatchObject({ error: { code: 'TRACKING_HISTORY_UNAVAILABLE' } });
    } finally { await controls.app.close(); }
    const history = vi.fn<TrackingHistoryService['history']>()
      .mockRejectedValueOnce(new TraccarError('AUTHENTICATION'))
      .mockResolvedValueOnce([] as Positions);
    controls = await setup({ history });
    try {
      const unavailable = await controls.app.inject({ url: base + validQuery, headers: controls.authorized });
      expect(unavailable.statusCode).toBe(503);
      expect(unavailable.body).not.toMatch(/AUTHENTICATION|Traccar/);
      const empty = await controls.app.inject({ url: base + validQuery, headers: controls.authorized });
      expect(empty.statusCode).toBe(200);
      expect(empty.json()).toEqual({ positions: [], nextOffset: null });
    } finally { await controls.app.close(); }
  });
});
