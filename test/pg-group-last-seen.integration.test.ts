import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { expect, it } from 'vitest';

import { serializeFleetGroupMember } from '../src/domain/fleet.js';
import type { Role, User } from '../src/domain/identity.js';
import { FleetService } from '../src/services/fleet-service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

it.skipIf(databaseUrl === undefined)('returns an authorized checkpoint timestamp without stale location or another tracking context', async () => {
  const pool = new pg.Pool({
    connectionString: databaseUrl, options: `-c search_path=${process.env.TEST_DATABASE_SCHEMA ?? 'dbo'},public`,
  });
  const client = await pool.connect();
  const insert = (table: string, row: Record<string, unknown>) => {
    const keys = Object.keys(row);
    return client.query(`INSERT INTO ${table}(${keys.join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')})`,
      Object.values(row));
  };
  const old = new Date(Date.now() - 180_000);
  const fix = new Date(Date.now() - 60_000);
  const user = async (role: Role): Promise<User> => {
    const id = randomUUID(), displayName = 'Group checkpoint fixture', email = id + '@group-checkpoint.example.test';
    await insert('users', { id, display_name: displayName, email });
    return {
      id, displayName, email, passwordHash: null, status: 'ACTIVE', emailVerifiedAt: old,
      credentialsVersion: 1, roles: [role], createdAt: old, updatedAt: old,
    };
  };
  try {
    await client.query('BEGIN');
    const owner = await user('OPERATOR'), driverUser = await user('DRIVER'), stranger = await user('DRIVER'), foreign = await user('OPERATOR');
    const op = randomUUID(), foreignOp = randomUUID(), driver = randomUUID(), outsider = randomUUID();
    const group = randomUUID(), jeepney = randomUUID(), noHistory = randomUUID();
    const application = randomUUID(), request = randomUUID(), gps = randomUUID(), mapping = randomUUID();
    await insert('operators', { id: op, owner_user_id: owner.id });
    await insert('operators', { id: foreignOp, owner_user_id: foreign.id });
    await insert('drivers', { id: driver, user_id: driverUser.id, operator_id: op });
    await insert('drivers', { id: outsider, user_id: stranger.id, operator_id: op });
    await insert('fleet_groups', { id: group, operator_id: op, name: 'Timestamp fixture' });
    await insert('fleet_group_drivers', { group_id: group, driver_id: driver, created_at: old });
    for (const id of [jeepney, noHistory]) {
      await insert('jeepneys', { id, operator_id: op, created_by_user_id: owner.id,
        plate_no: 'LS-' + id.slice(0, 24), color_hex: '#112233', status: 'ACTIVE', tracking_context_changed_at: old });
      await insert('fleet_group_jeepneys', { group_id: group, jeepney_id: id, created_at: old });
    }
    await insert('vehicle_applications', { id: application, jeepney_id: jeepney, status: 'APPROVED',
      submitted_by_user_id: owner.id, reviewed_by_user_id: owner.id, reviewed_at: old });
    await insert('gps_setup_requests', { id: request, vehicle_application_id: application, jeepney_id: jeepney,
      requested_by_user_id: owner.id, status: 'INSTALLED', installed_at: old,
      verification_status: 'VERIFIED', verified_by_user_id: owner.id, verified_at: old });
    await insert('gps_devices', { id: gps, imei: null, serial_number: gps });
    await insert('traccar_device_mappings', { id: mapping, gps_device_id: gps, gps_setup_request_id: request,
      jeepney_id: jeepney, traccar_unique_id: gps, mapped_by_user_id: owner.id, mapped_at: old });
    await client.query(`INSERT INTO vehicle_latest_states(jeepney_id, writer_fence, mapping_id, gps_device_id,
       mapping_mapped_at, mapping_fingerprint, traccar_device_id, traccar_position_id, fix_time, device_time,
       server_time, latitude, longitude, speed_kph, heading, last_successful_update_at, fresh_until, observed_at,
       location_status, location_reason, tracker_status, status_source, route_resolution,
       context_version, context_cutover_at, route_compliance)
       SELECT j.id, 1, m.id, m.gps_device_id, m.mapped_at, repeat('a',64), 1, 1,
         $2::timestamptz, $2, $2, 10.3, 123.88, 20, 90, $2, $2 + interval '30 seconds', $2,
         'STALE','EXPIRED','OFFLINE','DEVICE','UNASSIGNED',
         j.tracking_context_version, j.tracking_context_changed_at, 'UNKNOWN'
       FROM jeepneys j JOIN traccar_device_mappings m ON m.jeepney_id = j.id
       WHERE j.id = $1`, [jeepney, fix]);

    const service = new FleetService(client as unknown as pg.Pool);
    const read = async (actor: User) => (await service.listGroupMembers(actor, group, { page: 1, pageSize: 100 }))
      .members.map(serializeFleetGroupMember);
    const findVehicle = async (actor: User, id = jeepney) => (await read(actor))
      .find(member => member.memberType === 'JEEPNEY' && member.jeepneyId === id);
    expect(await findVehicle(owner)).toMatchObject({ jeepneyId: jeepney, lastSeenAt: fix.toISOString() });
    const allowed = await findVehicle(driverUser);
    expect(allowed).toMatchObject({ jeepneyId: jeepney, lastSeenAt: fix.toISOString() });
    // This is a registration detail and timestamp, not stale telemetry, a mapping, or an identity record.
    expect(Object.keys(allowed ?? {}).sort()).toEqual(['activeDriverId', 'colorHex', 'description', 'jeepneyId',
      'joinedAt', 'lastSeenAt', 'memberType', 'plateNo', 'status'].sort());
    expect(await findVehicle(owner, noHistory)).toMatchObject({ jeepneyId: noHistory, lastSeenAt: null });
    expect((await read(owner)).find(member => member.memberType === 'DRIVER')).not.toHaveProperty('lastSeenAt');
    await expect(read(stranger)).rejects.toMatchObject({ statusCode: 403 });
    await expect(read(foreign)).rejects.toMatchObject({ statusCode: 403 });
    await expect(read({ ...driverUser, roles: ['OPERATOR', 'DRIVER'] })).rejects.toMatchObject({ statusCode: 403 });

    // Wrong business generation, different mapping, and changed mapping generation all fail closed.
    await client.query('UPDATE vehicle_latest_states SET context_version = context_version + 1 WHERE jeepney_id=$1', [jeepney]);
    expect(await findVehicle(driverUser)).toMatchObject({ lastSeenAt: null });
    await client.query('UPDATE vehicle_latest_states SET context_version = context_version - 1, mapping_id=$2 WHERE jeepney_id=$1', [jeepney, randomUUID()]);
    expect(await findVehicle(driverUser)).toMatchObject({ lastSeenAt: null });
    await client.query("UPDATE vehicle_latest_states SET mapping_id=$2, mapping_mapped_at=mapping_mapped_at - interval '1 second' WHERE jeepney_id=$1", [jeepney, mapping]);
    expect(await findVehicle(driverUser)).toMatchObject({ lastSeenAt: null });
    await client.query("UPDATE vehicle_latest_states SET mapping_mapped_at=mapping_mapped_at + interval '1 second' WHERE jeepney_id=$1", [jeepney]);
    expect(await findVehicle(driverUser)).toMatchObject({ lastSeenAt: fix.toISOString() });

    // A driver joining the group later cannot receive an earlier checkpoint.
    await client.query('UPDATE fleet_group_drivers SET created_at=statement_timestamp() WHERE group_id=$1 AND driver_id=$2', [group, driver]);
    expect(await findVehicle(driverUser)).toMatchObject({ lastSeenAt: null });
    expect(await findVehicle(owner)).toMatchObject({ lastSeenAt: fix.toISOString() });
    await client.query('UPDATE fleet_group_drivers SET created_at=$3 WHERE group_id=$1 AND driver_id=$2', [group, driver, old]);
    // Neither can a newly associated vehicle reveal a fix before its group membership.
    await client.query('UPDATE fleet_group_jeepneys SET created_at=statement_timestamp() WHERE group_id=$1 AND jeepney_id=$2', [group, jeepney]);
    expect(await findVehicle(owner)).toMatchObject({ lastSeenAt: null });
    await client.query('UPDATE fleet_group_jeepneys SET created_at=$3 WHERE group_id=$1 AND jeepney_id=$2', [group, jeepney, old]);
    await client.query("UPDATE fleet_groups SET status='INACTIVE' WHERE id=$1", [group]);
    expect(await findVehicle(driverUser)).toMatchObject({ lastSeenAt: null });
  } finally {
    try { await client.query('ROLLBACK'); }
    finally { client.release(); await pool.end(); }
  }
}, 15_000);
