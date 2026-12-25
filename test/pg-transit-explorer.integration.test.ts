import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import { explorerCities } from '../src/data/metro-cebu-boundaries.js';
import type { ExplorerRoute } from '../src/services/transit-explorer-service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const databaseSchema = process.env.TEST_DATABASE_SCHEMA ?? 'dbo';
const describeDatabase = databaseUrl === undefined ? describe.skip : describe;

describeDatabase('spatial catalogue with PostgreSQL/PostGIS', () => {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    options: `-c search_path=${databaseSchema},public`,
  });
  const config: AppConfig = {
    environment: 'test',
    host: '127.0.0.1',
    port: 3000,
    logLevel: 'silent',
    corsOrigins: [],
    databaseUrl: databaseUrl ?? 'postgresql://unused',
    databaseSsl: false,
    databaseSchema,
    jwtSecret: 'transit-explorer-test-secret-at-least-32-characters',
    jwtIssuer: 'valryde-api-test',
    jwtAudience: 'valryde-test-clients',
    accessTokenTtlSeconds: 900,
    refreshTokenTtlDays: 30,
    authChallengeTtlMinutes: 30,
    authResendCooldownSeconds: 60,
    googleClientIds: [],
    email: { deliveryMode: 'disabled' },
  };
  const prefix = `TEST-EXP-${randomUUID().slice(0, 8).toUpperCase()}`;
  const routeIds: string[] = [];
  let app: Awaited<ReturnType<typeof buildApp>>;
  let active: string;
  let other: string;
  let empty: string;
  let forward: string;
  let reverse: string;
  let draftDirection: string;
  let onlyDraft: string;
  let inactive: string;
  let outsideCityInsideBbox: string;
  let insideCity: string;

  async function route(code: string, status = 'ACTIVE'): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO transit_routes(route_code, public_name, route_color_hex, status)
       VALUES ($1, $2, '#43A047', $3::record_status) RETURNING id`,
      [`${prefix}-${code}`, `Explore ${prefix} ${code}`, status],
    );
    const id = result.rows[0]!.id;
    routeIds.push(id);
    return id;
  }

  async function direction(id: string, label: string, line: number[][], status = 'ACTIVE') {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO route_directions(route_id, direction_label, origin_name, destination_name, geometry, status)
       VALUES ($1, $2, 'Origin', 'Destination', ST_SetSRID(ST_GeomFromGeoJSON($3), 4326), $4::record_status)
       RETURNING id`,
      [id, label, JSON.stringify({ type: 'LineString', coordinates: line }), status],
    );
    return result.rows[0]!.id;
  }

  const street = [[118.7, 9.5], [118.74, 9.5]];
  beforeAll(async () => {
    app = await buildApp({ config, logger: false });
    active = await route('01');
    forward = await direction(active, 'A eastbound', street);
    reverse = await direction(active, 'B westbound', [...street].reverse());
    draftDirection = await direction(active, 'C draft', street, 'DRAFT');
    other = await route('02');
    await direction(other, 'Other', [[118.7, 9.502], [118.74, 9.502]]);
    empty = await route('03');
    inactive = await route('04', 'INACTIVE');
    await direction(inactive, 'Inactive route', street);
    onlyDraft = await route('05');
    await direction(onlyDraft, 'Inactive direction', street, 'INACTIVE');

    const city = explorerCities.find(({ id }) => id === 'cebu-city')!;
    // Guaranteed point-in-polygon vs bbox-only fixture using actual bundled city polygons.
    const probes = await pool.query<{ inside: number[]; outside: number[] }>(
      `WITH area AS (SELECT ST_SetSRID(ST_GeomFromGeoJSON($1),4326) AS geom),
            interior AS (SELECT ST_PointOnSurface(geom) AS point FROM area),
            exterior AS (SELECT ST_PointOnSurface(ST_Difference(ST_Envelope(geom),geom)) AS point FROM area)
       SELECT ARRAY[ST_X(interior.point),ST_Y(interior.point)] AS inside,
              ARRAY[ST_X(exterior.point),ST_Y(exterior.point)] AS outside
       FROM interior,exterior`, [city.boundaryGeoJson]);
    const probe = probes.rows[0]!;
    const tinyLine = (p: number[]) => [p, [p[0]! + 0.000001, p[1]!]];
    insideCity = await route('INSIDE');
    await direction(insideCity, 'Inside', tinyLine(probe.inside));
    outsideCityInsideBbox = await route('OUTSIDE');
    await direction(outsideCityInsideBbox, 'Outside', tinyLine(probe.outside));
  });

  afterAll(async () => {
    if (routeIds.length > 0) {
      await pool.query('DELETE FROM route_directions WHERE route_id = ANY($1::uuid[])', [routeIds]);
      await pool.query('DELETE FROM transit_routes WHERE id = ANY($1::uuid[])', [routeIds]);
    }
    await app.close();
    await pool.end();
  });

  async function explore(query: Record<string, string> = {}) {
    return app.inject({ method:'GET', url: '/api/transit-routes/explore?' + new URLSearchParams({ q:prefix, ...query }).toString() });
  }
  type Response = { routes: ExplorerRoute[]; pagination: { total: number; totalPages: number; page: number; pageSize: number } };

  it('lists only active route summaries, including no-direction and no-vehicle routes', async () => {
    const response = await explore();
    expect(response.statusCode).toBe(200);
    const body = response.json<Response>();
    expect(body.routes.map(({ id }) => id)).toEqual([active, other, empty, onlyDraft, insideCity, outsideCityInsideBbox]);
    expect(body.routes.find(({ id }) => id === active)?.directions.map(({ id }) => id)).toEqual([forward, reverse]);
    expect(body.routes.find(({ id }) => id === active)?.directions.map(({ id }) => id)).not.toContain(draftDirection);
    expect(body.routes.find(({ id }) => id === empty)?.directions).toEqual([]);
    expect(body.routes[0]).not.toHaveProperty('geometry');
    expect(body.routes[0]?.directions[0]).not.toHaveProperty('geometry');
    expect(body.routes.every(({ distanceM }) => distanceM === null)).toBe(true);
  });

  it('nearby mode spatially deduplicates directions, orders by distance and preserves radius/fresh catalogue boundary', async () => {
    const response = await explore({ mode:'nearby', lat:'9.5005', lng:'118.72', radiusM:'300' });
    expect(response.statusCode).toBe(200);
    const body = response.json<Response>();
    expect(body.routes.map(({ id }) => id)).toEqual([active, other]);
    expect(body.routes[0]?.distanceM).toBeGreaterThan(50);
    expect(body.routes[0]?.distanceM).toBeLessThan(60);
    expect(body.routes[1]?.distanceM).toBeGreaterThan(150);
    const narrow = await explore({ mode:'nearby', lat:'9.5005', lng:'118.72', radiusM:'100' });
    expect(narrow.json<Response>().routes.map(({ id }) => id)).toEqual([active]);
  });

  it('filters actual city polygon rather than envelope and validates all nine geometries in PostGIS', async () => {
    const response = await explore({ mode:'city', cityId:'cebu-city' });
    expect(response.statusCode).toBe(200);
    expect(response.json<Response>().routes.map(({ id }) => id)).toEqual([insideCity]);
    const { bounds } = explorerCities.find(({ id }) => id === 'cebu-city')!;
    const bbox = await explore({ mode:'viewport', west:String(bounds[0]), south:String(bounds[1]), east:String(bounds[2]), north:String(bounds[3]) });
    expect(bbox.json<Response>().routes.map(({ id }) => id)).toEqual([insideCity, outsideCityInsideBbox]);
    for (const city of explorerCities) {
      const result = await pool.query<{ valid: boolean; area: number }>(
        'SELECT ST_IsValid(geom) AS valid, ST_Area(geom::geography) AS area FROM (SELECT ST_SetSRID(ST_GeomFromGeoJSON($1),4326) AS geom) area',
        [city.boundaryGeoJson],
      );
      expect(result.rows[0]?.valid, city.name).toBe(true);
      expect(result.rows[0]?.area, city.name).toBeGreaterThan(0);
      expect((await explore({ mode:'city', cityId:city.id })).statusCode, city.name).toBe(200);
    }
  });

  it('rate-limits catalogue requests to 30 per minute per source IP', async () => {
    const url = '/api/transit-routes/explore?' + new URLSearchParams({ q: prefix, pageSize:'1' }).toString();
    for (let i=0;i<30;i++) {
      expect((await app.inject({ method:'GET', url, remoteAddress:'198.51.100.20' })).statusCode).toBe(200);
    }
    const limited = await app.inject({ method:'GET', url, remoteAddress:'198.51.100.20' });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error:{ code:'RATE_LIMITED' } });
    expect((await app.inject({ method:'GET', url, remoteAddress:'198.51.100.21' })).statusCode).toBe(200);
  });

  it('search is literal, exact code first and pagination stable with total on empty pages', async () => {
    const search = await explore({ q: `${prefix}-02` });
    expect(search.statusCode).toBe(200);
    expect(search.json<Response>().routes.map(({ id }) => id)).toEqual([other]);
    expect((await explore({ q: '%' })).json<Response>().routes).toEqual([]);
    const first = (await explore({ page:'1', pageSize:'2' })).json<Response>();
    const second = (await explore({ page:'2', pageSize:'2' })).json<Response>();
    const last = (await explore({ page:'4', pageSize:'2' })).json<Response>();
    expect(first.routes.map(({ id }) => id)).toEqual([active, other]);
    expect(second.routes.map(({ id }) => id)).toEqual([empty, onlyDraft]);
    expect(first.pagination).toEqual({ page:1, pageSize:2, total:6, totalPages:3 });
    expect(last).toEqual({ routes:[], pagination:{ page:4, pageSize:2, total:6, totalPages:3 } });
  });
});
