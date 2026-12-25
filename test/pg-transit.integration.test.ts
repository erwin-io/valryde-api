import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import type { User } from '../src/domain/identity.js';
import { PgIdentityRepository } from '../src/repositories/pg-identity-repository.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const databaseSchema = process.env.TEST_DATABASE_SCHEMA ?? 'dbo';
const describeDatabase = databaseUrl === undefined ? describe.skip : describe;

describeDatabase('transit route API with PostgreSQL and PostGIS', () => {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    options: `-c search_path=${databaseSchema},public`,
  });
  const repository = new PgIdentityRepository(pool);
  const userIds: string[] = [];
  const routeIds: string[] = [];
  let unrelatedRouteId: string | undefined;
  let unrelatedDirectionId: string | undefined;
  const config: AppConfig = {
    environment: 'test',
    host: '127.0.0.1',
    port: 3000,
    logLevel: 'silent',
    corsOrigins: [],
    databaseUrl: databaseUrl ?? 'postgresql://unused',
    databaseSsl: false,
    databaseSchema,
    jwtSecret: 'transit-integration-secret-at-least-32-characters',
    jwtIssuer: 'valryde-api-test',
    jwtAudience: 'valryde-test-clients',
    accessTokenTtlSeconds: 900,
    refreshTokenTtlDays: 30,
    authChallengeTtlMinutes: 30,
    authResendCooldownSeconds: 60,
    googleClientIds: [],
    email: { deliveryMode: 'disabled' },
  };
  let app: Awaited<ReturnType<typeof buildApp>>;
  let admin: User;
  let operatorA: User;
  let operatorB: User;

  beforeAll(async () => {
    app = await buildApp({ config, logger: false });
    const adminBase = await createUser('COMMUTER', 'Route Admin');
    admin = await repository.addRole(adminBase.id, 'ADMIN');
    operatorA = await createUser('OPERATOR', 'Route Operator A');
    operatorB = await createUser('OPERATOR', 'Route Operator B');
    // Simulate another test worker's concurrently seeded TEST-* fixtures.
    // The suite's own cleanup must never delete this unrelated route/direction.
    const unrelatedRoute = await pool.query<{ id: string }>(
      `INSERT INTO transit_routes(route_code, public_name, route_color_hex)
       VALUES ($1, 'Independent test fixture', '#123456') RETURNING id`,
      [`TEST-UNRELATED-${randomUUID()}`],
    );
    unrelatedRouteId = unrelatedRoute.rows[0]!.id;
    const unrelatedDirection = await pool.query<{ id: string }>(
      `INSERT INTO route_directions(route_id, direction_label, origin_name,
        destination_name, geometry)
       VALUES ($1,'Independent','Origin','Destination',
               ST_SetSRID(ST_MakeLine(ST_MakePoint(123.8,10.2),ST_MakePoint(123.9,10.3)),4326))
       RETURNING id`,
      [unrelatedRouteId],
    );
    unrelatedDirectionId = unrelatedDirection.rows[0]!.id;
  });

  afterAll(async () => {
    try {
      if (userIds.length > 0) {
        await pool.query('DELETE FROM audit_logs WHERE actor_user_id = ANY($1::uuid[])', [userIds]);
        await pool.query(
          'DELETE FROM vehicle_route_assignments WHERE assigned_by_user_id = ANY($1::uuid[])',
          [userIds],
        );
        await pool.query('DELETE FROM jeepneys WHERE created_by_user_id = ANY($1::uuid[])', [userIds]);
        // Cleanup by captured primary keys, not a shared TEST-* route-code wildcard.
        // Other suites execute concurrently against the same disposable database.
        await pool.query('DELETE FROM route_directions WHERE route_id = ANY($1::uuid[])', [routeIds]);
        await pool.query('DELETE FROM transit_routes WHERE id = ANY($1::uuid[])', [routeIds]);
        await pool.query('DELETE FROM operators WHERE owner_user_id = ANY($1::uuid[])', [userIds]);
        await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
      }
      if (unrelatedRouteId !== undefined && unrelatedDirectionId !== undefined) {
        const unrelated = await pool.query<{ id: string; direction_id: string }>(
          `SELECT tr.id, rd.id AS direction_id FROM transit_routes tr
           JOIN route_directions rd ON rd.route_id = tr.id
           WHERE tr.id = $1 AND rd.id = $2`,
          [unrelatedRouteId, unrelatedDirectionId],
        );
        expect(unrelated.rows).toEqual([{ id: unrelatedRouteId, direction_id: unrelatedDirectionId }]);
      }
    } finally {
      // Remove the independent sentinel only after checking that it survived.
      if (unrelatedRouteId !== undefined) {
        await pool.query('DELETE FROM route_directions WHERE route_id = $1', [unrelatedRouteId]);
        await pool.query('DELETE FROM transit_routes WHERE id = $1', [unrelatedRouteId]);
      }
      await app?.close();
      await pool.end();
    }
  });

  it('restricts canonical geometry to Admin and assignments to operator ownership', async () => {
    const suffix = randomUUID().slice(0, 8).toUpperCase();
    const adminToken = token(admin);
    const operatorAToken = token(operatorA);
    const operatorBToken = token(operatorB);

    const deniedRoute = await app.inject({
      method: 'POST',
      url: '/api/admin/transit-routes',
      headers: auth(operatorAToken),
      payload: {
        routeCode: `TEST-DENIED-${suffix}`,
        publicName: 'Denied',
        routeColorHex: '#AA0000',
      },
    });
    expect(deniedRoute.statusCode).toBe(403);

    const routeResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/transit-routes',
      headers: auth(adminToken),
      payload: {
        routeCode: `TEST-${suffix}`,
        publicName: `Bulacao to Colon ${suffix}`,
        routeColorHex: '#12AB34',
      },
    });
    expect(routeResponse.statusCode).toBe(201);
    const routeId = routeResponse.json<{ route: { id: string } }>().route.id;
    routeIds.push(routeId);

    const base=`/api/admin/transit-routes/${routeId}/plans`;
    const list=await app.inject({method:'GET',url:base,headers:auth(adminToken)});
    expect(list.statusCode).toBe(200);
    let plan=list.json<{plans:Array<{id:string;revision:number}>}>().plans[0]!;
    expect((await app.inject({method:'POST',url:`/api/admin/transit-routes/${routeId}/directions`,headers:auth(adminToken),payload:{directionLabel:'Legacy',originName:'Bulacao',destinationName:'Colon',geometry:{type:'LineString',coordinates:[[123.86,10.26],[123.9,10.3]]}}})).json()).toMatchObject({error:{code:'PLAN_EDIT_REQUIRED'}});
    const invalidGeometry = await app.inject({method:'POST',url:`${base}/${plan.id}/directions`,headers:auth(adminToken),payload:{expectedRevision:plan.revision,directionLabel:'Outbound',originName:'Bulacao',destinationName:'Colon',geometry:{type:'LineString',coordinates:[[200,10],[123.9,10.3]]}}});
    expect(invalidGeometry.statusCode).toBe(400);
    const outbound=await app.inject({method:'POST',url:`${base}/${plan.id}/directions`,headers:auth(adminToken),payload:{expectedRevision:plan.revision,directionLabel:'Outbound',originName:'Bulacao',destinationName:'Colon',geometry:{type:'LineString',coordinates:[[123.86,10.26],[123.9,10.3]]},corridorM:100}});
    expect(outbound.statusCode).toBe(200);
    const od=outbound.json<{plan:{id:string;revision:number;directions:Array<{id:string;directionId:string}>}}>().plan;
    const directionId=od.directions[0]!.directionId;
    plan=od;
    const inbound=await app.inject({method:'POST',url:`${base}/${plan.id}/directions`,headers:auth(adminToken),payload:{expectedRevision:plan.revision,directionLabel:'Inbound',originName:'Colon',destinationName:'Bulacao',geometry:{type:'LineString',coordinates:[[123.9,10.3],[123.86,10.26]]}}});
    expect(inbound.statusCode).toBe(200);
    const idraft=inbound.json<{plan:{id:string;revision:number;directions:Array<{id:string;directionId:string;directionLabel:string}>}}>().plan;
    const inboundDirection=idraft.directions.find(d=>d.directionLabel==='Inbound')!;
    plan=idraft;
    const duplicateLabelUpdate=await app.inject({method:'PATCH',url:`${base}/${plan.id}/directions/${inboundDirection.id}`,headers:auth(adminToken),payload:{expectedRevision:plan.revision,directionLabel:'Outbound'}});
    expect(duplicateLabelUpdate.statusCode).toBe(409);
    const persistedInbound=await pool.query<{direction_label:string}>('SELECT direction_label FROM route_operating_plan_directions WHERE id=$1',[inboundDirection.id]);
    expect(persistedInbound.rows[0]?.direction_label).toBe('Inbound');
    // Physical publication remains explicit and guarded by an approved complete live plan.
    expect((await app.inject({method:'PATCH',url:`/api/admin/transit-routes/${routeId}`,headers:auth(adminToken),payload:{status:'ACTIVE'}})).statusCode).toBe(409);
    for(const action of ['submit','approve','activate']){
      const response=await app.inject({method:'POST',url:`${base}/${plan.id}/${action}`,headers:auth(adminToken),payload:{expectedRevision:plan.revision,reason:'Isolated test fixture route'}});
      expect(response.statusCode).toBe(200);
      plan=response.json<{plan:{id:string;revision:number}}>().plan;
    }
    expect((await app.inject({method:'PATCH',url:`/api/admin/transit-routes/${routeId}`,headers:auth(adminToken),payload:{status:'ACTIVE'}})).statusCode).toBe(200);

    const publicRoutes = await app.inject({
      method: 'GET',
      url: `/api/transit-routes?q=${encodeURIComponent(`Colon ${suffix}`)}&page=1&pageSize=1`,
    });
    expect(publicRoutes.statusCode).toBe(200);
    const publicPayload = publicRoutes.json<{
      routes: { id: string; directions: { id: string; geometry: unknown }[] }[];
      pagination: { page: number; pageSize: number; total: number; totalPages: number };
    }>();
    expect(publicPayload.pagination).toMatchObject({ page: 1, pageSize: 1 });
    expect(publicPayload.pagination.total).toBeGreaterThanOrEqual(1);
    const publicRoute = publicPayload.routes.find((item) => item.id === routeId);
    const publicDirection=publicRoute?.directions.find(d=>d.id===directionId);
    expect(publicDirection).toMatchObject({ id: directionId });
    expect(publicDirection?.geometry).toEqual({
      type: 'LineString',
      coordinates: [
        [123.86, 10.26],
        [123.9, 10.3],
      ],
    });

    const routeDetails = await app.inject({ method: 'GET', url: `/api/transit-routes/${routeId}` });
    expect(routeDetails.statusCode).toBe(200);
    expect(routeDetails.json<{ route: { id: string } }>().route.id).toBe(routeId);

    const noSearchMatch = await app.inject({
      method: 'GET',
      url: '/api/transit-routes?q=definitely-no-route-match&page=1&pageSize=20',
    });
    expect(noSearchMatch.statusCode).toBe(200);
    expect(noSearchMatch.json<{ routes: unknown[]; pagination: { total: number } }>()).toMatchObject({
      routes: [],
      pagination: { total: 0 },
    });

    const jeepneyAId = await createJeepney(operatorAToken, `RA-${suffix}`);
    const jeepneyBId = await createJeepney(operatorBToken, `RB-${suffix}`);
    const assignment = await app.inject({
      method: 'POST',
      url: '/api/route-assignments',
      headers: auth(operatorAToken),
      payload: { jeepneyId: jeepneyAId, routeDirectionId: directionId },
    });
    expect(assignment.statusCode).toBe(201);

    const crossOperatorAssignment = await app.inject({
      method: 'POST',
      url: '/api/route-assignments',
      headers: auth(operatorAToken),
      payload: { jeepneyId: jeepneyBId, routeDirectionId: directionId },
    });
    expect(crossOperatorAssignment.statusCode).toBe(403);
  });

  async function createUser(
    role: 'COMMUTER' | 'OPERATOR',
    displayName: string,
  ): Promise<User> {
    const user = await repository.createUser({
      email: `${role.toLowerCase()}-${randomUUID()}@example.com`,
      passwordHash: null,
      displayName,
      role,
      emailVerifiedAt: new Date(),
    });
    userIds.push(user.id);
    return user;
  }

  async function createJeepney(accessToken: string, plateNo: string): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: '/api/jeepneys',
      headers: auth(accessToken),
      payload: { plateNo, colorHex: '#334455' },
    });
    expect(response.statusCode).toBe(201);
    return response.json<{ jeepney: { id: string } }>().jeepney.id;
  }

  function token(user: User): string {
    return app.jwt.sign({
      sub: user.id,
      roles: user.roles,
      ver: user.credentialsVersion,
      type: 'access',
    });
  }
});

function auth(token: string): { authorization: string } {
  return { authorization: `Bearer ${token}` };
}
