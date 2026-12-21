import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { adminGeofenceRoutes } from '../src/routes/admin-geofence-routes.js';
import { AdminGeofenceService } from '../src/services/admin-geofence-service.js';
import { MemoryIdentityRepository } from './support/memory-identity-repository.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDatabase = databaseUrl === undefined ? describe.skip : describe;
const base = '/api/admin/geofences';
const circle = { type: 'Circle', center: [123.89, 10.3], radiusMeters: 150 };
const polygon = { type: 'Polygon', coordinates: [[[123, 10], [124, 10], [124, 11], [123, 10]]] };
type Geofence = Awaited<ReturnType<AdminGeofenceService['get']>>;
type ItemResponse = { geofence: Geofence };
type ListResponse = { geofences: Geofence[]; hasMore: boolean };
const invalidPolygon = { type: 'Polygon', coordinates: [[[123, 10], [124, 11], [124, 10], [123, 11], [123, 10]]] };

async function setup(db: Pick<pg.Pool, 'query'>) {
  const repository = new MemoryIdentityRepository();
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://unused',
    JWT_SECRET: 'test-only-geofence-secret-over-32-characters',
  });
  const app = await buildApp({ config, repository, logger: false });
  await app.register(adminGeofenceRoutes, { prefix: '/api', service: new AdminGeofenceService(db) });
  const createdAdmin = await repository.createUser({
    email: `${randomUUID()}@geofences.example.test`, displayName: 'Geofence Admin',
    passwordHash: null, emailVerifiedAt: new Date(), role: 'COMMUTER',
  });
  const admin = await repository.addRole(createdAdmin.id, 'ADMIN');
  const operator = await repository.createUser({
    email: `${randomUUID()}@geofences.example.test`, displayName: 'Geofence Operator',
    passwordHash: null, emailVerifiedAt: new Date(), role: 'OPERATOR',
  });
  const authorization = (u: typeof admin) => ({
    authorization: `Bearer ${app.jwt.sign({ type: 'access', sub: u.id, ver: u.credentialsVersion, roles: u.roles })}`,
  });
  return { app, admin, authorized: authorization(admin), forbidden: authorization(operator) };
}

