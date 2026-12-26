import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { expect, it } from 'vitest';

import type { User } from '../src/domain/identity.js';
import { TrackingVisibilityService } from '../src/services/tracking-visibility-service.js';
import { PgTrackingMappingRepository, SampledTrackingHistoryService } from '../src/tracking/tracking-history-service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

it.skipIf(databaseUrl === undefined)('retains actual minute checkpoint samples transactionally through restricted Bridge writes', async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl, options: '-c search_path=dbo,public' });
  const client = await pool.connect();
  const insert = (table: string, row: Record<string, unknown>) => {
    const keys = Object.keys(row);
    return client.query(`INSERT INTO ${table}(${keys.join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')})`,
      Object.values(row));
  };
  const stamp = (offsetSeconds: number) => new Date(minute + offsetSeconds * 1000);
  const minute = Math.floor(Date.now() / 60_000) * 60_000 - 5 * 60_000;
  const cutoff = stamp(-60);
  const owner = randomUUID(), jeepney = randomUUID(), gps = randomUUID(), mapping = randomUUID();
  const application = randomUUID(), request = randomUUID(), route = randomUUID(), direction = randomUUID();
  const admin: User = {
    id: owner, email: 'sample.history@example.test', displayName: 'Fixture admin', roles: ['ADMIN'],
    passwordHash: null, status: 'ACTIVE', emailVerifiedAt: cutoff, credentialsVersion: 1,
    createdAt: cutoff, updatedAt: cutoff,
  };
  const range = { from: stamp(-120).toISOString(), to: stamp(300).toISOString() };

  try {
    await client.query('SELECT pg_advisory_lock(8642100013)');
    await client.query('BEGIN');
    await insert('users', { id: owner, email: owner + '@sample-history.example.test', display_name: 'Synthetic' });
    await insert('jeepneys', { id: jeepney, created_by_user_id: owner, plate_no: jeepney, color_hex: '#112233', status: 'ACTIVE',
      tracking_context_changed_at: cutoff });
    await insert('transit_routes',{id:route,route_code:route,public_name:'Sample route',route_color_hex:'#112233',status:'ACTIVE'});
    await client.query("INSERT INTO route_directions(id,route_id,direction_label,origin_name,destination_name,geometry,status) VALUES($1,$2,'Outbound','A','B',ST_GeomFromText('LINESTRING(123.88 10.3,123.89 10.31)',4326),'ACTIVE')",[direction,route]);
    await insert('vehicle_route_assignments',{jeepney_id:jeepney,route_id:route,assigned_by_user_id:owner});
    await insert('vehicle_applications', { id: application, jeepney_id: jeepney, status: 'APPROVED',
      submitted_by_user_id: owner, reviewed_by_user_id: owner, reviewed_at: cutoff });
    await insert('gps_setup_requests', { id: request, vehicle_application_id: application, jeepney_id: jeepney,
      requested_by_user_id: owner, status: 'INSTALLED', installed_at: cutoff,
      verification_status: 'VERIFIED', verified_by_user_id: owner, verified_at: cutoff });
    await insert('gps_devices', { id: gps, imei: gps.replaceAll(/[^0-9]/g, '').padEnd(15, '0').slice(0, 15), serial_number: gps });
    await insert('traccar_device_mappings', { id: mapping, gps_device_id: gps, gps_setup_request_id: request,
      jeepney_id: jeepney, traccar_unique_id: gps, mapped_by_user_id: owner, mapped_at: cutoff });
        // Database keeps sub-millisecond mapping/context instants; the actual Bridge uses JS Date.
    await client.query("UPDATE traccar_device_mappings SET mapped_at = mapped_at + interval '456 microseconds' WHERE id=$1", [mapping]);
    await client.query("UPDATE jeepneys SET tracking_context_changed_at = tracking_context_changed_at + interval '789 microseconds' WHERE id=$1", [jeepney]);
    const lease = await client.query<{ fence: string }>(`UPDATE tracking_bridge_leases SET phase = 'RUNNING', fence = fence + 1,
      owner_id = $1, heartbeat_at = clock_timestamp(), expires_at = clock_timestamp() + interval '60 seconds'
      WHERE deployment_key = 'primary' RETURNING fence`, [randomUUID()]);
    const fence = lease.rows[0]!.fence;
    const context = await client.query<{ tracking_context_version: string; tracking_context_changed_at: Date }>(
      'SELECT tracking_context_version, tracking_context_changed_at FROM jeepneys WHERE id = $1', [jeepney]);
    await client.query(await readFile(new URL('../db/grants/tracking_bridge_role.sql', import.meta.url), 'utf8'));
    const sample = (position: number, seconds: number, reason = 'VALID_FIX', status = 'FRESH') => {
      const time = stamp(seconds);
      return client.query(`INSERT INTO vehicle_latest_states (jeepney_id, writer_fence, mapping_id, gps_device_id,
        mapping_mapped_at, mapping_fingerprint, traccar_device_id, traccar_position_id, fix_time, device_time,
        server_time, latitude, longitude, speed_kph, heading, last_successful_update_at, fresh_until, observed_at,
        location_status, location_reason, context_version, context_cutover_at, route_id, route_direction_id, route_resolution)
        VALUES ($1,$2,$3,$4,$5,repeat('a',64),1,$6,$7,$7,$7,10.3,$8,20,90,$7,$7::timestamptz+interval '30 seconds',$7,$9,$10,$11,$12,$13,$14,$15)
        ON CONFLICT (jeepney_id) DO UPDATE SET revision=vehicle_latest_states.revision+1,
          traccar_position_id=EXCLUDED.traccar_position_id, fix_time=EXCLUDED.fix_time, device_time=EXCLUDED.device_time,
          server_time=EXCLUDED.server_time, longitude=EXCLUDED.longitude, last_successful_update_at=EXCLUDED.last_successful_update_at,
          fresh_until=EXCLUDED.fresh_until, observed_at=EXCLUDED.observed_at,
          location_status=EXCLUDED.location_status, location_reason=EXCLUDED.location_reason,
          route_id=EXCLUDED.route_id,route_direction_id=EXCLUDED.route_direction_id,route_resolution=EXCLUDED.route_resolution`,
      [jeepney, fence, mapping, gps, cutoff, position, time, 123 + position/100, status, reason,
        context.rows[0]!.tracking_context_version, context.rows[0]!.tracking_context_changed_at, route, position===2?direction:null, position===2?'RESOLVED':'AMBIGUOUS']);
    };
    await client.query('SET LOCAL ROLE valryde_tracking_bridge');
    await sample(1, -70); // pre-mapping
    await sample(7, -60); // truncated mapping millisecond is still before true DB cutoffs
    await sample(2, 5);
    await sample(3, 45); // same minute
    await sample(4, 65);
    await sample(4, 65); // repeated fix
    await sample(5, 125, 'INVALID_FIX', 'INVALID');
    await client.query("UPDATE vehicle_latest_states SET location_status = 'STALE', location_reason = 'EXPIRED' WHERE jeepney_id = $1", [jeepney]);
    await client.query('SAVEPOINT fixture_rollback');
    await sample(6, 185);
    await client.query('ROLLBACK TO SAVEPOINT fixture_rollback');
    await client.query('SAVEPOINT restricted');
    await expect(client.query('SELECT * FROM vehicle_tracking_history_samples')).rejects.toMatchObject({ code: '42501' });
    await client.query('ROLLBACK TO SAVEPOINT restricted');
    await client.query('RESET ROLE');

    const visibility = new TrackingVisibilityService(pool);
    const service = new SampledTrackingHistoryService(client, {
      assertCanReadPrivateTracking: (actor, id) => visibility.assertCanReadPrivateTracking(actor, id, client),
    }, new PgTrackingMappingRepository(client));
    const stored = await client.query<{ exact: boolean }>(`SELECT bool_and(h.mapping_mapped_at = m.mapped_at) AS exact
      FROM vehicle_tracking_history_samples h JOIN traccar_device_mappings m ON m.id=h.mapping_id WHERE h.jeepney_id=$1`, [jeepney]);
    expect(stored.rows[0]?.exact).toBe(true);
    const provenance=await client.query('SELECT route_id,route_direction_id FROM vehicle_tracking_history_samples WHERE jeepney_id=$1 ORDER BY fix_time',[jeepney]);
    expect(provenance.rows).toEqual([{route_id:route,route_direction_id:direction},{route_id:route,route_direction_id:null}]);
    const points = await service.history(admin, jeepney, range);
    expect(points).toEqual([
      { jeepneyId: jeepney, latitude: 10.3, longitude: 123.02, fixTime: stamp(5).toISOString(),
        deviceTime: stamp(5).toISOString(), serverTime: stamp(5).toISOString(), speedKph: 20, heading: 90 },
      { jeepneyId: jeepney, latitude: 10.3, longitude: 123.04, fixTime: stamp(65).toISOString(),
        deviceTime: stamp(65).toISOString(), serverTime: stamp(65).toISOString(), speedKph: 20, heading: 90 },
    ]);
    await expect(service.history(admin, jeepney, { from: stamp(45).toISOString(), to: stamp(300).toISOString() }))
      .resolves.toEqual([points[1]]);
    await expect(service.history(admin, randomUUID(), range)).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.history({ ...admin, roles: ['COMMUTER'] }, jeepney, range)).rejects.toMatchObject({ statusCode: 403 });
    await client.query("UPDATE gps_devices SET status = 'INACTIVE' WHERE id = $1", [gps]);
    await expect(service.history(admin, jeepney, range)).resolves.toEqual([]);
  } finally {
    try {
      await client.query('ROLLBACK');
      await client.query('SELECT pg_advisory_unlock(8642100013)');
    } finally { client.release(); await pool.end(); }
  }
});
