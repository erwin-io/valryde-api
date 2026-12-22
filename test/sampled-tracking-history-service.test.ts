import { describe, expect, it, vi } from 'vitest';

import type { User } from '../src/domain/identity.js';
import { ApiError } from '../src/lib/api-error.js';
import { SampledTrackingHistoryService } from '../src/tracking/tracking-history-service.js';

const range = { from: '2026-12-22T00:00:00Z', to: '2026-12-22T01:00:00Z' };
const admin: User = {
  id: 'test-user', email: 'sample@example.test', displayName: 'Test', roles: ['ADMIN'],
  passwordHash: null, status: 'ACTIVE', emailVerifiedAt: new Date(), credentialsVersion: 1,
  createdAt: new Date(), updatedAt: new Date(),
};

function fixture() {
  const mapping = { id: 'mapping-1', uniqueId: 'provider-private', mappedAt: '2026-12-22T00:01:00.000Z' };
  const mappings = { currentMappingForJeepney: vi.fn().mockResolvedValue(mapping) };
  const visibility = { assertCanReadPrivateTracking: vi.fn().mockResolvedValue(undefined) };
  const query = vi.fn().mockResolvedValue({ rows: [{
    latitude: 10.3, longitude: 123.9, speed_kph: 30, heading: 80,
    fix_time: new Date('2026-12-22T00:02:07Z'), device_time: new Date('2026-12-22T00:02:06Z'),
    server_time: new Date('2026-12-22T00:02:09Z'), id: 'private',
  }] });
  return { mapping, mappings, visibility, query, service: new SampledTrackingHistoryService({ query }, visibility, mappings) };
}

describe('MVP sampled history authorization and failure semantics', () => {
  it('clamps to current mapping and returns measured timestamps, no provider identifiers', async () => {
    const f = fixture();
    expect(await f.service.history(admin, 'vehicle', range)).toEqual([{
      jeepneyId: 'vehicle', latitude: 10.3, longitude: 123.9, speedKph: 30, heading: 80,
      fixTime: '2026-12-22T00:02:07.000Z', deviceTime: '2026-12-22T00:02:06.000Z',
      serverTime: '2026-12-22T00:02:09.000Z',
    }]);
    expect(f.query.mock.calls[0]?.[1]).toEqual(['vehicle', f.mapping.id, f.mapping.mappedAt, f.mapping.mappedAt, range.to]);
    expect(f.visibility.assertCanReadPrivateTracking).toHaveBeenCalledTimes(2);
  });

  it('fails closed after mapping or authorization changes during read', async () => {
    const f = fixture();
    f.mappings.currentMappingForJeepney.mockResolvedValueOnce(f.mapping)
      .mockResolvedValueOnce({ ...f.mapping, id: 'new-mapping' });
    await expect(f.service.history(admin, 'vehicle', range)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    f.visibility.assertCanReadPrivateTracking.mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN', 'Revoked'));
    await expect(f.service.history(admin, 'vehicle', range)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('does not conflate database outages or missing sample schema with empty history', async () => {
    const f = fixture();
    f.mappings.currentMappingForJeepney.mockResolvedValue(null);
    f.query.mockRejectedValueOnce(new Error('missing schema'));
    await expect(f.service.history(admin, 'vehicle', range)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(f.service.history(admin, 'vehicle', range)).resolves.toEqual([]);
  });

  it('rejects inactive users and oversized windows before reads', async () => {
    const f = fixture();
    await expect(f.service.history({ ...admin, status: 'DISABLED' }, 'vehicle', range)).rejects.toMatchObject({ statusCode: 403 });
    await expect(f.service.history(admin, 'vehicle', { ...range, to: '2026-12-24T00:00:00Z' }))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(f.query).not.toHaveBeenCalled();
    expect(f.mappings.currentMappingForJeepney).not.toHaveBeenCalled();
  });
});
