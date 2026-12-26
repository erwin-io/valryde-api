import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import type { User } from '../src/domain/identity.js';
import { PgIdentityRepository } from '../src/repositories/pg-identity-repository.js';

interface RequestFixture {
  id:string; status:'PENDING'|'APPROVED'|'REJECTED'|'WITHDRAWN'; currentAssignmentId:string; approvedAssignmentId:string|null;
  groupName:string|null; operatorName:string; submittedByName:string;
}
interface ErrorFixture {error:{code:string}}
interface AssignmentFixture {assignment:{id:string;routeId:string}}
interface RequestPayload {routeId:string;jeepneyId?:string;groupId?:string;reason?:string}

const databaseUrl = process.env.TEST_DATABASE_URL;
const databaseSchema = process.env.TEST_DATABASE_SCHEMA ?? 'dbo';
const describeDatabase = databaseUrl === undefined ? describe.skip : describe;

describeDatabase('effective jeepney route contract with PostgreSQL', () => {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    options: `-c search_path=${databaseSchema},public`,
  });
  const repository = new PgIdentityRepository(pool);
  const userIds: string[] = [];
  const config: AppConfig = {
    environment: 'test',
    host: '127.0.0.1',
    port: 3000,
    logLevel: 'silent',
    corsOrigins: [],
    databaseUrl: databaseUrl ?? 'postgresql://unused',
    databaseSsl: false,
    databaseSchema,
    jwtSecret: 'effective-route-secret-at-least-32-characters',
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
  let operator: User;

  beforeAll(async () => {
    app = await buildApp({ config, logger: false });
    const adminBase = await createUser('COMMUTER', 'Effective Route Admin');
    admin = await repository.addRole(adminBase.id, 'ADMIN');
    operator = await createUser('OPERATOR', 'Effective Route Operator');
  });

  afterAll(async () => {
    if (userIds.length > 0) {
      await pool.query('DELETE FROM audit_logs WHERE actor_user_id = ANY($1::uuid[])', [userIds]);
      await pool.query('DELETE FROM route_change_requests WHERE submitted_by_user_id=ANY($1::uuid[])',[userIds]);
      await pool.query(
        'DELETE FROM vehicle_route_assignments WHERE assigned_by_user_id = ANY($1::uuid[])',
        [userIds],
      );
      await pool.query(
        `DELETE FROM driver_jeepney_assignments
         WHERE assigned_by_user_id = ANY($1::uuid[])
           OR driver_id IN (SELECT id FROM drivers WHERE user_id = ANY($1::uuid[]))`,
        [userIds],
      );
      await pool.query(
        'DELETE FROM fleet_groups WHERE operator_id IN (SELECT id FROM operators WHERE owner_user_id = ANY($1::uuid[]))',
        [userIds],
      );
      await pool.query('DELETE FROM jeepneys WHERE created_by_user_id = ANY($1::uuid[])', [userIds]);
      await pool.query(
        `DELETE FROM route_directions WHERE route_id IN (
           SELECT id FROM transit_routes WHERE route_code LIKE 'EFFECTIVE-%'
         )`,
      );
      await pool.query("DELETE FROM transit_routes WHERE route_code LIKE 'EFFECTIVE-%'");
      await pool.query('DELETE FROM drivers WHERE user_id = ANY($1::uuid[])', [userIds]);
      await pool.query('DELETE FROM operators WHERE owner_user_id = ANY($1::uuid[])', [userIds]);
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
    }
    await app.close();
    await pool.end();
  });

  it('resolves a direct assignment as the effective route', async () => {
    const directionId = await createDirection('DIRECT');
    const jeepneyId = await createJeepney('DIRECT');
    await assignRoute({ jeepneyId, routeId: routeOf(directionId) });

    const effective = await getEffectiveRoute(jeepneyId);
    expect(effective).toMatchObject({ source: 'DIRECT', groupId: null });
    expect(effective?.routeId).toBe(routeOf(directionId));
    expect(effective?.direction).toBeNull();
    expect(effective?.directions.map(d => d.id)).toContain(directionId);
  });

  it('resolves one inherited group assignment when no direct assignment exists', async () => {
    const directionId = await createDirection('GROUP');
    const jeepneyId = await createJeepney('GROUP');
    const groupId = await createGroup('Group only');
    await addJeepneyToGroup(groupId, jeepneyId);
    await assignRoute({ groupId, routeId: routeOf(directionId) });

    const effective = await getEffectiveRoute(jeepneyId);
    expect(effective).toMatchObject({ source: 'GROUP', groupId });
    expect(effective?.routeId).toBe(routeOf(directionId));
    expect(effective?.direction).toBeNull();
    expect(effective?.directions.map(d => d.id)).toContain(directionId);
  });

  it('uses a direct assignment in preference to an inherited group assignment', async () => {
    const groupDirectionId = await createDirection('PRECEDENCE-GROUP');
    const directDirectionId = await createDirection('PRECEDENCE-DIRECT');
    const jeepneyId = await createJeepney('PRECEDENCE');
    const groupId = await createGroup('Precedence');
    await addJeepneyToGroup(groupId, jeepneyId);
    await assignRoute({ jeepneyId, routeId: routeOf(directDirectionId) });
    await assignRoute({ groupId, routeId: routeOf(groupDirectionId) });

    const effective = await getEffectiveRoute(jeepneyId);
    expect(effective).toMatchObject({ source: 'DIRECT', groupId: null });
    expect(effective?.routeId).toBe(routeOf(directDirectionId));
    expect(effective?.direction).toBeNull();
    expect(effective?.directions.map(d => d.id)).toContain(directDirectionId);
  });

  it('rejects conflicts created by group assignment or later group membership', async () => {
    const firstDirectionId = await createDirection('CONFLICT-A');
    const secondDirectionId = await createDirection('CONFLICT-B');
    const jeepneyId = await createJeepney('CONFLICT-A');
    const firstGroupId = await createGroup('Conflict A');
    const secondGroupId = await createGroup('Conflict B');
    await addJeepneyToGroup(firstGroupId, jeepneyId);
    await addJeepneyToGroup(secondGroupId, jeepneyId);
    await assignRoute({ groupId: firstGroupId, routeId: routeOf(firstDirectionId) });

    const assignmentConflict = await assignRoute(
      { groupId: secondGroupId, routeId: routeOf(secondDirectionId) },
      409,
    );
    expect(assignmentConflict.json()).toMatchObject({
      error: { code: 'ROUTE_ASSIGNMENT_CONFLICT' },
    });

    const laterMemberId = await createJeepney('CONFLICT-B');
    const thirdGroupId = await createGroup('Conflict C');
    const fourthGroupId = await createGroup('Conflict D');
    await addJeepneyToGroup(thirdGroupId, laterMemberId);
    await assignRoute({ groupId: thirdGroupId, routeId: routeOf(firstDirectionId) });
    await assignRoute({ groupId: fourthGroupId, routeId: routeOf(secondDirectionId) });
    const membershipConflict = await app.inject({
      method: 'POST',
      url: `/api/fleet-groups/${fourthGroupId}/jeepneys`,
      headers: auth(token(operator)),
      payload: { jeepneyId: laterMemberId },
    });
    expect(membershipConflict.statusCode).toBe(409);
    expect(membershipConflict.json()).toMatchObject({
      error: { code: 'ROUTE_ASSIGNMENT_CONFLICT' },
    });
  });

  it('closes the prior direct assignment when effective route is reassigned', async () => {
    const firstDirectionId = await createDirection('REASSIGN-A');
    const secondDirectionId = await createDirection('REASSIGN-B');
    const jeepneyId = await createJeepney('REASSIGN');
    const first = await assignRoute({ jeepneyId, routeId: routeOf(firstDirectionId) });
    const firstAssignmentId = first.json<{ assignment: { id: string } }>().assignment.id;
    const before=await pool.query('SELECT tracking_context_version FROM jeepneys WHERE id=$1',[jeepneyId]);
    const same=await assignRoute({jeepneyId,routeId:routeOf(firstDirectionId)});
    expect(same.json<AssignmentFixture>().assignment.id).toBe(firstAssignmentId);
    expect((await pool.query('SELECT tracking_context_version FROM jeepneys WHERE id=$1',[jeepneyId])).rows).toEqual(before.rows);
    const bypass=await assignRoute({jeepneyId,routeId:routeOf(secondDirectionId)},409);
    expect(bypass.json<ErrorFixture>().error.code).toBe('ROUTE_CHANGE_REQUEST_REQUIRED');
    const submitted=await submitRequest({jeepneyId,routeId:routeOf(secondDirectionId),reason:'Change route'});
    expect(submitted.status).toBe('PENDING');
    expect(submitted.currentAssignmentId).toBe(firstAssignmentId);
    expect((await getEffectiveRoute(jeepneyId))?.routeId).toBe(routeOf(firstDirectionId));
    expect((await pool.query('SELECT tracking_context_version FROM jeepneys WHERE id=$1',[jeepneyId])).rows).toEqual(before.rows);
    expect((await submitRequest({jeepneyId,routeId:routeOf(secondDirectionId)},409)).error.code).toBe('ROUTE_CHANGE_REQUEST_PENDING');
    const decision=await reviewRequest(submitted.id,'APPROVED');
    expect(decision.status).toBe('APPROVED');
    expect(decision.approvedAssignmentId).not.toBe(firstAssignmentId);

    const effective = await getEffectiveRoute(jeepneyId);
    expect(effective?.routeId).toBe(routeOf(secondDirectionId));
    expect(effective?.direction).toBeNull();
    expect(effective?.directions.map(d => d.id)).toContain(secondDirectionId);
    const history = await pool.query<{ id: string; active_to: Date | null }>(
      `SELECT id, active_to FROM vehicle_route_assignments
       WHERE jeepney_id = $1 ORDER BY active_from`,
      [jeepneyId],
    );
    expect(history.rows).toHaveLength(2);
    expect(history.rows.find((row) => row.id === firstAssignmentId)?.active_to).toBeInstanceOf(Date);
    expect(history.rows.filter((row) => row.active_to === null)).toHaveLength(1);
  });

  it('guards group changes and preserves direct-over-group while pending, on rejection, withdrawal and approval',async()=>{
    const a=routeOf(await createDirection('REQUEST-GROUP-A')),b=routeOf(await createDirection('REQUEST-GROUP-B'));
    const groupId=await createGroup('Request Group'),jeepneyId=await createJeepney('REQUEST-GROUP'),direct=await createJeepney('REQUEST-DIRECT');
    await addJeepneyToGroup(groupId,jeepneyId);
    await addJeepneyToGroup(groupId,direct);
    await assignRoute({jeepneyId:direct,routeId:a});
    await assignRoute({groupId,routeId:a});
    expect((await assignRoute({groupId,routeId:b},409)).json<ErrorFixture>().error.code).toBe('ROUTE_CHANGE_REQUEST_REQUIRED');
    const first=await submitRequest({groupId,routeId:b});
    const foreign=await createUser('OPERATOR','Foreign request operator');
    const privateRead=await app.inject({method:'GET',url:'/api/route-change-requests/'+first.id,headers:auth(token(foreign))});
    expect(privateRead.statusCode).toBe(404);
    const forbiddenReview=await app.inject({method:'PATCH',url:'/api/admin/route-change-requests/'+first.id+'/review',headers:auth(token(operator)),payload:{decision:'APPROVED'}});
    expect(forbiddenReview.statusCode).toBe(403);
    const list=await app.inject({method:'GET',url:'/api/route-change-requests?groupId='+groupId+'&status=PENDING&page=1&pageSize=1',headers:auth(token(admin))});
    expect(list.statusCode).toBe(200);
    const listed=list.json<{requests:RequestFixture[]}>().requests;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({id:first.id,routeId:b,currentRouteId:a,groupId});
    expect(typeof listed[0]?.groupName).toBe('string');
    expect(typeof listed[0]?.operatorName).toBe('string');
    expect(typeof listed[0]?.submittedByName).toBe('string');
    expect((await reviewRequest(first.id,'REJECTED','Not approved')).status).toBe('REJECTED');
    expect((await getEffectiveRoute(jeepneyId))?.routeId).toBe(a);
    const second=await submitRequest({groupId,routeId:b});
    const withdrawal=await app.inject({method:'POST',url:'/api/route-change-requests/'+second.id+'/withdraw',headers:auth(token(operator)),remoteAddress:nextRemoteAddress()});
    expect(withdrawal.statusCode).toBe(200);
    expect(withdrawal.json<{request:RequestFixture}>().request.status).toBe('WITHDRAWN');
    expect((await getEffectiveRoute(jeepneyId))?.routeId).toBe(a);
    const final=await submitRequest({groupId,routeId:b});
    const decisions=await Promise.all([reviewRequest(final.id,'APPROVED',undefined,null),reviewRequest(final.id,'APPROVED',undefined,null)]);
    expect(decisions.map(d=>'status' in d?d.status:d.error.code).sort()).toEqual(['APPROVED','ROUTE_CHANGE_REQUEST_NOT_PENDING']);
    expect((await getEffectiveRoute(jeepneyId))?.routeId).toBe(b);
    expect((await getEffectiveRoute(direct))?.routeId).toBe(a);
  },15000);

  it('approves an inherited-to-direct override without changing the group and rejects stale current assignments',async()=>{
    const a=routeOf(await createDirection('REQUEST-OVERRIDE-A')),b=routeOf(await createDirection('REQUEST-OVERRIDE-B'));
    const groupId=await createGroup('Override'),jeepneyId=await createJeepney('REQUEST-OVERRIDE'),other=await createJeepney('REQUEST-STALE');
    await addJeepneyToGroup(groupId,jeepneyId);
    await addJeepneyToGroup(groupId,other);
    const original=await assignRoute({groupId,routeId:a});
    const groupAssignmentId=original.json<AssignmentFixture>().assignment.id;
    expect((await assignRoute({jeepneyId,routeId:b},409)).json<ErrorFixture>().error.code).toBe('ROUTE_CHANGE_REQUEST_REQUIRED');
    const override=await submitRequest({jeepneyId,routeId:b});
    expect(override.currentAssignmentId).toBe(groupAssignmentId);
    expect((await reviewRequest(override.id,'APPROVED')).status).toBe('APPROVED');
    expect(await getEffectiveRoute(jeepneyId)).toMatchObject({routeId:b,source:'DIRECT'});
    expect(await getEffectiveRoute(other)).toMatchObject({routeId:a,source:'GROUP'});
    const stale=await submitRequest({jeepneyId:other,routeId:b});
    const groupChange=await submitRequest({groupId,routeId:b});
    await reviewRequest(groupChange.id,'APPROVED');
    expect((await reviewRequest(stale.id,'APPROVED',undefined,409)).error.code).toBe('ROUTE_CHANGE_REQUEST_STALE');
    expect(await getEffectiveRoute(other)).toMatchObject({routeId:b,source:'GROUP'});
  });

  it('revalidates destination and target ownership on approval, with no change when blocked',async()=>{
    const a=routeOf(await createDirection('REQUEST-GUARD-A')),b=routeOf(await createDirection('REQUEST-GUARD-B'));
    const jeepneyId=await createJeepney('REQUEST-GUARD');
    const assignment=await assignRoute({jeepneyId,routeId:a});
    const oldAssignmentId=assignment.json<AssignmentFixture>().assignment.id;
    const request=await submitRequest({jeepneyId,routeId:b});
    await pool.query("UPDATE transit_routes SET status='INACTIVE' WHERE id=$1",[b]);
    expect((await reviewRequest(request.id,'APPROVED',undefined,409)).error.code).toBe('ROUTE_NOT_APPROVED');
    expect((await getEffectiveRoute(jeepneyId))?.routeId).toBe(a);
    await pool.query("UPDATE transit_routes SET status='ACTIVE' WHERE id=$1",[b]);
    const foreign=await createUser('OPERATOR','Foreign target owner');
    const owner=(await pool.query<{operator_id:string}>('SELECT operator_id FROM jeepneys WHERE id=$1',[jeepneyId])).rows[0]!.operator_id;
    const foreignId=(await pool.query<{id:string}>('SELECT id FROM operators WHERE owner_user_id=$1',[foreign.id])).rows[0]!.id;
    await pool.query('UPDATE jeepneys SET operator_id=$2 WHERE id=$1',[jeepneyId,foreignId]);
    try{expect((await reviewRequest(request.id,'APPROVED',undefined,409)).error.code).toBe('ROUTE_CHANGE_REQUEST_STALE');}
    finally{await pool.query('UPDATE jeepneys SET operator_id=$2 WHERE id=$1',[jeepneyId,owner]);}
    const pending=await app.inject({method:'GET',url:'/api/route-change-requests/'+request.id,headers:auth(token(admin))});
    expect(pending.json<{request:RequestFixture}>().request).toMatchObject({status:'PENDING',currentAssignmentId:oldAssignmentId,approvedAssignmentId:null});
    await reviewRequest(request.id,'REJECTED','Owner changed');
  });

  it('removing inherited membership preserves route directly and prevents later immediate reassignment',async()=>{
    const a=routeOf(await createDirection('REQUEST-REMOVAL-A')),b=routeOf(await createDirection('REQUEST-REMOVAL-B'));
    const jeepneyId=await createJeepney('REQUEST-REMOVAL'),groupId=await createGroup('Removal A'),otherGroup=await createGroup('Removal B');
    await addJeepneyToGroup(groupId,jeepneyId);
    const prior=await assignRoute({groupId,routeId:a});
    await assignRoute({groupId:otherGroup,routeId:b});
    const removal=await app.inject({method:'DELETE',url:'/api/fleet-groups/'+groupId+'/jeepneys/'+jeepneyId,headers:auth(token(operator)),remoteAddress:nextRemoteAddress()});
    expect(removal.statusCode).toBe(204);
    expect(await getEffectiveRoute(jeepneyId)).toMatchObject({source:'DIRECT',routeId:a});
    expect((await assignRoute({jeepneyId,routeId:b},409)).json<ErrorFixture>().error.code).toBe('ROUTE_CHANGE_REQUEST_REQUIRED');
    await addJeepneyToGroup(otherGroup,jeepneyId);
    expect(await getEffectiveRoute(jeepneyId)).toMatchObject({source:'DIRECT',routeId:a});
    expect((await pool.query("SELECT route_id FROM vehicle_route_assignments WHERE id=$1 AND active_to IS NULL",[prior.json<AssignmentFixture>().assignment.id])).rows).toEqual([{route_id:a}]);
    expect((await pool.query<{count:number}>("SELECT count(*)::int count FROM audit_logs WHERE entity_id=$1 AND action='VEHICLE_ROUTE_PRESERVED_ON_GROUP_REMOVAL'",[jeepneyId])).rows[0]?.count).toBe(1);
  },15000);

  it('serializes concurrent first assignment attempts for different routes without a direct replacement',async()=>{
    const a=routeOf(await createDirection('REQUEST-RACE-A')),b=routeOf(await createDirection('REQUEST-RACE-B'));
    const jeepneyId=await createJeepney('REQUEST-RACE');
    const responses=await Promise.all([a,b].map(routeId=>app.inject({method:'POST',url:'/api/route-assignments',
      remoteAddress:nextRemoteAddress(),headers:auth(token(operator)),payload:{routeId,jeepneyId}})));
    expect(responses.map(r=>r.statusCode).sort()).toEqual([201,409]);
    const winner=responses.find(r=>r.statusCode===201)!.json<AssignmentFixture>().assignment;
    expect(responses.find(r=>r.statusCode===409)!.json<ErrorFixture>().error.code).toBe('ROUTE_CHANGE_REQUEST_REQUIRED');
    expect((await getEffectiveRoute(jeepneyId))?.routeId).toBe(winner.routeId);
    const history=await pool.query('SELECT id FROM vehicle_route_assignments WHERE jeepney_id=$1',[jeepneyId]);
    expect(history.rows).toEqual([{id:winner.id}]);
  },15000);

  it('allows an authorized Driver when the jeepney belongs to multiple groups and denies an unrelated Driver', async () => {
    const assignedDriver = await createUser('DRIVER', 'Assigned Effective Route Driver');
    const unrelatedDriver = await createUser('DRIVER', 'Unrelated Effective Route Driver');
    const assignedDriverId = await associateDriver(assignedDriver);
    await associateDriver(unrelatedDriver);
    const jeepneyId = await createJeepney('DRIVER-MULTI');
    const firstGroupId = await createGroup('Driver access A');
    const secondGroupId = await createGroup('Driver access B');
    await addJeepneyToGroup(firstGroupId, jeepneyId);
    await addJeepneyToGroup(secondGroupId, jeepneyId);

    const assignment = await app.inject({
      method: 'POST',
      url: `/api/jeepneys/${jeepneyId}/driver-assignment`,
      headers: auth(token(operator)),
      payload: { driverId: assignedDriverId },
    });
    expect(assignment.statusCode).toBe(201);

    const permitted = await app.inject({
      method: 'GET',
      url: `/api/jeepneys/${jeepneyId}/effective-route`,
      headers: auth(token(assignedDriver)),
    });
    expect(permitted.statusCode).toBe(200);
    expect(permitted.json()).toEqual({ effectiveRoute: null });

    const denied = await app.inject({
      method: 'GET',
      url: `/api/jeepneys/${jeepneyId}/effective-route`,
      headers: auth(token(unrelatedDriver)),
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('lists scoped assignments and previews effective affected vehicles with direct precedence', async () => {
    const targetDirectionId = await createDirection('IMPACT-TARGET');
    const overrideDirectionId = await createDirection('IMPACT-OVERRIDE');
    const directJeepneyId = await createJeepney('IMPACT-DIRECT');
    const inheritedJeepneyId = await createJeepney('IMPACT-GROUP');
    const overriddenJeepneyId = await createJeepney('IMPACT-OVERRIDDEN');
    const groupId = await createGroup('Impact group');
    await addJeepneyToGroup(groupId, inheritedJeepneyId);
    await addJeepneyToGroup(groupId, overriddenJeepneyId);
    await assignRoute({ jeepneyId: directJeepneyId, routeId: routeOf(targetDirectionId) });
    await assignRoute({ groupId, routeId: routeOf(targetDirectionId) });
    const override=await submitRequest({jeepneyId:overriddenJeepneyId,routeId:routeOf(overrideDirectionId)});
    await reviewRequest(override.id,'APPROVED');

    const otherOperator = await createUser('OPERATOR', 'Other Assignment Operator');
    const otherJeepneyResponse = await app.inject({
      method: 'POST',
      url: '/api/jeepneys',
      headers: auth(token(otherOperator)),
      payload: { plateNo: `ER-OTHER-${randomUUID().slice(0, 6)}`, colorHex: '#778899' },
    });
    expect(otherJeepneyResponse.statusCode).toBe(201);
    const otherJeepneyId = otherJeepneyResponse.json<{ jeepney: { id: string } }>().jeepney.id;
    const otherAssignment = await app.inject({
      method: 'POST',
      url: '/api/route-assignments',
      headers: auth(token(otherOperator)),
      payload: { jeepneyId: otherJeepneyId, routeId: routeOf(targetDirectionId) },
    });
    expect(otherAssignment.statusCode).toBe(201);

    const operatorList = await app.inject({
      method: 'GET',
      url: `/api/route-assignments?routeId=${routeOf(targetDirectionId)}&page=1&pageSize=1`,
      headers: auth(token(operator)),
    });
    expect(operatorList.statusCode).toBe(200);
    expect(operatorList.json()).toMatchObject({
      pagination: { page: 1, pageSize: 1, total: 2, totalPages: 2 },
    });
    expect(operatorList.json<{ assignments: unknown[] }>().assignments).toHaveLength(1);

    const driver = await createUser('DRIVER', 'Assignment Read Driver');
    const driverDenied = await app.inject({
      method: 'GET',
      url: '/api/route-assignments',
      headers: auth(token(driver)),
    });
    expect(driverDenied.statusCode).toBe(403);

    const impact = await app.inject({
      method: 'GET',
      url: `/api/admin/transit-routes/${routeOf(targetDirectionId)}/assignment-impact?page=1&pageSize=20`,
      headers: auth(token(admin)),
    });
    expect(impact.statusCode, impact.body).toBe(200);
    expect(impact.json()).toMatchObject({
      impact: {
        routeId: routeOf(targetDirectionId),
        activeDirectAssignmentCount: 2,
        activeGroupAssignmentCount: 1,
        affectedJeepneyCount: 3,
      },
      pagination: { page: 1, pageSize: 20, total: 3, totalPages: 1 },
    });
    const affected = impact.json<{ impact: { affectedJeepneys: Array<{ jeepneyId: string }> } }>()
      .impact.affectedJeepneys;
    expect(affected.map((item) => item.jeepneyId).sort()).toEqual(
      [directJeepneyId, inheritedJeepneyId, otherJeepneyId].sort(),
    );
    expect(affected.some((item) => item.jeepneyId === overriddenJeepneyId)).toBe(false);

    const nonAdminImpact = await app.inject({
      method: 'GET',
      url: `/api/admin/transit-routes/${routeOf(targetDirectionId)}/assignment-impact`,
      headers: auth(token(operator)),
    });
    expect(nonAdminImpact.statusCode).toBe(403);

    const outOfRange = await app.inject({
      method: 'GET',
      url: `/api/admin/transit-routes/${routeOf(targetDirectionId)}/assignment-impact?page=5&pageSize=20`,
      headers: auth(token(admin)),
    });
    expect(outOfRange.statusCode, outOfRange.body).toBe(200);
    expect(outOfRange.json()).toMatchObject({
      impact: {
        activeDirectAssignmentCount: 2,
        activeGroupAssignmentCount: 1,
        affectedJeepneyCount: 3,
        affectedJeepneys: [],
      },
      pagination: { page: 5, pageSize: 20, total: 3, totalPages: 1 },
    });

    const commuter = await createUser('COMMUTER', 'Assignment Read Commuter');
    for (const url of [
      '/api/route-assignments',
      `/api/admin/transit-routes/${routeOf(targetDirectionId)}/assignment-impact`,
    ]) {
      const commuterDenied = await app.inject({ method: 'GET', url, headers: auth(token(commuter)) });
      expect(commuterDenied.statusCode, url).toBe(403);
      expect(commuterDenied.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    }

    const unknownDirection = await app.inject({
      method: 'GET',
      url: `/api/admin/transit-routes/${randomUUID()}/assignment-impact`,
      headers: auth(token(admin)),
    });
    expect(unknownDirection.statusCode).toBe(404);
    expect(unknownDirection.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('rejects an impact preview instead of guessing through an inherited assignment conflict', async () => {
    const firstDirectionId = await createDirection('IMPACT-CONFLICT-A');
    const secondDirectionId = await createDirection('IMPACT-CONFLICT-B');
    const jeepneyId = await createJeepney('IMPACT-CONFLICT');
    const firstGroupId = await createGroup('Impact conflict A');
    const secondGroupId = await createGroup('Impact conflict B');
    await addJeepneyToGroup(firstGroupId, jeepneyId);
    await addJeepneyToGroup(secondGroupId, jeepneyId);
    await assignRoute({ groupId: firstGroupId, routeId: routeOf(firstDirectionId) });

    await pool.query(
      `INSERT INTO vehicle_route_assignments(group_id, route_id, assigned_by_user_id)
       VALUES ($1, $2, $3)`,
      [secondGroupId, routeOf(secondDirectionId), operator.id],
    );

    const response = await app.inject({
      method: 'GET',
      url: `/api/admin/transit-routes/${routeOf(firstDirectionId)}/assignment-impact`,
      headers: auth(token(admin)),
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: 'ROUTE_ASSIGNMENT_CONFLICT' } });

    // The per-jeepney resolver shares the same decision boundary.
    const resolved = await app.inject({
      method: 'GET',
      url: `/api/jeepneys/${jeepneyId}/effective-route`,
      headers: auth(token(operator)),
    });
    expect(resolved.statusCode).toBe(409);
    expect(resolved.json()).toMatchObject({ error: { code: 'ROUTE_ASSIGNMENT_CONFLICT' } });
  });

  async function createUser(
    role: 'COMMUTER' | 'DRIVER' | 'OPERATOR',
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

  async function associateDriver(driver: User): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: '/api/driver-associations',
      remoteAddress: nextRemoteAddress(),
      headers: auth(token(operator)),
      payload: { email: driver.email },
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ association: { driverId: string } }>().association.driverId;
  }

  const routeIdsByDirection = new Map<string,string>();
  const routeOf = (directionId:string):string => routeIdsByDirection.get(directionId)!;
  async function createDirection(label: string): Promise<string> {
    const suffix = randomUUID().slice(0, 8).toUpperCase();
    const route = await app.inject({
      method: 'POST',
      url: '/api/admin/transit-routes',
      remoteAddress: nextRemoteAddress(),
      headers: auth(token(admin)),
      payload: {
        routeCode: `EFFECTIVE-${label.slice(0, 10)}-${suffix}`,
        publicName: `Effective ${label}`,
        routeColorHex: '#2468AC',
      },
    });
    expect(route.statusCode).toBe(201);
    const routeId = route.json<{ route: { id: string } }>().route.id;
    const base=`/api/admin/transit-routes/${routeId}/plans`;
    const list=await app.inject({method:'GET',url:base,remoteAddress:nextRemoteAddress(),headers:auth(token(admin))});
    expect(list.statusCode).toBe(200);
    let plan=list.json<{plans:Array<{id:string;revision:number}>}>().plans[0]!;
    const edit=await app.inject({method:'PATCH',url:`${base}/${plan.id}`,remoteAddress:nextRemoteAddress(),headers:auth(token(admin)),payload:{expectedRevision:plan.revision,serviceType:'ONE_WAY'}});
    expect(edit.statusCode).toBe(200);
    plan=edit.json<{plan:{id:string;revision:number}}>().plan;
    const added=await app.inject({method:'POST',url:`${base}/${plan.id}/directions`,remoteAddress:nextRemoteAddress(),headers:auth(token(admin)),payload:{expectedRevision:plan.revision,directionLabel:label,originName:'Origin',destinationName:'Destination',geometry:{type:'LineString',coordinates:[[123.86,10.26],[123.9,10.3]]}}});
    expect(added.statusCode).toBe(200);
    const draft=added.json<{plan:{id:string;revision:number;directions:Array<{directionId:string}>}}>().plan;
    const directionId=draft.directions[0]!.directionId;
    plan=draft;
    for(const action of ['submit','approve','activate']){
      const result=await app.inject({method:'POST',url:`${base}/${plan.id}/${action}`,remoteAddress:nextRemoteAddress(),headers:auth(token(admin)),payload:{expectedRevision:plan.revision,reason:'Isolated integration fixture: independent test route'}});
      expect(result.statusCode).toBe(200);
      plan=result.json<{plan:{id:string;revision:number}}>().plan;
    }
    expect((await app.inject({method:'PATCH',url:`/api/admin/transit-routes/${routeId}`,remoteAddress:nextRemoteAddress(),headers:auth(token(admin)),payload:{status:'ACTIVE'}})).statusCode).toBe(200);
    routeIdsByDirection.set(directionId,routeId);
    return directionId;
  }

  async function createJeepney(label: string): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: '/api/jeepneys',
      remoteAddress: nextRemoteAddress(),
      headers: auth(token(operator)),
      payload: { plateNo: `ER-${label}-${randomUUID().slice(0, 6)}`, colorHex: '#334455' },
    });
    expect(response.statusCode).toBe(201);
    return response.json<{ jeepney: { id: string } }>().jeepney.id;
  }

  async function createGroup(label: string): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: '/api/fleet-groups',
      remoteAddress: nextRemoteAddress(),
      headers: auth(token(operator)),
      payload: { name: `${label} ${randomUUID().slice(0, 8)}` },
    });
    expect(response.statusCode).toBe(201);
    return response.json<{ group: { id: string } }>().group.id;
  }

  async function addJeepneyToGroup(groupId: string, jeepneyId: string): Promise<void> {
    const response = await app.inject({
      method: 'POST',
      url: `/api/fleet-groups/${groupId}/jeepneys`,
      remoteAddress: nextRemoteAddress(),
      headers: auth(token(operator)),
      payload: { jeepneyId },
    });
    expect(response.statusCode).toBe(200);
  }

  async function assignRoute(
    payload: { routeId: string; jeepneyId?: string; groupId?: string },
    expectedStatus = 201,
  ) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/route-assignments',
      remoteAddress: nextRemoteAddress(),
      headers: auth(token(operator)),
      payload,
    });
    expect(response.statusCode).toBe(expectedStatus);
    return response;
  }

  async function submitRequest(payload:RequestPayload,expectedStatus?:201):Promise<RequestFixture>;
  async function submitRequest(payload:RequestPayload,expectedStatus:409):Promise<ErrorFixture>;
  async function submitRequest(payload:RequestPayload,expectedStatus=201):Promise<RequestFixture|ErrorFixture>{
    const response=await app.inject({method:'POST',url:'/api/route-change-requests',remoteAddress:nextRemoteAddress(),headers:auth(token(operator)),payload});
    expect(response.statusCode).toBe(expectedStatus);
    return expectedStatus===201?response.json<{request:RequestFixture}>().request:response.json<ErrorFixture>();
  }
  async function reviewRequest(id:string,decision:'APPROVED'|'REJECTED',reviewNotes?:string,expectedStatus?:200):Promise<RequestFixture>;
  async function reviewRequest(id:string,decision:'APPROVED'|'REJECTED',reviewNotes:string|undefined,expectedStatus:409):Promise<ErrorFixture>;
  async function reviewRequest(id:string,decision:'APPROVED'|'REJECTED',reviewNotes:string|undefined,expectedStatus:null):Promise<RequestFixture|ErrorFixture>;
  async function reviewRequest(id:string,decision:'APPROVED'|'REJECTED',reviewNotes?:string,expectedStatus:number|null=200):Promise<RequestFixture|ErrorFixture>{
    const response=await app.inject({method:'PATCH',url:'/api/admin/route-change-requests/'+id+'/review',remoteAddress:nextRemoteAddress(),headers:auth(token(admin)),payload:{decision,...(reviewNotes?{reviewNotes}:{})}});
    if(expectedStatus!==null)expect(response.statusCode).toBe(expectedStatus);
    return response.statusCode===200?response.json<{request:RequestFixture}>().request:response.json<ErrorFixture>();
  }
  async function getEffectiveRoute(jeepneyId: string): Promise<{
    source: 'DIRECT' | 'GROUP';
    groupId: string | null;
    routeId:string; direction: { id: string } | null; directions: {id:string}[];
  } | null> {
    const response = await app.inject({
      method: 'GET',
      url: `/api/jeepneys/${jeepneyId}/effective-route`,
      headers: auth(token(operator)),
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ effectiveRoute: {
      source: 'DIRECT' | 'GROUP';
      groupId: string | null;
      routeId:string; direction: { id: string } | null; directions: {id:string}[];
    } | null }>().effectiveRoute;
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

let remoteAddressSequence = 1;
function nextRemoteAddress(): string {
  remoteAddressSequence = (remoteAddressSequence % 250) + 1;
  return `127.0.1.${remoteAddressSequence}`;
}
