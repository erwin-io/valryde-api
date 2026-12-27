import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { expect, it } from 'vitest';

import { AdminTrackingReadService } from '../src/tracking/admin-tracking-read-service.js';
import { projectAdaptiveMobile, type PrivateLiveRecord } from '../src/tracking/adaptive-mobile-projection.js';
import { TransitService } from '../src/services/transit-service.js';
import { MobileTrackingReadService } from '../src/tracking/mobile-tracking-read-service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

it.skipIf(databaseUrl === undefined)('scopes mobile tracking with real PostgreSQL and hides unfit fixes', async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${process.env.TEST_DATABASE_SCHEMA ?? 'dbo'},public` });
  const client = await pool.connect();
  const insert = (table: string, row: Record<string, unknown>) => {
    const keys = Object.keys(row);
    return client.query(`INSERT INTO ${table}(${keys.join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')})`,
      Object.values(row));
  };
  const user = async () => {
    const id = randomUUID();
    await insert('users', { id, email: id + '@mobile-snapshot.example.test', display_name: 'Synthetic User' });
    return id;
  };
  try {
    await client.query('SELECT pg_advisory_lock(8642100013)');
    await client.query('BEGIN');
    const owner = await user();
    const otherOwner = await user();
    const driverUser = await user();
    await insert('operators', { id: randomUUID(), owner_user_id: driverUser });
    const driver = randomUUID(), group = randomUUID(), jeepney = randomUUID(), route = randomUUID(), direction = randomUUID();
    const op = randomUUID(), otherOp = randomUUID(), application = randomUUID(), request = randomUUID();
    const gps = randomUUID(), mapping = randomUUID();
    const actor = (id: string, roles: string[]) => ({ id, roles });
    await insert('operators', { id: op, owner_user_id: owner });
    await insert('operators', { id: otherOp, owner_user_id: otherOwner });
    await insert('drivers', { id: driver, user_id: driverUser, operator_id: op });
    await insert('fleet_groups', { id: group, operator_id: op, name: 'Synthetic Group' });
    await insert('fleet_group_drivers', { group_id: group, driver_id: driver });
    const plate = 'VR-' + jeepney.slice(0, 24);
    await insert('jeepneys', { id: jeepney, operator_id: op, created_by_user_id: owner,
      plate_no: plate, color_hex: '#112233', status: 'ACTIVE' });
    await insert('fleet_group_jeepneys', { group_id: group, jeepney_id: jeepney });
    await insert('driver_jeepney_assignments',{driver_id:driver,jeepney_id:jeepney,assigned_by_user_id:owner});
    await insert('transit_routes', { id: route, route_code: route, public_name: 'Synthetic Route',
      route_color_hex: '#123456', status: 'ACTIVE' });
    await client.query(`INSERT INTO route_directions(id, route_id, direction_label, origin_name, destination_name, geometry, status)
      VALUES ($1, $2, 'OUTBOUND', 'A', 'B', ST_GeomFromText('LINESTRING(123.88 10.29,123.88 10.31)', 4326), 'ACTIVE')`, [direction, route]);
    const assignment = randomUUID();
    await insert('vehicle_route_assignments',{id:assignment,jeepney_id:jeepney,route_id:route,assigned_by_user_id:owner});
    const now = new Date();
    await insert('vehicle_applications', { id: application, jeepney_id: jeepney, status: 'APPROVED',
      submitted_by_user_id: owner, reviewed_by_user_id: owner, reviewed_at: now });
    await insert('gps_setup_requests', { id: request, vehicle_application_id: application, jeepney_id: jeepney,
      requested_by_user_id: owner, status: 'INSTALLED', installed_at: now,
      verification_status: 'VERIFIED', verified_by_user_id: owner, verified_at: now });
    const imei = gps.replaceAll(/[^0-9]/g, '').padEnd(15, '0').slice(0, 15);
    await insert('gps_devices', { id: gps, imei, serial_number: gps });
    await insert('traccar_device_mappings', { id: mapping, gps_device_id: gps, gps_setup_request_id: request,
      jeepney_id: jeepney, traccar_unique_id: gps, mapped_by_user_id: owner, mapped_at: now });
    await client.query(`UPDATE tracking_bridge_leases SET phase = 'RUNNING', fence = fence + 1,
      owner_id = $1, heartbeat_at = clock_timestamp(), expires_at = clock_timestamp() + interval '60 seconds'
      WHERE deployment_key = 'primary'`, [randomUUID()]);
    await client.query(`INSERT INTO vehicle_latest_states(jeepney_id, writer_fence, mapping_id, gps_device_id,
      mapping_mapped_at, mapping_fingerprint, traccar_device_id, traccar_position_id, fix_time, device_time,
      server_time, latitude, longitude, speed_kph, heading, last_successful_update_at, fresh_until, observed_at,
      location_status, location_reason, tracker_status, status_source, route_id, route_direction_id, route_assignment_id, route_resolution,
      context_version, context_cutover_at, route_compliance, distance_m)
      SELECT j.id, lease.fence, m.id, m.gps_device_id, m.mapped_at, repeat('a',64), 1, 1,
        stamp.fix, stamp.fix, stamp.fix, 10.3, 123.88, 20, 90, stamp.fix,
        stamp.fix + interval '30 seconds', stamp.fix,
        'FRESH','VALID_FIX','ONLINE','DEVICE',$3,$2,$4,'RESOLVED',j.tracking_context_version,
        j.tracking_context_changed_at,'ON_ROUTE',0
      FROM jeepneys j JOIN traccar_device_mappings m ON m.jeepney_id = j.id
      CROSS JOIN tracking_bridge_leases lease CROSS JOIN (SELECT statement_timestamp() - interval '1 second' AS fix) stamp
      WHERE j.id = $1`, [jeepney, direction, route, assignment]);

    const read = new MobileTrackingReadService(client);
    expect((await read.route(route)).vehicles).toMatchObject([{jeepneyId:jeepney,routeId:route,directionId:direction,position:{speedKph:20}}]);
    await expect(read.route(randomUUID())).rejects.toMatchObject({statusCode:404});
    expect((await read.driverVehicle(driverUser)).vehicles).toMatchObject([{jeepneyId:jeepney,routeId:route,directionId:direction}]);
    await expect(read.driverVehicle(otherOwner)).rejects.toMatchObject({statusCode:404});
    expect((await new AdminTrackingReadService(client).operatorVehicles(owner)).vehicles).toMatchObject([{jeepneyId:jeepney,assignedRouteId:route,routeId:route,groupIds:[group]}]);
    expect((await new AdminTrackingReadService(client).operatorVehicles(otherOwner)).vehicles).toEqual([]);
    const effective = await new TransitService(pool).resolveEffectiveRoute(jeepney,client);
    expect(effective).toMatchObject({routeId:route, direction:{id:direction}, directions:[{id:direction}]});
    await client.query("UPDATE vehicle_latest_states SET route_resolution='AMBIGUOUS',route_direction_id=NULL,route_compliance='UNKNOWN' WHERE jeepney_id=$1",[jeepney]);
    expect((await new TransitService(pool).resolveEffectiveRoute(jeepney,client))?.direction).toBeNull();
    expect((await read.direction(direction)).vehicles).toEqual([]);
    expect((await read.directionEntitlements(direction)).vehicles).toMatchObject([{jeepneyId:jeepney,routeId:route,directionId:direction}]);
    // Candidate set union is only a prefilter: direct routes still override
    // group inheritance, multiple inherited assignments are conflicted, and
    // status-only/no-fix rows are entitled independently of durable telemetry.
    await client.query('SAVEPOINT direction_scope_union');
    try {
      const foreignRoute=randomUUID(), foreignDirection=randomUUID(), otherGroup=randomUUID();
      await insert('transit_routes',{id:foreignRoute,route_code:foreignRoute,public_name:'Other route',route_color_hex:'#123456',status:'ACTIVE'});
      await client.query(`INSERT INTO route_directions(id,route_id,direction_label,origin_name,destination_name,geometry,status)
        VALUES($1,$2,'FOREIGN','C','D',ST_GeomFromText('LINESTRING(123.88 10.29,123.88 10.31)',4326),'ACTIVE')`,[foreignDirection,foreignRoute]);
      await insert('vehicle_route_assignments',{group_id:group,route_id:foreignRoute,assigned_by_user_id:owner});
      expect((await read.directionEntitlements(direction)).vehicles.map(v=>v.jeepneyId)).toEqual([jeepney]);
      expect((await read.directionEntitlements(foreignDirection)).vehicles).toEqual([]);
      // Direct is closed; foreign group alone becomes authoritative.
      await client.query('UPDATE vehicle_route_assignments SET active_to=clock_timestamp() WHERE id=$1',[assignment]);
      expect((await read.directionEntitlements(direction)).vehicles).toEqual([]);
      expect((await read.directionEntitlements(foreignDirection)).vehicles.map(v=>v.jeepneyId)).toEqual([jeepney]);
      // Additional inherited group means conflict, not arbitrary first route.
      await insert('fleet_groups',{id:otherGroup,operator_id:op,name:'Other group'});
      await insert('fleet_group_jeepneys',{group_id:otherGroup,jeepney_id:jeepney});
      await insert('vehicle_route_assignments',{group_id:otherGroup,route_id:route,assigned_by_user_id:owner});
      expect((await read.directionEntitlements(direction)).vehicles).toEqual([]);
      expect((await read.directionEntitlements(foreignDirection)).vehicles).toEqual([]);
      // Direct assignment overrides both conflicting groups, even for a mapped
      // status-only row without a durable position. Public SQL snapshot is empty.
      await insert('vehicle_route_assignments',{jeepney_id:jeepney,route_id:route,assigned_by_user_id:owner});
      await client.query(`UPDATE vehicle_latest_states SET traccar_position_id=NULL,fix_time=NULL,device_time=NULL,server_time=NULL,
        latitude=NULL,longitude=NULL,speed_kph=NULL,heading=NULL,last_successful_update_at=NULL,fresh_until=NULL,observed_at=NULL,
        location_status='UNKNOWN',location_reason='NO_FIX',route_direction_id=NULL,route_resolution='AMBIGUOUS',route_compliance='UNKNOWN',distance_m=NULL
        WHERE jeepney_id=$1`,[jeepney]);
      expect((await read.directionEntitlements(direction)).vehicles.map(v=>v.jeepneyId)).toEqual([jeepney]);
      expect((await read.directionEntitlements(foreignDirection)).vehicles).toEqual([]);
      expect((await read.direction(direction)).vehicles).toEqual([]);
    } finally { await client.query('ROLLBACK TO SAVEPOINT direction_scope_union'); }
    await client.query("UPDATE vehicle_latest_states SET route_compliance='OFF_ROUTE',reentry_required=true,distance_m=400 WHERE jeepney_id=$1",[jeepney]);
    expect((await read.group(group,actor(owner,['OPERATOR']))).vehicles).toMatchObject([{routeId:route,directionId:null,routeCompliance:'OFF_ROUTE'}]);
    expect((await new AdminTrackingReadService(client).vehicle(jeepney)).vehicle).toMatchObject({routeId:route,directionId:null,routeCompliance:'OFF_ROUTE',deviationDistanceM:400});
    await client.query("UPDATE vehicle_latest_states SET route_resolution='RESOLVED',route_direction_id=$2,route_compliance='ON_ROUTE',reentry_required=false,distance_m=0 WHERE jeepney_id=$1",[jeepney,direction]);
    // A dedicated read-only role must not rely on owner privileges or unrelated identity tables.
    const readerRole = 'commuter_reader_' + randomUUID().replaceAll('-', '');
    const schema = process.env.TEST_DATABASE_SCHEMA ?? 'dbo';
    if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('Invalid fixture schema');
    await client.query(`CREATE ROLE "${readerRole}" NOLOGIN`);
    await client.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${readerRole}"`);
    await client.query(`GRANT SELECT ON route_directions, transit_routes, fleet_groups, operators,
      fleet_group_drivers, drivers, tracking_bridge_leases, vehicle_latest_states, jeepneys,
      fleet_group_jeepneys, traccar_device_mappings, gps_devices, gps_setup_requests,
      vehicle_applications, vehicle_route_assignments TO "${readerRole}"`);
    await client.query(`SET LOCAL ROLE "${readerRole}"`);
    try {
      expect((await read.direction(direction)).vehicles).toMatchObject([{jeepneyId:jeepney,plateNo:plate,colorHex:'#112233'}]);
      expect((await read.route(route)).vehicles).toMatchObject([{jeepneyId:jeepney,routeId:route,plateNo:plate}]);
      const fleet = await read.group(group, actor(owner, ['OPERATOR']));
      expect(fleet.vehicles).toHaveLength(1);
      expect(fleet.vehicles[0]).not.toHaveProperty('plateNo');
      expect(fleet.vehicles[0]).not.toHaveProperty('colorHex');
      await expect(read.group(group, actor(otherOwner, ['OPERATOR']))).rejects.toMatchObject({statusCode:404});
      const privileges = await client.query<{ writable:boolean; identity_readable:boolean }>(
        "SELECT has_table_privilege(current_user,'jeepneys','INSERT,UPDATE,DELETE') AS writable," +
        " has_table_privilege(current_user,'users','SELECT') AS identity_readable");
      expect(privileges.rows[0]).toEqual({writable:false,identity_readable:false});
    } finally { await client.query('RESET ROLE'); }

    expect((await read.direction(direction)).vehicles).toMatchObject([{ jeepneyId: jeepney, plateNo: plate, colorHex: '#112233' }]);
    expect((await read.group(group, actor(owner, ['OPERATOR']))).vehicles[0]).not.toHaveProperty('plateNo');
    expect((await read.group(group, actor(owner, ['OPERATOR']))).vehicles[0]).not.toHaveProperty('colorHex');
    expect((await read.group(group, actor(owner, ['OPERATOR']))).vehicles).toMatchObject([{ jeepneyId: jeepney }]);
    expect((await read.group(group, actor(driverUser, ['DRIVER']))).vehicles).toMatchObject([{ jeepneyId: jeepney }]);
    await expect(read.group(group, actor(otherOwner, ['OPERATOR']))).rejects.toMatchObject({ statusCode: 404 });
    await expect(read.group(group, actor(driverUser, ['OPERATOR', 'DRIVER']))).rejects.toMatchObject({ statusCode: 404 });
    await client.query('UPDATE drivers SET operator_id = $1 WHERE id = $2', [otherOp, driver]);
    await expect(read.group(group, actor(driverUser, ['DRIVER']))).rejects.toMatchObject({ statusCode: 404 });
    await client.query('UPDATE drivers SET operator_id = $1 WHERE id = $2', [op, driver]);
    await expect(read.direction(randomUUID())).rejects.toMatchObject({ statusCode: 404 });

    await client.query('UPDATE vehicle_latest_states SET distance_m = 500 WHERE jeepney_id = $1', [jeepney]);
    expect(await read.direction(direction)).toMatchObject({ availability: 'AVAILABLE', vehicles: [] });
    expect((await read.group(group, actor(owner, ['OPERATOR']))).vehicles).toHaveLength(1);
    await client.query("UPDATE vehicle_latest_states SET route_compliance = 'OFF_ROUTE', reentry_required = true WHERE jeepney_id = $1", [jeepney]);
    expect(await read.direction(direction)).toMatchObject({ availability: 'AVAILABLE', vehicles: [] });
    expect((await read.group(group, actor(driverUser, ['DRIVER']))).vehicles).toMatchObject([{ routeCompliance: 'OFF_ROUTE' }]);
    await client.query('DELETE FROM fleet_group_drivers WHERE group_id = $1 AND driver_id = $2', [group, driver]);
    await expect(read.group(group, actor(driverUser, ['DRIVER']))).rejects.toMatchObject({ statusCode: 404 });

    await client.query(`UPDATE vehicle_latest_states SET fix_time = statement_timestamp() - interval '31 seconds',
      fresh_until = statement_timestamp() - interval '1 second' WHERE jeepney_id = $1`, [jeepney]);
    expect(await read.group(group, actor(owner, ['OPERATOR']))).toMatchObject({ availability: 'AVAILABLE', vehicles: [] });
    // A physically stale durable checkpoint is not permission expiry.
    // Redis data is independently checked against these current generations.
    expect(await read.directionEntitlements(direction)).toMatchObject({ availability: 'AVAILABLE',
      vehicles: [{jeepneyId: jeepney, directionId: direction}] });
    expect(await read.groupEntitlements(group, actor(owner, ['OPERATOR']))).toMatchObject({ availability: 'AVAILABLE',
      vehicles: [{jeepneyId: jeepney}] });
    await expect(read.groupEntitlements(group, actor(otherOwner, ['OPERATOR']))).rejects.toMatchObject({statusCode:404});
    const entitlement = await read.directionEntitlements(direction);
    const e = entitlement.vehicles[0];
    if (e === undefined) throw new Error('Missing fixture entitlement');
    const hotFix = new Date(Date.parse(entitlement.snapshotAt) - 1_000);
    const hot: PrivateLiveRecord = {
      schemaVersion: 1, jeepneyId: jeepney, routeId: route, directionId: direction,
      writerFence: e.writerFence, contextVersion: e.contextVersion, revision: '10',
      routeCompliance: 'ON_ROUTE', commuterEligible: true, distanceM: 0,
      trackerStatus:'ONLINE', motionStatus:'MOVING',
      availableUntil: new Date(hotFix.getTime()+30_000).toISOString(),
      position: {latitude:10.301,longitude:123.88,heading:90,speedKph:20,fixTime:hotFix.toISOString()},
    };
    const readHot = async () => new Map([[jeepney, hot]]);
    expect(await projectAdaptiveMobile(entitlement,readHot)).toMatchObject({
      availability:'AVAILABLE',vehicles:[{jeepneyId:jeepney,plateNo:plate,colorHex:'#112233',position:{latitude:10.301}}],
    });
    const routeHot = new MobileTrackingReadService(client,async()=>new Map([[jeepney,{...hot,directionId:null,routeCompliance:'UNKNOWN',commuterEligible:false,routeCorridorEligible:true}]]));
    expect((await routeHot.route(route)).vehicles).toMatchObject([{jeepneyId:jeepney,routeId:route,directionId:null,routeCompliance:'UNKNOWN',position:{speedKph:20}}]);
    const admin = new AdminTrackingReadService(client,readHot);
    expect(await admin.vehicle(jeepney)).toMatchObject({vehicle:{locationStatus:'CURRENT',
      stateRevision:'10',position:{latitude:10.301}}});
    const offRoute = new AdminTrackingReadService(client,async()=>new Map([[jeepney,{...hot,directionId:null,routeCompliance:'OFF_ROUTE',distanceM:350}]]));
    expect((await offRoute.vehicle(jeepney)).vehicle).toMatchObject({routeId:route,directionId:null,routeCompliance:'OFF_ROUTE',deviationDistanceM:350});
    const outage = new AdminTrackingReadService(client,async()=>{throw new Error('fixture Redis outage');});
    expect(await outage.vehicle(jeepney)).toMatchObject({vehicle:{locationStatus:'LAST_KNOWN',
      trackerStatus:'UNKNOWN',availableUntil:null}});


    await client.query("UPDATE tracking_bridge_leases SET phase = 'BACKOFF' WHERE deployment_key = 'primary'");
    expect(await read.group(group, actor(owner, ['OPERATOR']))).toMatchObject({ availability: 'UNAVAILABLE', vehicles: [] });
    expect(await read.directionEntitlements(direction)).toMatchObject({availability:'UNAVAILABLE',vehicles:[]});


    await client.query("UPDATE transit_routes SET status = 'INACTIVE' WHERE id = $1", [route]);
    await expect(read.direction(direction)).rejects.toMatchObject({ statusCode: 404 });
  } finally {
    try { await client.query('ROLLBACK'); await client.query('SELECT pg_advisory_unlock(8642100013)'); }
    finally { client.release(); await pool.end(); }
  }
}, 15_000);
