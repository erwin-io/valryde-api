import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';

import { requestLogSerializer } from '../src/app.js';
import { explorerCities } from '../src/data/metro-cebu-boundaries.js';
import { ApiError } from '../src/lib/api-error.js';
import { transitExplorerRoutes } from '../src/routes/transit-explorer-routes.js';
import type { ExplorerInput } from '../src/services/transit-explorer-service.js';

describe('transit explorer request contract', () => {
  const app = Fastify({ logger: false });
  const calls: ExplorerInput[] = [];

  beforeAll(async () => {
    app.setErrorHandler((error, request, reply) => {
      if (error instanceof ApiError) {
        return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message, requestId: request.id } });
      }
      return reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', requestId: request.id } });
    });
    const explorer = { explore: async (input: ExplorerInput) => {
      calls.push(input);
      return { routes: [], total: 0 };
    } };
    await app.register(transitExplorerRoutes, { prefix: '/api', explorer });
  });
  afterAll(async () => app.close());

  it('uses public catalogue mode and bounded pagination by default', async () => {
    const response = await app.inject('/api/transit-routes/explore');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ routes: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } });
    expect(calls.at(-1)).toEqual({ scope: { mode: 'all' }, page: 1, pageSize: 20 });
  });

  it('parses nearby and viewport without persisting input', async () => {
    expect((await app.inject('/api/transit-routes/explore?mode=nearby&lat=10.3&lng=123.9')).statusCode).toBe(200);
    expect(calls.at(-1)?.scope).toEqual({ mode: 'nearby', lat: 10.3, lng: 123.9, radiusM: 1000 });
    expect((await app.inject('/api/transit-routes/explore?mode=viewport&west=123.5&south=10&east=124&north=10.5')).statusCode).toBe(200);
    expect(calls.at(-1)?.scope).toEqual({ mode: 'viewport', west: 123.5, south: 10, east: 124, north: 10.5 });
    expect(requestLogSerializer({ method:'GET', url:'/api/transit-routes/explore?mode=nearby&lat=10.3&lng=123.9&q=home', hostname:'example', ip:'127.0.0.1' }).url)
      .toBe('/api/transit-routes/explore');
  });

  it('lists precisely nine Cebu city and municipality options with license and provenance, and no polygon in DTO', async () => {
    const response = await app.inject('/api/transit-routes/cities');
    expect(response.statusCode).toBe(200);
    const result = response.json<{ cities: Array<{ id: string; bounds: number[] }>; source: Record<string,string> }>();
    expect(result.cities.map(({ id }) => id).sort()).toEqual(
      ['cebu-city','consolacion','cordova','lapu-lapu','liloan','mandaue','minglanilla','naga','talisay']);
    expect(result.source.date).toBe('2020');
    expect(result.source.license).toContain('CC BY 3.0 IGO');
    expect(result.source.attribution).toContain('NAMRIA');
    expect(result.source.attribution).toContain('simplified');
    for (const city of result.cities) {
      expect(city.bounds).toHaveLength(4);
      expect(city).not.toHaveProperty('boundaryGeoJson');
      expect((await app.inject(`/api/transit-routes/explore?mode=city&cityId=${city.id}`)).statusCode).toBe(200);
      const scope = calls.at(-1)?.scope;
      expect(scope?.mode === 'city' && scope.city).toEqual(explorerCities.find(({ id }) => id === city.id));
    }
  });

  it.each([
    'mode=bad', 'mode=nearby', 'mode=nearby&lat=10.3', 'mode=nearby&lat=2&lng=123.9',
    'mode=nearby&lat=10.3&lng=123.9&radiusM=5001',
    'mode=nearby&lat=10.3&lng=123.9&cityId=cebu-city',
    'mode=city&cityId=unknown', 'mode=city', 'mode=all&lat=10.3',
    'mode=viewport&west=123&south=10&east=124',
    'mode=viewport&west=123&south=10&east=122&north=11',
    'mode=viewport&west=116&south=10&east=120&north=11',
    'mode=viewport&west=123&south=10&east=124&north=10',
    'mode=viewport&west=123&south=10&east=124&north=13',
    'page=0', 'page=1001', 'pageSize=51',
  ])('rejects invalid or excessive request: %s', async (query) => {
    const before = calls.length;
    expect((await app.inject(`/api/transit-routes/explore?${query}`)).statusCode).toBe(400);
    expect(calls).toHaveLength(before);
  });
});