describe('Admin geofence request boundaries', () => {
  it('rejects unauthenticated and non-Admin reads and writes before DB access', async () => {
    const { app, forbidden } = await setup({ query() { throw new Error('unexpected DB access'); } });
    try {
      for (const [method, url, payload] of [
        ['GET', base, undefined], ['GET', `${base}/${randomUUID()}`, undefined],
        ['POST', base, { name: 'Point', shape: circle }],
        ['PATCH', `${base}/${randomUUID()}`, { name: 'Renamed' }],
        ['DELETE', `${base}/${randomUUID()}`, undefined],
      ] as const) {
        const request = { method, url, ...(payload === undefined ? {} : { payload }) };
        expect((await app.inject(request)).statusCode).toBe(401);
        expect((await app.inject({ ...request, headers: forbidden })).statusCode).toBe(403);
      }
    } finally {
      await app.close();
    }
  });

  it('rejects invalid coordinates, radii, shapes, and request fields before DB access', async () => {
    const { app, authorized } = await setup({ query() { throw new Error('unexpected DB access'); } });
    try {
      for (const shape of [
        { ...circle, center: [181, 10] }, { ...circle, center: [123, 91] },
        { ...circle, radiusMeters: 0 }, { ...circle, radiusMeters: 100001 },
        { ...circle, unexpected: true }, { type: 'Polygon', coordinates: [[[0, 0], [1, 2], [0, 0]]] },
        { type: 'Polygon', coordinates: [[[123, 10], [124, 10], [124, 11], [123, 11]]] },
        { type: 'Polygon', coordinates: [[[179, 10], [-179, 10], [-179, 11], [179, 10]]] },
      ]) {
        const response = await app.inject({ method: 'POST', url: base, headers: authorized, payload: { name: 'Test', shape } });
        expect(response.statusCode, JSON.stringify(shape) + response.body).toBe(400);
        expect(response.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_ERROR');
      }
      expect((await app.inject({ method: 'POST', url: base, headers: authorized,
        payload: { name: '   ', shape: circle } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'PATCH', url: `${base}/${randomUUID()}`, headers: authorized,
        payload: {} })).statusCode).toBe(400);
      expect((await app.inject({ url: `${base}?limit=101`, headers: authorized })).statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describeDatabase('Admin geofences with PostgreSQL/PostGIS', () => {
  it('persists, updates, validates, paginates and archives geometry with atomic audit entries', async () => {
    const parsed = new URL(databaseUrl!);
    expect(['127.0.0.1', 'localhost', '[::1]']).toContain(parsed.hostname);
    expect(parsed.pathname).toBe('/valryde_test');
    const pool = new pg.Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${process.env.TEST_DATABASE_SCHEMA ?? 'dbo'},public`,
    });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { app, admin, authorized } = await setup(client);
      try {
        await client.query('INSERT INTO users(id, email, display_name) VALUES ($1, $2, $3)',
          [admin.id, admin.email, admin.displayName]);
        const create = await app.inject({ method: 'POST', url: base, headers: authorized,
          payload: { name: '  A circle  ', shape: circle } });
        expect(create.statusCode).toBe(201);
        const id = create.json<ItemResponse>().geofence.id;
        const itemUrl = `${base}/${id}`;
        expect(create.json<ItemResponse>().geofence).toMatchObject({ name: 'A circle', shape: circle, archivedAt: null });
        const row = await client.query('SELECT ST_SRID(shape) AS srid, GeometryType(shape) AS kind FROM admin_geofences WHERE id = $1', [id]);
        expect(row.rows).toEqual([{ srid: 4326, kind: 'POINT' }]);
        const edit = await app.inject({ method: 'PATCH', url: itemUrl, headers: authorized,
          payload: { name: 'B polygon', shape: polygon } });
        expect(edit.statusCode).toBe(200);
        expect(edit.json<ItemResponse>().geofence).toMatchObject({ name: 'B polygon', shape: polygon });
        const read = await app.inject({ url: itemUrl, headers: authorized });
        expect(read.json<ItemResponse>().geofence).toMatchObject({ id, shape: polygon });
        expect((await client.query('SELECT radius_meters FROM admin_geofences WHERE id = $1', [id])).rows)
          .toEqual([{ radius_meters: null }]);

        await client.query('SAVEPOINT invalid_polygon');
        const invalid = await app.inject({ method: 'PATCH', url: itemUrl, headers: authorized, payload: { shape: invalidPolygon } });
        await client.query('ROLLBACK TO SAVEPOINT invalid_polygon');
        expect(invalid.statusCode).toBe(400);
        expect((await app.inject({ url: itemUrl, headers: authorized })).json<ItemResponse>().geofence.shape).toEqual(polygon);

        const second = await app.inject({ method: 'POST', url: base, headers: authorized,
          payload: { name: 'Z circle', shape: circle } });
        expect(second.statusCode).toBe(201);
        expect((await app.inject({ url: `${base}?limit=1`, headers: authorized })).json())
          .toMatchObject({ hasMore: true, geofences: [{ id }] });
        expect((await app.inject({ url: `${base}?limit=1&offset=1`, headers: authorized })).json())
          .toMatchObject({ hasMore: false, geofences: [{ name: 'Z circle' }] });

        for (let i = 0; i < 2; i++) {
          const remove = await app.inject({ method: 'DELETE', url: itemUrl, headers: authorized });
          expect(remove.statusCode).toBe(204);
          expect(remove.body).toBe('');
        }
        const defaultList = await app.inject({ url: base, headers: authorized });
        expect(defaultList.json<ListResponse>().geofences).not.toContainEqual(expect.objectContaining({ id }));
        const allList = await app.inject({ url: `${base}?scope=all`, headers: authorized });
        expect(typeof allList.json<ListResponse>().geofences.find((g) => g.id === id)?.archivedAt).toBe('string');
        expect((await app.inject({ method: 'PATCH', url: itemUrl, headers: authorized,
          payload: { name: 'No edits after archive' } })).statusCode).toBe(409);
        expect((await app.inject({ url: `${base}/${randomUUID()}`, headers: authorized })).statusCode).toBe(404);
        const audit = await client.query<{ action: string }>('SELECT action FROM audit_logs WHERE actor_user_id = $1 AND entity_id = $2 ORDER BY action', [admin.id, id]);
        expect(audit.rows.map(({ action }) => action)).toEqual(['GEOFENCE_ARCHIVED', 'GEOFENCE_CREATED', 'GEOFENCE_UPDATED']);
      } finally {
        await app.close();
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  });
});
