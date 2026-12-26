import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import { PgIdentityRepository } from '../src/repositories/pg-identity-repository.js';
import type { User } from '../src/domain/identity.js';
import { TransitService } from '../src/services/transit-service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = process.env.TEST_DATABASE_SCHEMA ?? 'dbo';
const describeDatabase = databaseUrl === undefined ? describe.skip : describe;
interface Direction {
  id: string;
  directionId: string;
  directionLabel: string;
  geometry: { type: 'LineString'; coordinates: number[][] };
  status: string;
}
interface Plan {
  id: string;
  revision: number;
  name: string;
  status: string;
  scheduleStatus: string;
  directions: Direction[];
  validation: { canSubmit: boolean; errors: string[]; warnings: string[] };
}
interface Detail {
  plan: Plan;
  livePlanId: string | null;
  defaultPlanId: string | null;
}

describeDatabase('operating plan approval and effective projection', () => {
  const pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema},public` });
  const repo = new PgIdentityRepository(pool);
  const transit = new TransitService(pool);
  const userIds: string[] = [];
  const routeIds: string[] = [];
  const jeepneyIds: string[] = [];
  let app: Awaited<ReturnType<typeof buildApp>>;
  let admin: User, operator: User;
  let routeId: string, base: string, normal: Plan;
  let directionId: string, jeepneyId: string;
  let counter = 0;
  const normalGeometry = {
    type: 'LineString' as const,
    coordinates: [
      [118.45, 9.65],
      [118.46, 9.66],
    ],
  };
  const eventGeometry = {
    type: 'LineString' as const,
    coordinates: [
      [118.45, 9.65],
      [118.46, 9.65],
      [118.46, 9.66],
    ],
  };
  const config: AppConfig = {
    environment: 'test',
    host: '127.0.0.1',
    port: 3000,
    logLevel: 'silent',
    corsOrigins: [],
    databaseUrl: databaseUrl ?? 'postgresql://unused',
    databaseSsl: false,
    databaseSchema: schema,
    jwtSecret: 'operating-plan-integration-secret-at-least-32-characters',
    jwtIssuer: 'valryde-api-test',
    jwtAudience: 'valryde-test-clients',
    accessTokenTtlSeconds: 900,
    refreshTokenTtlDays: 30,
    authChallengeTtlMinutes: 30,
    authResendCooldownSeconds: 60,
    googleClientIds: [],
    email: { deliveryMode: 'disabled' },
  };
  async function account(role: 'COMMUTER' | 'OPERATOR') {
    const account = await repo.createUser({
      email: `plan-${randomUUID()}@test.example`,
      passwordHash: null,
      displayName: 'Plan fixture',
      role,
      emailVerifiedAt: new Date(),
    });
    userIds.push(account.id);
    return account;
  }
  function auth(user: User) {
    return {
      authorization: `Bearer ${app.jwt.sign({ sub: user.id, roles: user.roles, ver: user.credentialsVersion, type: 'access' })}`,
    };
  }
  async function getDetail(id: string) {
    return (
      await app.inject({
        method: 'GET',
        url: `${base}/${id}`,
        headers: auth(admin),
        remoteAddress: `198.51.100.${++counter}`,
      })
    ).json<Detail>();
  }
  async function mutation(
    method: 'POST' | 'PATCH' | 'DELETE',
    url: string,
    payload: Record<string, unknown>,
    expected = 200,
  ) {
    const response = await app.inject({
      method,
      url,
      headers: auth(admin),
      payload,
      remoteAddress: `198.51.100.${++counter}`,
    });
    expect(response.statusCode, response.body).toBe(expected);
    return response;
  }
  async function action(plan: Plan, name: string, extra: Record<string, unknown> = {}): Promise<Plan> {
    return (
      await mutation('POST', `${base}/${plan.id}/${name}`, { expectedRevision: plan.revision, ...extra })
    ).json<Detail>().plan;
  }
  async function approvedEvent(name: string, geometry = eventGeometry): Promise<Plan> {
    let p = (
      await mutation(
        'POST',
        base,
        { name, kind: 'EVENT', serviceType: 'ONE_WAY', copyFromPlanId: normal.id },
        201,
      )
    ).json<Detail>().plan;
    p = (
      await mutation('PATCH', `${base}/${p.id}/directions/${p.directions[0]!.id}`, {
        expectedRevision: p.revision,
        geometry,
      })
    ).json<Detail>().plan;
    p = await action(p, 'submit');
    return action(p, 'approve', { reason: 'Approved isolated event fixture' });
  }
  async function current() {
    const result = await pool.query<{ plan_id: string; geometry: typeof normalGeometry; version: string }>(
      `SELECT s.live_plan_id AS plan_id,ST_AsGeoJSON(rd.geometry)::json AS geometry,j.tracking_context_version::text AS version
      FROM route_operating_plan_state s JOIN route_directions rd ON rd.route_id=s.route_id
      JOIN jeepneys j ON j.id=$3 WHERE s.route_id=$1 AND rd.id=$2`,
      [routeId, directionId, jeepneyId],
    );
    return result.rows[0]!;
  }
  beforeAll(async () => {
    app = await buildApp({ config, logger: false });
    admin = await repo.addRole((await account('COMMUTER')).id, 'ADMIN');
    operator = await account('OPERATOR');
    const route = (
      await mutation(
        'POST',
        '/api/admin/transit-routes',
        {
          routeCode: `PLAN-${randomUUID().slice(0, 8)}`,
          publicName: 'Synthetic plan route',
          routeColorHex: '#448822',
        },
        201,
      )
    ).json<{ route: { id: string } }>().route;
    routeId = route.id;
    routeIds.push(routeId);
    base = `/api/admin/transit-routes/${routeId}/plans`;
  });
  afterAll(async () => {
    await pool.query(
      'DELETE FROM audit_logs WHERE actor_user_id=ANY($1::uuid[]) OR entity_id=ANY($2::text[])',
      [userIds, routeIds],
    );
    await pool.query('DELETE FROM vehicle_route_assignments WHERE jeepney_id=ANY($1::uuid[])', [jeepneyIds]);
    await pool.query('DELETE FROM jeepneys WHERE id=ANY($1::uuid[])', [jeepneyIds]);
    await pool.query('DELETE FROM route_directions WHERE route_id=ANY($1::uuid[])', [routeIds]);
    await pool.query('DELETE FROM transit_routes WHERE id=ANY($1::uuid[])', [routeIds]);
    await pool.query('DELETE FROM operators WHERE owner_user_id=ANY($1::uuid[])', [userIds]);
    await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [userIds]);
    await app?.close();
    await pool.end();
  });
  it('isolates draft geometry and requires explicit separate route publication', async () => {
    const denied = await app.inject({ method: 'GET', url: base, headers: auth(operator) });
    expect(denied.statusCode).toBe(403);
    const list = (await app.inject({ method: 'GET', url: base, headers: auth(admin) })).json<{
      plans: Plan[];
      livePlanId: string | null;
      defaultPlanId: string | null;
    }>();
    expect(list).toMatchObject({
      livePlanId: null,
      defaultPlanId: null,
      plans: [{ name: 'Normal', status: 'DRAFT' }],
    });
    normal = (await getDetail(list.plans[0]!.id)).plan;
    expect(normal.validation.canSubmit).toBe(false);
    normal = (
      await mutation('PATCH', `${base}/${normal.id}`, {
        expectedRevision: normal.revision,
        serviceType: 'ONE_WAY',
      })
    ).json<Detail>().plan;
    const stale = await mutation(
      'PATCH',
      `${base}/${normal.id}`,
      { expectedRevision: 1, name: 'Stale' },
      409,
    );
    expect(stale.json()).toMatchObject({ error: { code: 'CONFLICT' } });
    normal = (
      await mutation('POST', `${base}/${normal.id}/directions`, {
        expectedRevision: normal.revision,
        directionLabel: 'Outbound',
        originName: 'Origin',
        destinationName: 'Destination',
        geometry: normalGeometry,
      })
    ).json<Detail>().plan;
    directionId = normal.directions[0]!.directionId;
    expect(normal.validation.canSubmit).toBe(true);
    expect((await pool.query('SELECT 1 FROM route_directions WHERE id=$1', [directionId])).rowCount).toBe(0);
    await mutation('POST', `${base}/${normal.id}/approve`, { expectedRevision: normal.revision }, 409);
    normal = await action(normal, 'submit');
    normal = await action(normal, 'approve', { reason: 'Independent synthetic route' });
    expect((await getDetail(normal.id)).livePlanId).toBeNull();
    normal = await action(normal, 'activate');
    expect((await getDetail(normal.id)).livePlanId).toBe(normal.id);
    expect((await app.inject(`/api/transit-routes/${routeId}`)).statusCode).toBe(404);
    await mutation('PATCH', `/api/admin/transit-routes/${routeId}`, { status: 'ACTIVE' });
    expect((await app.inject(`/api/transit-routes/${routeId}`)).statusCode).toBe(200);
    const operatorId = (
      await pool.query<{ id: string }>('SELECT id FROM operators WHERE owner_user_id=$1', [operator.id])
    ).rows[0]!.id;
    jeepneyId = (
      await pool.query<{ id: string }>(
        `INSERT INTO jeepneys(operator_id,created_by_user_id,plate_no,color_hex) VALUES($1,$2,$3,'#334455') RETURNING id`,
        [operatorId, operator.id, `PLAN-${randomUUID()}`],
      )
    ).rows[0]!.id;
    jeepneyIds.push(jeepneyId);
    await transit.assignRoute(operator, { jeepneyId, routeId });
  });
  it('applies reviewed event geometry atomically, keeps assignment identity, restores Normal', async () => {
    const before = await current();
    const event = await approvedEvent('Event diversion');
    expect(event.directions[0]!.directionId).toBe(directionId);
    expect(await current()).toEqual(before);
    const activeEvent = await action(event, 'activate');
    const applied = await current();
    expect(applied.plan_id).toBe(event.id);
    expect(applied.geometry).toEqual(eventGeometry);
    expect(Number(applied.version)).toBe(Number(before.version) + 1);
    expect((await transit.resolveEffectiveRoute(jeepneyId))?.directions[0]?.id).toBe(directionId);
    await mutation(
      'PATCH',
      `${base}/${activeEvent.id}/directions/${activeEvent.directions[0]!.id}`,
      { expectedRevision: activeEvent.revision, originName: 'Unauthorized live edit' },
      409,
    );
    normal = (await getDetail(normal.id)).plan;
    normal = await action(normal, 'activate');
    const restored = await current();
    expect(restored.geometry).toEqual(normalGeometry);
    expect(Number(restored.version)).toBe(Number(before.version) + 2);
  });
  it('keeps canonical assignment stable when a replacement direction activates', async () => {
    let p = (
      await mutation('POST', base, { name: 'Omission', kind: 'EVENT', serviceType: 'ONE_WAY' }, 201)
    ).json<Detail>().plan;
    p = (
      await mutation('POST', `${base}/${p.id}/directions`, {
        expectedRevision: p.revision,
        directionLabel: 'Unassigned alternative',
        originName: 'Origin',
        destinationName: 'Destination',
        geometry: eventGeometry,
      })
    ).json<Detail>().plan;
    p = await action(p, 'submit');
    p = await action(p, 'approve', { reason: 'Fixture review' });
    const before = await transit.resolveEffectiveRoute(jeepneyId);
    await action(p,'activate');
    const after = await transit.resolveEffectiveRoute(jeepneyId);
    expect(after?.assignmentId).toBe(before?.assignmentId);
    expect(after?.routeId).toBe(routeId);
    expect(after?.direction).toBeNull();
    expect(after?.directions.map(d => d.id)).toEqual([p.directions[0]!.directionId]);
    normal=(await getDetail(normal.id)).plan;
    normal=await action(normal,'activate');
    expect((await transit.resolveEffectiveRoute(jeepneyId))?.directions[0]?.id).toBe(directionId);
  });
  it('validates reciprocal terminals without requiring identical reverse geometry', async () => {
    let plan = (
      await mutation(
        'POST',
        base,
        { name: 'Two way check', kind: 'EVENT', serviceType: 'TWO_WAY', copyFromPlanId: normal.id },
        201,
      )
    ).json<Detail>().plan;
    expect(plan.validation.errors).toContain('This service type requires exactly 2 configured directions.');
    plan = (
      await mutation('POST', `${base}/${plan.id}/directions`, {
        expectedRevision: plan.revision,
        directionLabel: 'Return',
        originName: 'Destination',
        destinationName: 'Origin',
        geometry: {
          type: 'LineString',
          coordinates: [
            [118.4602, 9.6602],
            [118.47, 9.65],
            [118.4502, 9.6502],
          ],
        },
      })
    ).json<Detail>().plan;
    expect(plan.validation.errors, JSON.stringify(plan.validation.errors)).toEqual([]);
    const ret = plan.directions.find((d) => d.directionLabel === 'Return')!;
    plan = (
      await mutation('PATCH', `${base}/${plan.id}/directions/${ret.id}`, {
        expectedRevision: plan.revision,
        geometry: {
          type: 'LineString',
          coordinates: [
            [118.4502, 9.6502],
            [118.47, 9.65],
            [118.4602, 9.6602],
          ],
        },
      })
    ).json<Detail>().plan;
    expect(plan.validation.canSubmit).toBe(false);
    expect(plan.validation.errors.some((e) => e.includes('reciprocal terminal pairs'))).toBe(true);
    await mutation('POST', `${base}/${plan.id}/submit`, { expectedRevision: plan.revision }, 400);
  });
  it('rejects duplicate creation and geometry edits transactionally without invalidating the first saved direction', async () => {
    let plan = (await mutation('POST', base, {name:'Incomplete-prefix check',kind:'EVENT',serviceType:'TWO_WAY'},201)).json<Detail>().plan;
    const full = {type:'LineString',coordinates:[[118.50,9.80],[118.57,9.80]]};
    const short = {type:'LineString',coordinates:[[118.50005,9.80],[118.511,9.80]]};
    const diverged = {type:'LineString',coordinates:[[118.50005,9.80],[118.507,9.80],[118.507,9.82],[118.51,9.83]]};
    const reverse = {...full,coordinates:[...full.coordinates].reverse()};
    plan=(await mutation('POST', `${base}/${plan.id}/directions`, {
      expectedRevision:plan.revision,directionLabel:'Full',originName:'Origin',destinationName:'Terminal',geometry:full,
    })).json<Detail>().plan;
    const firstSnapshot=plan.directions[0]!;
    const rev=plan.revision;
    const slotCount = (await pool.query<{count:string}>('SELECT count(*)::text AS count FROM route_operating_direction_slots WHERE route_id=$1',[routeId])).rows[0]!.count;
    const rejected = await mutation('POST', `${base}/${plan.id}/directions`, {
      expectedRevision:rev,directionLabel:'Short',originName:'Origin',destinationName:'Short',geometry:short,
    },400);
    expect(rejected.json()).toMatchObject({error:{code:'VALIDATION_ERROR',details:{reason:'DIRECTION_OVERLAP'}}});
    expect(rejected.json<{error:{message:string}}>().error.message).toContain('existing direction “Full”');
    const branchRejected = await mutation('POST', `${base}/${plan.id}/directions`, {
      expectedRevision:rev,directionLabel:'Diverged',originName:'Origin',destinationName:'Different terminal',geometry:diverged,
    },400);
    expect(branchRejected.json()).toMatchObject({error:{details:{reason:'DIRECTION_OVERLAP',matches:[{kind:'shared-origin',strong:true}]}}});
    plan=(await getDetail(plan.id)).plan;
    expect(plan.revision).toBe(rev); expect(plan.directions).toEqual([firstSnapshot]);
    expect((await pool.query<{count:string}>('SELECT count(*)::text AS count FROM route_operating_direction_slots WHERE route_id=$1',[routeId])).rows[0]!.count).toBe(slotCount);
    plan=(await mutation('POST',`${base}/${plan.id}/directions`,{
      expectedRevision:plan.revision,directionLabel:'Reverse',originName:'Terminal',destinationName:'Origin',geometry:reverse,
    })).json<Detail>().plan;
    expect(plan.validation.errors).toEqual([]); expect(plan.validation.canSubmit).toBe(true);
    const ret=plan.directions.find(d=>d.directionLabel==='Reverse')!;
    const edit=await mutation('PATCH',`${base}/${plan.id}/directions/${ret.id}`,{
      expectedRevision:plan.revision,geometry:diverged,
    },400);
    expect(edit.json()).toMatchObject({error:{details:{reason:'DIRECTION_OVERLAP'}}});
    const current=(await getDetail(plan.id)).plan;
    expect(current.revision).toBe(plan.revision); expect(current.directions).toEqual(plan.directions);
    expect(current.validation.canSubmit).toBe(true);
  });
  it('arms nonoverlapping schedules and only a real reconcile changes the live pointer', async () => {
    let event = await approvedEvent('Scheduled event');
    const now = Date.now();
    const dates = {
      effectiveStart: new Date(now + 60_000).toISOString(),
      effectiveEnd: new Date(now + 120_000).toISOString(),
    };
    event = await action(event, 'schedule', dates);
    expect(event.scheduleStatus).toBe('SCHEDULED');
    let overlap = await approvedEvent('Overlap');
    await mutation(
      'POST',
      `${base}/${overlap.id}/schedule`,
      { expectedRevision: overlap.revision, ...dates },
      409,
    );
    const before = await current();
    await pool.query(
      `UPDATE route_operating_plans SET effective_start=clock_timestamp()-interval '1 hour',effective_end=clock_timestamp()+interval '1 hour' WHERE id=$1`,
      [event.id],
    );
    expect(await current()).toEqual(before);
    const applied = await pool.query('SELECT * FROM reconcile_due_route_plans()');
    expect(applied.rows).toMatchObject([
      { route_id: routeId, live_plan_id: event.id, status: 'APPLIED', affected_jeepney_count: 1 },
    ]);
    expect((await current()).geometry).toEqual(eventGeometry);
    await pool.query(
      "UPDATE route_operating_plans SET effective_end=clock_timestamp()-interval '1 minute' WHERE id=$1",
      [event.id],
    );
    const restored = await pool.query('SELECT * FROM reconcile_due_route_plans()');
    expect(restored.rows).toMatchObject([
      { route_id: routeId, live_plan_id: normal.id, status: 'APPLIED', affected_jeepney_count: 1 },
    ]);
    expect(await current()).toMatchObject({
      geometry: normalGeometry,
      version: String(Number(before.version) + 2),
    });
    overlap = (await getDetail(overlap.id)).plan;
    overlap = await action(overlap, 'schedule', dates);
    await pool.query(
      "UPDATE route_operating_plans SET effective_start=clock_timestamp()-interval '2 hours',effective_end=clock_timestamp()-interval '1 hour' WHERE id=$1",
      [overlap.id],
    );
    const skipped = await pool.query('SELECT * FROM reconcile_due_route_plans()');
    expect(skipped.rows).toMatchObject([
      { route_id: routeId, live_plan_id: normal.id, status: 'SKIPPED', reason: 'PLAN_MISSED_WINDOW' },
    ]);
    expect((await current()).version).toBe(String(Number(before.version) + 2));
  });
});
