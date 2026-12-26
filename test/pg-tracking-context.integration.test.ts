import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  bumpTrackingContexts,
  lockTrackingAnchors,
  lockTrackingContexts,
  maxAffectedJeepneys,
  mutationRetries,
} from '../src/db/tracking-context.js';
import type { User } from '../src/domain/identity.js';
import { PgIdentityRepository } from '../src/repositories/pg-identity-repository.js';
import { FleetService } from '../src/services/fleet-service.js';
import { TrackingContextService } from '../src/services/tracking-context-service.js';
import { TrackingVisibilityService } from '../src/services/tracking-visibility-service.js';
import { RouteAssignmentService } from '../src/services/route-assignment-service.js';
import { TransitService } from '../src/services/transit-service.js';
import { VehicleWorkflowService } from '../src/services/vehicle-workflow-service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const databaseSchema = process.env.TEST_DATABASE_SCHEMA ?? 'dbo';
const describeDatabase = databaseUrl === undefined ? describe.skip : describe;

// Stage 13b A006: real concurrent PostgreSQL clients. Barriers are a held advisory key or an open
// transaction plus a wait for the other backend to be queued on that key; never a fixed sleep.
const allChecks = { powerOk: true, simOk: true, serverOk: true, gpsFixOk: true };

describeDatabase('Stage 13b tracking context generation with PostgreSQL', () => {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    options: `-c search_path=${databaseSchema},public`,
    max: 20,
  });
  const repository = new PgIdentityRepository(pool);
  const transit = new TransitService(pool);
  const requests=new RouteAssignmentService(pool);
  const fleet = new FleetService(pool);
  const workflow = new VehicleWorkflowService(pool);
  const context = new TrackingContextService(transit);
  const visibility = new TrackingVisibilityService(pool);
  const suffix = randomUUID().slice(0, 8).toUpperCase();
  const userIds: string[] = [];
  const jeepneyIds: string[] = [];
  const deviceIds: string[] = [];
  let admin: User;
  let operator: User;
  let operatorId: string;
  let directionId: string;
  let otherDirectionId: string;

  beforeAll(async () => {
    admin = await repository.addRole((await createUser('COMMUTER')).id, 'ADMIN');
    operator = await createUser('OPERATOR');
    operatorId = await operatorOf(operator);
    directionId = await createDirection('A');
    otherDirectionId = await createDirection('B');
  });

  afterAll(async () => {
    await pool.query(
      `DELETE FROM traccar_device_mappings WHERE jeepney_id = ANY($1::uuid[])`,
      [jeepneyIds],
    );
    await pool.query('DELETE FROM gps_devices WHERE id = ANY($1::uuid[])', [deviceIds]);
    await pool.query('DELETE FROM gps_setup_requests WHERE jeepney_id = ANY($1::uuid[])', [jeepneyIds]);
    await pool.query('DELETE FROM vehicle_applications WHERE jeepney_id = ANY($1::uuid[])', [jeepneyIds]);
    await pool.query('DELETE FROM audit_logs WHERE actor_user_id = ANY($1::uuid[])', [userIds]);
    await pool.query('DELETE FROM route_change_requests WHERE submitted_by_user_id=ANY($1::uuid[])',[userIds]);
    await pool.query(
      'DELETE FROM vehicle_route_assignments WHERE assigned_by_user_id = ANY($1::uuid[])',
      [userIds],
    );
    await pool.query(
      'DELETE FROM driver_jeepney_assignments WHERE assigned_by_user_id = ANY($1::uuid[])',
      [userIds],
    );
    await pool.query('DELETE FROM fleet_groups WHERE operator_id = $1', [operatorId]);
    await pool.query('DELETE FROM jeepneys WHERE id = ANY($1::uuid[])', [jeepneyIds]);
    await pool.query(
      `DELETE FROM route_directions WHERE route_id IN
         (SELECT id FROM transit_routes WHERE route_code LIKE $1)`,
      [`A006-${suffix}-%`],
    );
    await pool.query('DELETE FROM transit_routes WHERE route_code LIKE $1', [`A006-${suffix}-%`]);
    await pool.query('DELETE FROM drivers WHERE user_id = ANY($1::uuid[])', [userIds]);
    await pool.query('DELETE FROM operators WHERE owner_user_id = ANY($1::uuid[])', [userIds]);
    await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
    await pool.end();
  });

  it('migration 006 starts every jeepney at version 1 with a cutover instant', async () => {
    const jeepneyId = await createJeepney();
    const row = await state(jeepneyId);
    expect(row.version).toBe('1');
    expect(row.changedAt).toBeInstanceOf(Date);
  });

  it('T1/T2: the resolver uses the caller executor and keeps direct-over-group precedence', async () => {
    const jeepneyId = await createJeepney();
    const groupId = await createGroup([jeepneyId]);
    await transit.assignRoute(operator, { groupId, routeId: routeFor(otherDirectionId) });
    await withClient(async (client) => {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO vehicle_route_assignments(jeepney_id, route_id, assigned_by_user_id)
         VALUES ($1, $2, $3)`,
        [jeepneyId, routeFor(directionId), operator.id],
      );
      expect(await transit.resolveEffectiveRoute(jeepneyId, client)).toMatchObject({
        source: 'DIRECT',
        routeId: routeFor(directionId), direction: null, directions: [expect.objectContaining({ id: directionId })],
      });
      expect(await transit.resolveEffectiveRoute(jeepneyId)).toMatchObject({
        source: 'GROUP',
        groupId,
        routeId: routeFor(otherDirectionId), direction: null, directions: [expect.objectContaining({ id: otherDirectionId })],
      });
      await client.query('ROLLBACK');
    });
  });

  it('T3: an A mutation waits for a held B key, then commits its version bump', async () => {
    const jeepneyId = await createJeepney();
    await withClient(async (holder) => {
      await holder.query('BEGIN');
      await lockTrackingContexts(holder, [jeepneyId]);
      const mutation = fleet.updateJeepney(admin, jeepneyId, { status: 'INACTIVE' });
      await waitForWaiters(jeepneyId, 1);
      expect((await state(jeepneyId)).version).toBe('1');
      await holder.query('COMMIT');
      await mutation;
    });
    expect(await state(jeepneyId)).toMatchObject({ version: '2', status: 'INACTIVE' });
  });

  it('T4/T4-X1: a READ COMMITTED reader that waited on the key sees the new committed context', async () => {
    const jeepneyId = await createJeepney();
    await withClient(async (writer) => {
      await withClient(async (reader) => {
        await reader.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        expect((await context.resolve(jeepneyId, reader)).contextVersion).toBe('1');
        await writer.query('BEGIN');
        await lockTrackingContexts(writer, [jeepneyId]);
        await bumpTrackingContexts(writer, [jeepneyId]);
        const waiting = lockTrackingContexts(reader, [jeepneyId]);
        await waitForWaiters(jeepneyId, 1);
        await writer.query('COMMIT');
        await waiting;
        expect((await context.resolve(jeepneyId, reader)).contextVersion).toBe('2');
        await reader.query('COMMIT');
      });
    });
  });

  it('T7-X8: membership removal and a group route assignment serialize; each bumps once', async () => {
    const removed = await createJeepney();
    const kept = await createJeepney();
    const groupId = await createGroup([removed, kept]);
    await withClient(async (holder) => {
      await holder.query('BEGIN');
      await lockTrackingContexts(holder, [removed]);
      const removal = fleet.removeGroupJeepney(operator, groupId, removed);
      await waitForWaiters(removed, 1);
      const assignment = transit.assignRoute(operator, { groupId, routeId: routeFor(directionId) });
      await waitForWaiters(removed, 2);
      await holder.query('COMMIT');
      await Promise.all([removal, assignment]);
    });
    // Removal won the queue; the assignment revalidated without the removed jeepney.
    expect((await state(removed)).version).toBe('2');
    expect((await state(kept)).version).toBe('2');
    expect(await transit.resolveEffectiveRoute(removed)).toBeNull();
    expect(await transit.resolveEffectiveRoute(kept)).toMatchObject({ source: 'GROUP', groupId });
  });

  it('T11: an A→B→A route change advances the version on every change', async () => {
    const jeepneyId = await createJeepney();
    const versions = [(await state(jeepneyId)).version];
    await transit.assignRoute(operator,{jeepneyId,routeId:routeFor(directionId)});
    versions.push((await state(jeepneyId)).version);
    for (const routeDirectionId of [otherDirectionId, directionId]) {
      const request=await requests.submit(operator,{jeepneyId,routeId:routeFor(routeDirectionId)});
      await requests.review(admin,request.id,'APPROVED');
      versions.push((await state(jeepneyId)).version);
    }
    expect(versions).toEqual(['1', '2', '3', '4']);
  });

  it('T8-X8/T13: plan activation rolls back geometry and version together when its audit fails', async () => {
    const ownDirectionId = await createDirection('ROLLBACK');
    const jeepneyId = await createJeepney();
    await transit.assignRoute(operator, { jeepneyId, routeId: routeFor(ownDirectionId) });
    const before = await state(jeepneyId);
    const prepared = await preparePlan(ownDirectionId, { corridorM:250, geometry:{type:'LineString',coordinates:[[123.8,10.2],[123.81,10.21]]} });
    await failAuditFor(await routeOf(ownDirectionId), async () => {
      await expect(activatePlan(ownDirectionId,prepared)).rejects.toMatchObject({ code:'P0001' });
    });
    const direction = await pool.query<{ corridor_m: number; length: number }>(
      'SELECT corridor_m, ST_NPoints(geometry) AS length FROM route_directions WHERE id = $1',
      [ownDirectionId],
    );
    expect(direction.rows[0]).toEqual({ corridor_m: 100, length: 3 });
    expect((await state(jeepneyId)).version).toBe(before.version);

    await activatePlan(ownDirectionId,prepared);
    expect(Number((await state(jeepneyId)).version)).toBe(Number(before.version) + 1);
    const renamed=await preparePlan(ownDirectionId,{originName:'Renamed origin'});
    // Preparing a new snapshot never changes the live context.
    expect(Number((await state(jeepneyId)).version)).toBe(Number(before.version) + 1);
    await activatePlan(ownDirectionId,renamed);
    expect(Number((await state(jeepneyId)).version)).toBe(Number(before.version) + 2);
  });

  it('T15-X7: a mutation blocked beyond its lock budget returns 503 with nothing committed', async () => {
    const jeepneyId = await createJeepney();
    await withClient(async (holder) => {
      await holder.query('BEGIN');
      await lockTrackingContexts(holder, [jeepneyId]);
      const started = Date.now();
      await expect(fleet.updateJeepney(admin, jeepneyId, { status: 'INACTIVE' })).rejects.toMatchObject({
        statusCode: 503,
        code: 'TRACKING_CONTEXT_BUSY',
      });
      // Genuine 55P03: 1 + 3 retries, each waiting out the 2 s lock_timeout.
      expect(Date.now() - started).toBeGreaterThanOrEqual((mutationRetries + 1) * 2000 - 100);
      await holder.query('ROLLBACK');
    });
    expect(await state(jeepneyId)).toMatchObject({ version: '1', status: 'DRAFT' });
  }, 30_000);

  it('T15-X7: route anchor contention retries, times out, and rolls back the route edit', async () => {
    const ownDirectionId = await createDirection('ANCHOR-TIMEOUT');
    const routeId = await routeOf(ownDirectionId);
    const jeepneyId = await createJeepney();
    await transit.assignRoute(operator, { jeepneyId, routeId: routeFor(ownDirectionId) });
    const before = await state(jeepneyId);
    await withClient(async (holder) => {
      await holder.query('BEGIN');
      await lockTrackingAnchors(holder, 'route', [routeId]);
      const started = Date.now();
      await expect(transit.updateRoute(admin, routeId, { status: 'INACTIVE' })).rejects.toMatchObject({
        statusCode: 503,
        code: 'TRACKING_CONTEXT_BUSY',
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual((mutationRetries + 1) * 2000 - 100);
      await holder.query('ROLLBACK');
    });
    expect((await state(jeepneyId)).version).toBe(before.version);
    const route = await pool.query<{ status: string }>('SELECT status FROM transit_routes WHERE id = $1', [routeId]);
    expect(route.rows[0]?.status).toBe('ACTIVE');
  }, 30_000);

  it('T16: a member committed after discovery forces a retry with the complete key set', async () => {
    const member = await createJeepney();
    const lateMember = await createJeepney();
    const groupId = await createGroup([member]);
    await withClient(async (holder) => {
      await holder.query('BEGIN');
      await lockTrackingContexts(holder, [member]);
      const assignment = transit.assignRoute(operator, { groupId, routeId: routeFor(directionId) });
      await waitForWaiters(member, 1);
      await pool.query('INSERT INTO fleet_group_jeepneys(group_id, jeepney_id) VALUES ($1, $2)', [
        groupId,
        lateMember,
      ]);
      await holder.query('COMMIT');
      await assignment;
    });
    expect((await state(member)).version).toBe('2');
    expect((await state(lateMember)).version).toBe('2');
    expect(await transit.resolveEffectiveRoute(lateMember)).toMatchObject({ source: 'GROUP' });
  });

  for (const [target, assignmentScope] of [
    ['direction', 'direct'],
    ['direction', 'group'],
    ['route', 'direct'],
    ['route', 'group'],
  ] as const) {
    it(`T16-X: a new ${assignmentScope} assignment cannot enter after a ${target} edit rechecks`, async () => {
      const newDirectionId = await createDirection(`PHANTOM-${target.toUpperCase()}-${assignmentScope.toUpperCase()}`);
      const routeId = await routeOf(newDirectionId);
      const jeepneyId = await createJeepney();
      const groupId = assignmentScope === 'group' ? await createGroup([jeepneyId]) : undefined;
      const table = target === 'direction' ? 'route_directions' : 'transit_routes';
      const editedId = target === 'direction' ? newDirectionId : routeId;
      const gateKey = BigInt(`0x7${randomUUID().replace(/-/g, '').slice(0, 14)}`).toString();
      const triggerName = `a006_race_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const gate = await pool.connect();
      let edit: Promise<unknown> | undefined;
      let assignment: Promise<unknown> | undefined;
      try {
        await pool.query(
          `CREATE FUNCTION ${triggerName}() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN PERFORM pg_advisory_xact_lock(${gateKey}); RETURN NEW; END $$`,
        );
        await pool.query(
          `CREATE TRIGGER ${triggerName} BEFORE UPDATE ON ${table}
           FOR EACH ROW WHEN (NEW.id = '${editedId}'::uuid)
           EXECUTE FUNCTION ${triggerName}()`,
        );
        await gate.query('SELECT pg_advisory_lock($1::bigint)', [gateKey]);
        edit = target === 'direction'
          ? activatePlan(newDirectionId, await preparePlan(newDirectionId, { corridorM: 150 }))
          : transit.updateRoute(admin, routeId, { status: 'INACTIVE' });
        await waitForAdvisoryWaiterCount(1);
        assignment = transit.assignRoute(
          operator,
          groupId === undefined
            ? { jeepneyId, routeId: routeFor(newDirectionId) }
            : { groupId, routeId: routeFor(newDirectionId) },
        );
        const order = await Promise.race([
          assignment.then(() => 'assignment-committed'),
          waitForAdvisoryWaiterCount(2).then(() => 'assignment-blocked'),
        ]);
        expect(order).toBe('assignment-blocked');
        await gate.query('SELECT pg_advisory_unlock($1::bigint)', [gateKey]);
        await edit;
        if (target === 'direction') {
          await assignment;
          expect((await state(jeepneyId)).version).toBe('2');
        } else {
          await expect(assignment).rejects.toMatchObject({ code: 'ROUTE_NOT_APPROVED' });
          expect((await state(jeepneyId)).version).toBe('1');
        }
      } finally {
        await gate.query('SELECT pg_advisory_unlock($1::bigint)', [gateKey]);
        await Promise.allSettled([edit, assignment].filter((value) => value !== undefined));
        await pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON ${table}`);
        await pool.query(`DROP FUNCTION IF EXISTS ${triggerName}()`);
        gate.release();
      }
    }, 15_000);
  }

  it('T20: the cutover instant is read after the lock is acquired, not at transaction start', async () => {
    const jeepneyId = await createJeepney();
    let released: Date | undefined;
    await withClient(async (holder) => {
      await holder.query('BEGIN');
      await lockTrackingContexts(holder, [jeepneyId]);
      const mutation = fleet.updateJeepney(admin, jeepneyId, { status: 'INACTIVE' });
      await waitForWaiters(jeepneyId, 1);
      released = (await holder.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]?.now;
      await holder.query('COMMIT');
      await mutation;
    });
    expect((await state(jeepneyId)).changedAt.getTime()).toBeGreaterThan(released?.getTime() ?? Infinity);
  });

  it('T21: snapshot mode keeps one consistent version inside a REPEATABLE READ READ ONLY read', async () => {
    const jeepneyId = await createJeepney();
    await withClient(async (snapshot) => {
      await snapshot.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      expect((await context.resolve(jeepneyId, snapshot)).contextVersion).toBe('1');
      await fleet.updateJeepney(admin, jeepneyId, { status: 'INACTIVE' });
      expect((await context.resolve(jeepneyId, snapshot)).contextVersion).toBe('1');
      await snapshot.query('COMMIT');
    });
    expect((await context.resolve(jeepneyId, pool)).contextVersion).toBe('2');
  });

  it('T22: keys are acquired in bigint key order whatever the caller order (deterministic)', async () => {
    const [low = '', high = ''] = await orderedByKey([await createJeepney(), await createJeepney()]);
    await withClient(async (holder) => {
      await withClient(async (first) => {
        await withClient(async (second) => {
          const firstPid = await backendPid(first);
          await holder.query('BEGIN');
          await lockTrackingContexts(holder, [high]);
          await first.query('BEGIN');
          // Caller order high-then-low: the helper must take low first, then queue on high.
          const firstLocks = lockTrackingContexts(first, [high, low]);
          await waitForWaiters(high, 1);
          expect(await holdsKey(firstPid, low)).toBe(true);
          await second.query('BEGIN');
          const secondLocks = lockTrackingContexts(second, [low, high]);
          await waitForWaiters(low, 1);
          await holder.query('COMMIT');
          await firstLocks;
          await first.query('COMMIT');
          await secondLocks;
          await second.query('COMMIT');
        });
      });
    });
  });

  it('T22: an affected set over the cap is rejected before any lock or write', async () => {
    const created = await pool.query<{ id: string }>(
      `INSERT INTO jeepneys(operator_id, created_by_user_id, plate_no, color_hex)
       SELECT $1, $2, 'A006-CAP-' || $3 || '-' || n, '#123456' FROM generate_series(1, $4::int) n
       RETURNING id`,
      [operatorId, operator.id, suffix, maxAffectedJeepneys + 1],
    );
    const ids = created.rows.map((row) => row.id);
    jeepneyIds.push(...ids);
    const groupId = await createGroup(ids);
    // Held group and member keys prove 422 is pre-lock: an attempted lock would time out as 503.
    await withClient(async (holder) => {
      await holder.query('BEGIN');
      await lockTrackingAnchors(holder, 'group', [groupId]);
      await lockTrackingContexts(holder, [ids[0] ?? '']);
      await expect(
        transit.assignRoute(operator, { groupId, routeId: routeFor(directionId) }),
      ).rejects.toMatchObject({ statusCode: 422, code: 'TRACKING_CONTEXT_MUTATION_TOO_LARGE' });
      await holder.query('ROLLBACK');
    });
    const unchanged = await pool.query<{ bumped: string; assignments: string }>(
      `SELECT
         (SELECT count(*) FROM jeepneys WHERE id = ANY($1::uuid[]) AND tracking_context_version <> 1)::text AS bumped,
         (SELECT count(*) FROM vehicle_route_assignments WHERE group_id = $2)::text AS assignments`,
      [ids, groupId],
    );
    expect(unchanged.rows[0]).toEqual({ bumped: '0', assignments: '0' });
  });

  it('T9/T10/T19: the GPS workflow bumps eligibility changes; mapping is create-only', async () => {
    const jeepneyId = await createJeepney();
    const versions = async () => (await state(jeepneyId)).version;
    const application = await workflow.submitApplication(operator, jeepneyId);
    expect(await versions()).toBe('2');
    await workflow.reviewApplication(admin, application.id, 'APPROVED');
    expect(await versions()).toBe('3');
    const request = await workflow.submitGpsRequest(operator, application.id);
    await workflow.transitionGpsRequest(admin, request.id, 'APPROVED', {});
    await workflow.transitionGpsRequest(admin, request.id, 'SCHEDULED', {
      scheduledAt: new Date().toISOString(),
    });
    expect(await versions()).toBe('5');

    const imei = `35${Date.now()}`.slice(0, 15);
    const mapping = await workflow.mapDevice(admin, request.id, {
      imei,
      serialNumber: `A006-${suffix}-${randomUUID().slice(0, 6)}`,
      traccarUniqueId: `a006-${randomUUID()}`,
    });
    deviceIds.push(mapping.gpsDeviceId);
    const mapped = await state(jeepneyId);
    expect(mapped.version).toBe('6');
    expect(mapped.changedAt.getTime()).toBeGreaterThanOrEqual(mapping.mappedAt.getTime());

    await expect(
      workflow.mapDevice(admin, request.id, {
        imei: `36${imei.slice(2)}`,
        serialNumber: `A006-${suffix}-${randomUUID().slice(0, 6)}`,
        traccarUniqueId: `a006-${randomUUID()}`,
      }),
    ).rejects.toMatchObject({ code: 'DEVICE_MAPPING_CONFLICT' });
    expect(await versions()).toBe('6');

    let resolved = await context.resolve(jeepneyId, pool);
    expect(resolved).toMatchObject({ telemetryEligible: false, telemetryIneligibilityReason: 'JEEPNEY_NOT_ACTIVE' });
    await workflow.transitionGpsRequest(admin, request.id, 'INSTALLED', {});
    await workflow.verifyInstallation(admin, request.id, {
      powerOk: true,
      simOk: true,
      serverOk: true,
      gpsFixOk: true,
    });
    resolved = await context.resolve(jeepneyId, pool);
    expect(resolved).toMatchObject({
      contextVersion: '8',
      operatorId,
      telemetryEligible: true,
      telemetryIneligibilityReason: null,
      routeUsability: 'UNASSIGNED',
      mapping: { mappingId: mapping.id, gpsDeviceId: mapping.gpsDeviceId, gpsSetupRequestId: request.id },
    });
    expect(resolved.mapping?.mappedAt.getTime()).toBe(mapping.mappedAt.getTime());

    const ownDirectionId = await createDirection('USABLE');
    await transit.assignRoute(operator, { jeepneyId, routeId: routeFor(ownDirectionId) });
    expect((await context.resolve(jeepneyId, pool)).routeUsability).toBe('USABLE');
    const omitted=await preparePlan(ownDirectionId,{omitAssigned:true});
    await activatePlan(ownDirectionId,omitted);
    expect((await context.resolve(jeepneyId,pool)).effectiveRoute?.directions[0]?.id).not.toBe(ownDirectionId);
    expect((await context.resolve(jeepneyId,pool)).routeUsability).toBe('USABLE');
    await transit.updateRoute(admin,await routeOf(ownDirectionId),{status:'INACTIVE'});
    resolved = await context.resolve(jeepneyId, pool);
    expect(resolved).toMatchObject({ routeUsability: 'INACTIVE', telemetryEligible: true, contextVersion: '11' });
  });

  it('T19: a route conflict is a route-usability outcome, and a missing jeepney is not an error', async () => {
    const jeepneyId = await createJeepney();
    for (const routeDirectionId of [directionId, otherDirectionId]) {
      const groupId = await createGroup([jeepneyId]);
      // Raw insert: the API refuses to create this conflict, but the resolver must classify it.
      await pool.query(
        `INSERT INTO vehicle_route_assignments(group_id, route_id, assigned_by_user_id)
         VALUES ($1, $2, $3)`,
        [groupId, routeFor(routeDirectionId), operator.id],
      );
    }
    expect(await context.resolve(jeepneyId, pool)).toMatchObject({
      routeUsability: 'CONFLICT',
      effectiveRoute: null,
      telemetryIneligibilityReason: 'JEEPNEY_NOT_ACTIVE',
    });
    expect(await context.resolve(randomUUID(), pool)).toMatchObject({
      contextVersion: '0',
      telemetryEligible: false,
      telemetryIneligibilityReason: 'JEEPNEY_NOT_FOUND',
    });
  });

  it('T12: private visibility uses existence semantics and denies other scopes', async () => {
    const jeepneyId = await createJeepney();
    const driver = await createUser('DRIVER');
    const driverId = await associate(driver);
    for (let index = 0; index < 2; index += 1) {
      const groupId = await createGroup([jeepneyId]);
      await pool.query('INSERT INTO fleet_group_drivers(group_id, driver_id) VALUES ($1, $2)', [groupId, driverId]);
    }
    await expect(visibility.assertCanReadPrivateTracking(driver, jeepneyId)).resolves.toBeUndefined();
    await expect(visibility.assertCanReadPrivateTracking(admin, jeepneyId)).resolves.toBeUndefined();
    await expect(visibility.assertCanReadPrivateTracking(operator, jeepneyId)).resolves.toBeUndefined();
    await expect(
      visibility.assertCanReadPrivateTracking(await createUser('DRIVER'), jeepneyId),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      visibility.assertCanReadPrivateTracking(await createUser('OPERATOR'), jeepneyId),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      visibility.assertCanReadPrivateTracking(await createUser('COMMUTER'), jeepneyId),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(visibility.assertCanReadPrivateTracking(admin, randomUUID())).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('T12: a Driver keeps private tracking only while ACTIVE and associated with the jeepney Operator', async () => {
    const jeepneyId = await createJeepney();
    const driver = await createUser('DRIVER');
    const driverId = await associate(driver);
    await pool.query('INSERT INTO fleet_group_drivers(group_id, driver_id) VALUES ($1, $2)', [
      await createGroup([jeepneyId]),
      driverId,
    ]);
    await expect(visibility.assertCanReadPrivateTracking(driver, jeepneyId)).resolves.toBeUndefined();

    // A stale group row must not cross an Operator boundary.
    const otherOperatorId = await operatorOf(await createUser('OPERATOR'));
    await pool.query('UPDATE drivers SET operator_id = $2 WHERE id = $1', [driverId, otherOperatorId]);
    await expect(visibility.assertCanReadPrivateTracking(driver, jeepneyId)).rejects.toMatchObject({
      statusCode: 403,
    });
    await pool.query('UPDATE drivers SET operator_id = $2 WHERE id = $1', [driverId, operatorId]);
    await pool.query(`UPDATE drivers SET status = 'DISABLED' WHERE id = $1`, [driverId]);
    await expect(visibility.assertCanReadPrivateTracking(driver, jeepneyId)).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it('T12: the creator path covers drafts only; the effective-route read keeps its accepted rule', async () => {
    const creator = await createUser('DRIVER');
    await associate(creator);
    const created = await pool.query<{ id: string }>(
      `INSERT INTO jeepneys(operator_id, created_by_user_id, plate_no, color_hex)
       VALUES ($1, $2, $3, '#334455') RETURNING id`,
      [operatorId, creator.id, `A006-${suffix}-${randomUUID().slice(0, 8)}`],
    );
    const jeepneyId = created.rows[0]?.id ?? '';
    jeepneyIds.push(jeepneyId);
    await expect(visibility.assertCanReadPrivateTracking(creator, jeepneyId)).resolves.toBeUndefined();

    await pool.query(`UPDATE jeepneys SET status = 'ACTIVE' WHERE id = $1`, [jeepneyId]);
    await expect(visibility.assertCanReadPrivateTracking(creator, jeepneyId)).rejects.toMatchObject({
      statusCode: 403,
    });
    // Unchanged contract on main: the creator may still read the effective route.
    await expect(transit.getEffectiveRoute(creator, jeepneyId)).resolves.toBeNull();
  });

  it('T26: removeGroupDriver and unassignDriver change visibility without a context bump', async () => {
    const jeepneyId = await createJeepney();
    const driver = await createUser('DRIVER');
    const driverId = await associate(driver);
    const groupId = await createGroup([jeepneyId]);
    await fleet.addGroupDriver(operator, groupId, driverId);
    await fleet.assignDriver(operator, jeepneyId, driverId);
    const before = (await state(jeepneyId)).version;

    await fleet.unassignDriver(operator, jeepneyId);
    expect((await state(jeepneyId)).version).toBe(before);
    await expect(visibility.assertCanReadPrivateTracking(driver, jeepneyId)).resolves.toBeUndefined();

    await fleet.removeGroupDriver(operator, groupId, driverId);
    expect((await state(jeepneyId)).version).toBe(before);
    await expect(visibility.assertCanReadPrivateTracking(driver, jeepneyId)).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it('T22: the cap is enforced again after locking when the committed set grows past 250', async () => {
    const ids = await createJeepneys(maxAffectedJeepneys);
    const extra = await createJeepney();
    const groupId = await createGroup(ids);
    await withClient(async (holder) => {
      await holder.query('BEGIN');
      await lockTrackingContexts(holder, [ids[0] ?? '']);
      const assignment = transit.assignRoute(operator, { groupId, routeId: routeFor(directionId) });
      await waitForWaiters(ids[0] ?? '', 1);
      await pool.query('INSERT INTO fleet_group_jeepneys(group_id, jeepney_id) VALUES ($1, $2)', [groupId, extra]);
      await holder.query('COMMIT');
      await expect(assignment).rejects.toMatchObject({
        statusCode: 422,
        code: 'TRACKING_CONTEXT_MUTATION_TOO_LARGE',
      });
    });
    expect(await bumpedCount([...ids, extra])).toBe(0);
    const assignments = await pool.query('SELECT 1 FROM vehicle_route_assignments WHERE group_id = $1', [groupId]);
    expect(assignments.rowCount).toBe(0);
  });

  it.each(['55P03', '40P01', '40001'])(
    'T15-X7: injected %s retries the whole transaction up to 3 times, then succeeds once',
    async (code) => {
      const jeepneyId = await createJeepney();
      const attempts = await injectAuditError(jeepneyId, code, mutationRetries, () =>
        fleet.updateJeepney(admin, jeepneyId, { status: 'INACTIVE' }).then(() => undefined),
      );
      expect(attempts).toBe(mutationRetries + 1);
      expect(await state(jeepneyId)).toMatchObject({ version: '2', status: 'INACTIVE' });
      expect(await auditCount(jeepneyId, 'JEEPNEY_UPDATED')).toBe(1);
    },
  );

  it('T15-X7: injected 40P01 on every attempt returns 503 after exactly 4 attempts, nothing committed', async () => {
    const jeepneyId = await createJeepney();
    const attempts = await injectAuditError(jeepneyId, '40P01', 1_000, () =>
      expect(fleet.updateJeepney(admin, jeepneyId, { status: 'INACTIVE' })).rejects.toMatchObject({
        statusCode: 503,
        code: 'TRACKING_CONTEXT_BUSY',
      }),
    );
    expect(attempts).toBe(mutationRetries + 1);
    expect(await state(jeepneyId)).toMatchObject({ version: '1', status: 'DRAFT' });
    expect(await auditCount(jeepneyId, 'JEEPNEY_UPDATED')).toBe(0);
  });

  it('T15-X7: a non-retryable SQLSTATE fails on the first attempt without retry', async () => {
    const jeepneyId = await createJeepney();
    const attempts = await injectAuditError(jeepneyId, '23514', 1_000, () =>
      expect(fleet.updateJeepney(admin, jeepneyId, { status: 'INACTIVE' })).rejects.toMatchObject({
        code: '23514',
      }),
    );
    expect(attempts).toBe(1);
    expect(await state(jeepneyId)).toMatchObject({ version: '1', status: 'DRAFT' });
  });

  it('updateRoute bumps every assigned jeepney on a status change only', async () => {
    const routeDirectionId = await createDirection('ROUTE-BUMP');
    const routeId = await routeOf(routeDirectionId);
    const direct = await createJeepney();
    const grouped = await createJeepney();
    const unrelated = await createJeepney();
    await transit.assignRoute(operator, { jeepneyId: direct, routeId });
    await transit.assignRoute(operator, { groupId: await createGroup([grouped]), routeId });
    const before = await versions([direct, grouped, unrelated]);

    await transit.updateRoute(admin, routeId, { publicName: 'Renamed only' });
    expect(await versions([direct, grouped, unrelated])).toEqual(before);

    await transit.updateRoute(admin, routeId, { status: 'INACTIVE' });
    expect(await versions([direct, grouped, unrelated])).toEqual(before.map((version, index) => (index < 2 ? version + 1 : version)));
    expect((await context.resolve(direct, pool)).routeUsability).toBe('INACTIVE');
  });

  it('addGroupJeepney bumps the added jeepney once and no other member', async () => {
    const existing = await createJeepney();
    const added = await createJeepney();
    const groupId = await createGroup([existing]);
    await fleet.addGroupJeepney(operator, groupId, added);
    expect(await versions([existing, added])).toEqual([1, 2]);
  });

  it('T5: application review and a jeepney status change serialize in queue order behind a held key', async () => {
    const { jeepneyId, applicationId } = await pendingApplication();
    await withClient(async (holder) => {
      await holder.query('BEGIN');
      await lockTrackingContexts(holder, [jeepneyId]);
      const review = workflow.reviewApplication(admin, applicationId, 'APPROVED');
      await waitForWaiters(jeepneyId, 1);
      const update = fleet.updateJeepney(admin, jeepneyId, { status: 'INACTIVE' });
      await waitForWaiters(jeepneyId, 2);
      await holder.query('COMMIT');
      await Promise.all([review, update]);
    });
    // Review first (APPROVED), then the status change: one serial order, two bumps.
    expect(await state(jeepneyId)).toMatchObject({ version: '3', status: 'INACTIVE' });
    const application = await pool.query<{ status: string }>(
      'SELECT status::text FROM vehicle_applications WHERE id = $1',
      [applicationId],
    );
    expect(application.rows[0]?.status).toBe('APPROVED');
  });

  it('T6: GPS install then verification queued behind a held key commit in order and become eligible', async () => {
    const { jeepneyId, requestId } = await gpsRequest('SCHEDULED');
    await withClient(async (holder) => {
      await holder.query('BEGIN');
      await lockTrackingContexts(holder, [jeepneyId]);
      const install = workflow.transitionGpsRequest(admin, requestId, 'INSTALLED', {});
      await waitForWaiters(jeepneyId, 1);
      const verify = workflow.verifyInstallation(admin, requestId, allChecks);
      await waitForWaiters(jeepneyId, 2);
      expect((await context.resolve(jeepneyId, pool)).telemetryEligible).toBe(false);
      await holder.query('COMMIT');
      await Promise.all([install, verify]);
    });
    expect(await context.resolve(jeepneyId, pool)).toMatchObject({ contextVersion: '3', telemetryEligible: true });
  });

  it('T6: a status change queued after verification wins; no false ACTIVE is left behind', async () => {
    const { jeepneyId, requestId } = await gpsRequest('INSTALLED');
    await withClient(async (holder) => {
      await holder.query('BEGIN');
      await lockTrackingContexts(holder, [jeepneyId]);
      const verify = workflow.verifyInstallation(admin, requestId, allChecks);
      await waitForWaiters(jeepneyId, 1);
      const deactivate = fleet.updateJeepney(admin, jeepneyId, { status: 'INACTIVE' });
      await waitForWaiters(jeepneyId, 2);
      await holder.query('COMMIT');
      await Promise.all([verify, deactivate]);
    });
    expect(await state(jeepneyId)).toMatchObject({ version: '3', status: 'INACTIVE' });
    expect(await context.resolve(jeepneyId, pool)).toMatchObject({
      telemetryEligible: false,
      telemetryIneligibilityReason: 'JEEPNEY_NOT_ACTIVE',
    });
  });

  it('T7-X8: a group assignment queued before a membership removal applies first; removal bumps after', async () => {
    const removed = await createJeepney();
    const kept = await createJeepney();
    const groupId = await createGroup([removed, kept]);
    await withClient(async (holder) => {
      await holder.query('BEGIN');
      await lockTrackingContexts(holder, [removed]);
      const assignment = transit.assignRoute(operator, { groupId, routeId: routeFor(directionId) });
      await waitForWaiters(removed, 1);
      const removal = fleet.removeGroupJeepney(operator, groupId, removed);
      await waitForWaiters(removed, 2);
      await holder.query('COMMIT');
      await Promise.all([assignment, removal]);
    });
    expect(await versions([removed, kept])).toEqual([3, 2]);
    expect(await transit.resolveEffectiveRoute(removed)).toMatchObject({source:'DIRECT',routeId:routeFor(directionId)});
    expect(await transit.resolveEffectiveRoute(kept)).toMatchObject({ source: 'GROUP', groupId });
  });

  it('T16: plan activation prevents late assignments from entering the affected set', async () => {
    const ownDirectionId = await createDirection('EXPAND');
    const assigned = await createJeepney();
    const late = await createJeepney();
    await transit.assignRoute(operator, { jeepneyId: assigned, routeId: routeFor(ownDirectionId) });
    const plan=await preparePlan(ownDirectionId,{corridorM:180});
    await withClient(async (holder) => {
      await holder.query('BEGIN');
      await lockTrackingContexts(holder,[assigned]);
      const edit=activatePlan(ownDirectionId,plan);
      await waitForWaiters(assigned,1);
      const assignment=transit.assignRoute(operator,{jeepneyId:late,routeId: routeFor(ownDirectionId)});
      await waitForAdvisoryWaiterCount(2);
      await holder.query('COMMIT');
      await Promise.all([edit,assignment]);
    });
    // Existing assignment bumps for activation; late assignment sees only the new geometry.
    expect(await versions([assigned,late])).toEqual([3,2]);
  });

  it('T8-X8: competing route and direction edits on one jeepney serialize; each bumps once', async () => {
    const ownDirectionId = await createDirection('COMPETE');
    const routeId = await routeOf(ownDirectionId);
    const jeepneyId = await createJeepney();
    await transit.assignRoute(operator, { jeepneyId, routeId: routeFor(ownDirectionId) });
    const plan=await preparePlan(ownDirectionId,{geometry:{type:'LineString',coordinates:[[123.8,10.2],[123.81,10.21]]}});
    await withClient(async (holder) => {
      await holder.query('BEGIN');
      await lockTrackingContexts(holder, [jeepneyId]);
      const routeEdit = transit.updateRoute(admin, routeId, { status: 'INACTIVE' });
      await waitForWaiters(jeepneyId, 1);
      const directionEdit=activatePlan(ownDirectionId,plan);
      await waitForAdvisoryWaiterCount(2);
      await holder.query('COMMIT');
      await Promise.all([routeEdit, directionEdit]);
    });
    expect(await versions([jeepneyId])).toEqual([4]);
    const resolved = await context.resolve(jeepneyId, pool);
    expect(resolved.routeUsability).toBe('INACTIVE');
    expect(resolved.effectiveRoute?.directions[0]?.geometry.coordinates).toHaveLength(2);
  });

  it('T13: a failed group route assignment leaves members, versions and the old assignment intact', async () => {
    const members = [await createJeepney(), await createJeepney()];
    const groupId = await createGroup(members);
    const previous = await transit.assignRoute(operator, { groupId, routeId: routeFor(directionId) });
    const before = await versions(members);
    const request=await requests.submit(operator,{groupId,routeId:routeFor(otherDirectionId)});
    await injectAuditError(groupId, 'P0001', 1_000, () =>
      expect(requests.review(admin,request.id,'APPROVED')).rejects.toMatchObject({
        code: 'P0001',
      }),
    );
    expect(await versions(members)).toEqual(before);
    const active = await pool.query<{ id: string }>(
      'SELECT id FROM vehicle_route_assignments WHERE group_id = $1 AND active_to IS NULL',
      [groupId],
    );
    expect(active.rows).toEqual([{ id: previous.id }]);
  });

  it('T13: a failed membership removal keeps the membership and version', async () => {
    const jeepneyId = await createJeepney();
    const groupId = await createGroup([jeepneyId]);
    await transit.assignRoute(operator,{groupId,routeId:routeFor(directionId)});
    await injectAuditError(groupId, 'P0001', 1_000, () =>
      expect(fleet.removeGroupJeepney(operator, groupId, jeepneyId)).rejects.toMatchObject({ code: 'P0001' }),
    );
    expect(await versions([jeepneyId])).toEqual([2]);
    expect(await transit.resolveEffectiveRoute(jeepneyId)).toMatchObject({source:'GROUP',groupId,routeId:routeFor(directionId)});
    expect((await pool.query('SELECT 1 FROM vehicle_route_assignments WHERE jeepney_id=$1',[jeepneyId])).rowCount).toBe(0);
    const membership = await pool.query('SELECT 1 FROM fleet_group_jeepneys WHERE group_id = $1', [groupId]);
    expect(membership.rowCount).toBe(1);
  });

  it('T13: a failed device mapping creates no device or mapping and no bump', async () => {
    const { jeepneyId, requestId } = await gpsRequest('SCHEDULED', false);
    const serialNumber = `A006-${suffix}-${randomUUID().slice(0, 6)}`;
    await injectAuditError(requestId, 'P0001', 1_000, () =>
      expect(
        workflow.mapDevice(admin, requestId, { imei: nextImei(), serialNumber, traccarUniqueId: `a006-${randomUUID()}` }),
      ).rejects.toMatchObject({ code: 'P0001' }),
    );
    expect(await versions([jeepneyId])).toEqual([1]);
    const rows = await pool.query<{ devices: string; mappings: string }>(
      `SELECT (SELECT count(*) FROM gps_devices WHERE serial_number = $1)::text AS devices,
         (SELECT count(*) FROM traccar_device_mappings WHERE gps_setup_request_id = $2)::text AS mappings`,
      [serialNumber, requestId],
    );
    expect(rows.rows[0]).toEqual({ devices: '0', mappings: '0' });
  });

  it('T13: a failed installation verification leaves the request, jeepney status and version unchanged', async () => {
    const { jeepneyId, requestId } = await gpsRequest('INSTALLED');
    await injectAuditError(requestId, 'P0001', 1_000, () =>
      expect(workflow.verifyInstallation(admin, requestId, allChecks)).rejects.toMatchObject({ code: 'P0001' }),
    );
    expect(await state(jeepneyId)).toMatchObject({ version: '1', status: 'APPROVED' });
    const request = await pool.query<{ verification_status: string }>(
      'SELECT verification_status::text FROM gps_setup_requests WHERE id = $1',
      [requestId],
    );
    expect(request.rows[0]?.verification_status).toBe('PENDING');
  });

  async function createJeepneys(count: number): Promise<string[]> {
    const created = await pool.query<{ id: string }>(
      `INSERT INTO jeepneys(operator_id, created_by_user_id, plate_no, color_hex)
       SELECT $1, $2, 'A006-' || $3 || '-' || n, '#123456' FROM generate_series(1, $4::int) n
       RETURNING id`,
      [operatorId, operator.id, randomUUID().slice(0, 8), count],
    );
    const ids = created.rows.map((row) => row.id);
    jeepneyIds.push(...ids);
    return ids;
  }

  async function routeOf(routeDirectionId: string): Promise<string> {
    const result = await pool.query<{ route_id: string }>(
      'SELECT route_id FROM route_directions WHERE id = $1',
      [routeDirectionId],
    );
    return result.rows[0]?.route_id ?? '';
  }

  async function versions(ids: string[]): Promise<number[]> {
    const result = await pool.query<{ id: string; version: string }>(
      'SELECT id, tracking_context_version::text AS version FROM jeepneys WHERE id = ANY($1::uuid[])',
      [ids],
    );
    return ids.map((id) => Number(result.rows.find((row) => row.id === id)?.version));
  }

  async function bumpedCount(ids: string[]): Promise<number> {
    const result = await pool.query<{ bumped: number }>(
      'SELECT count(*)::int AS bumped FROM jeepneys WHERE id = ANY($1::uuid[]) AND tracking_context_version <> 1',
      [ids],
    );
    return result.rows[0]?.bumped ?? -1;
  }

  async function auditCount(entityId: string, action: string): Promise<number> {
    const result = await pool.query<{ total: number }>(
      'SELECT count(*)::int AS total FROM audit_logs WHERE entity_id = $1 AND action = $2',
      [entityId, action],
    );
    return result.rows[0]?.total ?? -1;
  }

  let imeiSequence = 0;
  function nextImei(): string {
    imeiSequence += 1;
    return String(100_000_000_000_000 + Date.now() * 100 + imeiSequence).slice(0, 15);
  }

  async function pendingApplication(): Promise<{ jeepneyId: string; applicationId: string }> {
    const jeepneyId = await createJeepney();
    await pool.query(`UPDATE jeepneys SET status = 'PENDING_APPROVAL' WHERE id = $1`, [jeepneyId]);
    const application = await pool.query<{ id: string }>(
      'INSERT INTO vehicle_applications(jeepney_id, submitted_by_user_id) VALUES ($1, $2) RETURNING id',
      [jeepneyId, operator.id],
    );
    return { jeepneyId, applicationId: application.rows[0]?.id ?? '' };
  }

  // Raw fixture up to a scheduled or installed GPS request (optionally mapped), at version 1.
  async function gpsRequest(
    status: 'SCHEDULED' | 'INSTALLED',
    mapped = true,
  ): Promise<{ jeepneyId: string; requestId: string }> {
    const jeepneyId = await createJeepney();
    await pool.query(`UPDATE jeepneys SET status = 'APPROVED', approved_at = now() WHERE id = $1`, [jeepneyId]);
    const application = await pool.query<{ id: string }>(
      `INSERT INTO vehicle_applications(jeepney_id, submitted_by_user_id, status, reviewed_by_user_id, reviewed_at)
       VALUES ($1, $2, 'APPROVED', $3, now()) RETURNING id`,
      [jeepneyId, operator.id, admin.id],
    );
    const request = await pool.query<{ id: string }>(
      `INSERT INTO gps_setup_requests(vehicle_application_id, jeepney_id, requested_by_user_id, status,
         scheduled_at, installed_at, verification_status)
       VALUES ($1, $2, $3, $4::gps_setup_status, now(),
         CASE WHEN $4 = 'INSTALLED' THEN now() END,
         CASE WHEN $4 = 'INSTALLED' THEN 'PENDING' ELSE 'NOT_STARTED' END::gps_verification_status)
       RETURNING id`,
      [application.rows[0]?.id, jeepneyId, operator.id, status],
    );
    const requestId = request.rows[0]?.id ?? '';
    if (mapped) {
      const device = await pool.query<{ id: string }>(
        'INSERT INTO gps_devices(imei, serial_number) VALUES ($1, $2) RETURNING id',
        [nextImei(), `A006-${suffix}-${randomUUID().slice(0, 8)}`],
      );
      const deviceId = device.rows[0]?.id ?? '';
      deviceIds.push(deviceId);
      await pool.query(
        `INSERT INTO traccar_device_mappings(gps_setup_request_id, gps_device_id, jeepney_id, traccar_unique_id,
           mapped_by_user_id) VALUES ($1, $2, $3, $4, $5)`,
        [requestId, deviceId, jeepneyId, `a006-${randomUUID()}`, admin.id],
      );
    }
    return { jeepneyId, requestId };
  }

  async function orderedByKey(ids: string[]): Promise<string[]> {
    const result = await pool.query<{ id: string }>(
      `SELECT id::text FROM unnest($1::uuid[]) AS id
       ORDER BY hashtextextended('valryde:tracking-context:' || id::text, 0)`,
      [ids],
    );
    return result.rows.map((row) => row.id);
  }

  async function backendPid(client: pg.PoolClient): Promise<number> {
    const result = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    return result.rows[0]?.pid ?? -1;
  }

  async function holdsKey(pid: number, jeepneyId: string): Promise<boolean> {
    const result = await pool.query(
      `SELECT 1 FROM pg_locks
       WHERE locktype = 'advisory' AND granted AND pid = $1 AND objsubid = 1
         AND ((classid::bigint << 32) | objid::bigint)
           = hashtextextended('valryde:tracking-context:' || $2::text, 0)`,
      [pid, jeepneyId],
    );
    return result.rowCount === 1;
  }

  async function createUser(role: 'COMMUTER' | 'DRIVER' | 'OPERATOR'): Promise<User> {
    const user = await repository.createUser({
      email: `a006-${role.toLowerCase()}-${randomUUID()}@example.com`,
      passwordHash: null,
      displayName: `A006 ${role}`,
      role,
      emailVerifiedAt: new Date(),
    });
    userIds.push(user.id);
    return user;
  }

  async function operatorOf(user: User): Promise<string> {
    const result = await pool.query<{ id: string }>('SELECT id FROM operators WHERE owner_user_id = $1', [user.id]);
    return result.rows[0]?.id ?? '';
  }

  async function associate(driver: User): Promise<string> {
    const result = await pool.query<{ id: string }>(
      'UPDATE drivers SET operator_id = $2 WHERE user_id = $1 RETURNING id',
      [driver.id, operatorId],
    );
    return result.rows[0]?.id ?? '';
  }

  const routeIdsByDirection = new Map<string,string>();
  const routeFor = (id:string):string => routeIdsByDirection.get(id)!;
  async function createDirection(label: string): Promise<string> {
    const route = await pool.query<{ id: string }>(
      `INSERT INTO transit_routes(route_code, public_name, route_color_hex, status)
       VALUES ($1, $2, '#2468AC', 'ACTIVE') RETURNING id`,
      [`A006-${suffix}-${label}`, `A006 ${label}`],
    );
    const direction = await pool.query<{ id: string }>(
      `INSERT INTO route_directions(route_id, direction_label, origin_name, destination_name, geometry, status)
       VALUES ($1, 'Outbound', 'Origin', 'Destination',
         ST_SetSRID(ST_GeomFromGeoJSON('{"type":"LineString","coordinates":[[123.86,10.26],[123.9,10.3],[123.92,10.31]]}'), 4326),
         'ACTIVE')
       RETURNING id`,
      [route.rows[0]?.id],
    );
    const id=direction.rows[0]!.id,routeId=route.rows[0]!.id;
    // Real legacy equivalent: backfilled stable slot + approved Normal snapshot.
    await pool.query('INSERT INTO route_operating_direction_slots(id,route_id) VALUES($1,$2)',[id,routeId]);
    const normal=(await pool.query<{id:string}>("UPDATE route_operating_plans SET status='APPROVED',service_type='ONE_WAY' WHERE route_id=$1 RETURNING id",[routeId])).rows[0]!.id;
    await pool.query(`INSERT INTO route_operating_plan_directions(plan_id,route_id,direction_id,direction_label,origin_name,destination_name,geometry,corridor_m,status)
      SELECT $1,route_id,id,direction_label,origin_name,destination_name,geometry,corridor_m,status FROM route_directions WHERE id=$2`,[normal,id]);
    await pool.query('UPDATE route_operating_plan_state SET live_plan_id=$2,default_plan_id=$2 WHERE route_id=$1',[routeId,normal]);
    routeIdsByDirection.set(id,routeId);
    return id;
  }

  async function preparePlan(directionId:string,patch:{corridorM?:number;originName?:string;geometry?:{type:'LineString';coordinates:number[][]};omitAssigned?:boolean}) {
    const routeId=await routeOf(directionId);
    const plan=(await pool.query<{id:string}>(`INSERT INTO route_operating_plans(route_id,name,kind,service_type,status)
      VALUES($1,'Reviewed fixture revision','NORMAL','ONE_WAY','APPROVED') RETURNING id`,[routeId])).rows[0]!.id;
    const slot=patch.omitAssigned?randomUUID():directionId;
    if(patch.omitAssigned) await pool.query('INSERT INTO route_operating_direction_slots(id,route_id) VALUES($1,$2)',[slot,routeId]);
    await pool.query(`INSERT INTO route_operating_plan_directions(plan_id,route_id,direction_id,direction_label,origin_name,destination_name,geometry,corridor_m,status)
      SELECT $1,route_id,$3,CASE WHEN $4::boolean THEN 'Replacement' ELSE direction_label END,
        COALESCE($5,origin_name),destination_name,CASE WHEN $6::text IS NULL THEN geometry ELSE ST_SetSRID(ST_GeomFromGeoJSON($6),4326) END,
        COALESCE($7,corridor_m),status FROM route_directions WHERE id=$2`,[plan,directionId,slot,patch.omitAssigned??false,patch.originName??null,patch.geometry===undefined?null:JSON.stringify(patch.geometry),patch.corridorM??null]);
    return plan;
  }

  async function activatePlan(directionId:string,planId:string):Promise<void>{
    await pool.query('SELECT activate_route_operating_plan($1,$2,$3,$4)',[await routeOf(directionId),planId,admin.id,'MANUAL']);
  }

  async function createJeepney(): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO jeepneys(operator_id, created_by_user_id, plate_no, color_hex)
       VALUES ($1, $2, $3, '#334455') RETURNING id`,
      [operatorId, operator.id, `A006-${suffix}-${randomUUID().slice(0, 8)}`],
    );
    const id = result.rows[0]?.id ?? '';
    jeepneyIds.push(id);
    return id;
  }

  async function createGroup(members: string[]): Promise<string> {
    const result = await pool.query<{ id: string }>(
      'INSERT INTO fleet_groups(operator_id, name) VALUES ($1, $2) RETURNING id',
      [operatorId, `A006 ${randomUUID()}`],
    );
    const groupId = result.rows[0]?.id ?? '';
    await pool.query(
      'INSERT INTO fleet_group_jeepneys(group_id, jeepney_id) SELECT $1, unnest($2::uuid[])',
      [groupId, members],
    );
    return groupId;
  }

  async function state(jeepneyId: string): Promise<{ version: string; changedAt: Date; status: string }> {
    const result = await pool.query<{ version: string; changed_at: Date; status: string }>(
      `SELECT tracking_context_version::text AS version, tracking_context_changed_at AS changed_at,
         status::text AS status FROM jeepneys WHERE id = $1`,
      [jeepneyId],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('Fixture jeepney is missing');
    return { version: row.version, changedAt: row.changed_at, status: row.status };
  }

  async function withClient(work: (client: pg.PoolClient) => Promise<void>): Promise<void> {
    const client = await pool.connect();
    try {
      await work(client);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  // Barrier: resolves once `count` backends are queued on this jeepney's advisory key.
  async function waitForWaiters(jeepneyId: string, count: number): Promise<void> {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const result = await pool.query<{ waiting: number }>(
        `SELECT count(*)::int AS waiting FROM pg_locks
         WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
           AND ((classid::bigint << 32) | objid::bigint)
             = hashtextextended('valryde:tracking-context:' || $1::text, 0)`,
        [jeepneyId],
      );
      if ((result.rows[0]?.waiting ?? 0) >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for ${count} advisory-lock waiter(s)`);
  }

  async function waitForAdvisoryWaiterCount(count: number): Promise<void> {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const result = await pool.query<{ waiting: number }>(
        `SELECT count(*)::int AS waiting FROM pg_locks
         WHERE locktype = 'advisory' AND NOT granted`,
      );
      if ((result.rows[0]?.waiting ?? 0) >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for ${count} advisory-lock waiter(s)`);
  }

  // Simulated SQLSTATE injection, distinct from genuine contention: a trigger on this entity's audit
  // insert (after the business UPDATE, before the version bump) raises `code` on the first `times`
  // attempts. A sequence counts attempts because nextval survives the rollback.
  async function injectAuditError(
    entityId: string,
    code: string,
    times: number,
    work: () => Promise<void>,
  ): Promise<number> {
    const name = `a006_inject_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    await pool.query(`CREATE SEQUENCE ${name}_attempts`);
    await pool.query(
      `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF nextval('${name}_attempts') <= ${times} THEN
           RAISE EXCEPTION 'injected %', '${code}' USING ERRCODE = '${code}';
         END IF;
         RETURN NEW;
       END $$`,
    );
    await pool.query(
      `CREATE TRIGGER ${name} BEFORE INSERT ON audit_logs FOR EACH ROW
       WHEN (NEW.entity_id = '${entityId}') EXECUTE FUNCTION ${name}()`,
    );
    try {
      await work();
      const attempts = await pool.query<{ attempts: string }>(
        `SELECT CASE WHEN is_called THEN last_value ELSE 0 END::text AS attempts FROM ${name}_attempts`,
      );
      return Number(attempts.rows[0]?.attempts);
    } finally {
      await pool.query(`DROP TRIGGER ${name} ON audit_logs`);
      await pool.query(`DROP FUNCTION ${name}()`);
      await pool.query(`DROP SEQUENCE ${name}_attempts`);
    }
  }

  async function failAuditFor(entityId: string, work: () => Promise<void>): Promise<void> {
    await injectAuditError(entityId, 'P0001', 1_000, work);
  }
});
