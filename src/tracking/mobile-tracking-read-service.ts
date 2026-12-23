import type pg from 'pg';

import { publicVehicleMetadata, projectAdaptiveMobile, type ReadPrivateLive } from './adaptive-mobile-projection.js';
import { ApiError } from '../lib/api-error.js';

const maximumVehicles = 1_000;

interface SnapshotRow {
  snapshot_at: Date;
  authorized: boolean;
  available: boolean;
  jeepney_id: string | null;
  direction_id: string | null;
  latitude: number | null;
  longitude: number | null;
  heading: number | null;
  fix_time: Date | null;
  available_until: Date | null;
  compliance: 'ON_ROUTE' | 'OFF_ROUTE' | 'UNKNOWN' | null;
  writer_fence: string | null;
  context_version: string | null;
  lease_expires_at: Date | null;
  corridor_m: number | null;
  plate_no: string | null;
  color_hex: string | null;
}

// Scope authorization, eligibility and snapshot clock share one database view.
const directionScope = `
  SELECT d.id, d.corridor_m FROM route_directions d
  JOIN transit_routes r ON r.id = d.route_id AND r.status = 'ACTIVE'
  WHERE d.id = $1::uuid AND d.status = 'ACTIVE'`;
const groupScope = `
  SELECT g.id, g.operator_id FROM fleet_groups g
  JOIN operators o ON o.id = g.operator_id AND o.status = 'ACTIVE'
  WHERE g.id = $1::uuid AND g.status = 'ACTIVE'
    AND (($3::boolean AND o.owner_user_id = $2::uuid)
      OR ($4::boolean AND EXISTS (
        SELECT 1 FROM fleet_group_drivers member
        JOIN drivers d ON d.id = member.driver_id
        WHERE member.group_id = g.id AND d.user_id = $2::uuid
          AND d.operator_id = g.operator_id AND d.status = 'ACTIVE'
      )))`;

function snapshotSql(direction: boolean, entitlement = false) {
  return `
WITH clock AS (SELECT statement_timestamp() AS now),
scope AS (${direction ? directionScope : groupScope}),
lease AS (
  SELECT fence, expires_at FROM tracking_bridge_leases CROSS JOIN clock
  WHERE deployment_key = 'primary' AND phase = 'RUNNING' AND owner_id IS NOT NULL
    AND expires_at > clock.now
),
candidates AS (
  SELECT j.id AS jeepney_id, s.route_direction_id AS direction_id, s.latitude, s.longitude,
    s.heading, s.fix_time, LEAST(s.fresh_until, lease.expires_at) AS available_until,
    s.route_compliance AS compliance, s.writer_fence::text AS writer_fence,
    s.context_version::text AS context_version, lease.expires_at AS lease_expires_at,
    ${direction ? 'scope.corridor_m' : 'NULL::integer'} AS corridor_m,
    ${direction ? 'j.plate_no::text' : 'NULL::text'} AS plate_no,
    ${direction ? 'j.color_hex' : 'NULL::text'} AS color_hex
  FROM scope
  ${direction ? `
  JOIN vehicle_latest_states s ON s.route_direction_id = scope.id
    AND s.route_resolution = 'RESOLVED' ${entitlement ? '' : "AND s.route_compliance = 'ON_ROUTE' AND s.distance_m <= scope.corridor_m"}
  JOIN jeepneys j ON j.id = s.jeepney_id` : `
  JOIN fleet_group_jeepneys member ON member.group_id = scope.id
  JOIN jeepneys j ON j.id = member.jeepney_id AND j.operator_id = scope.operator_id
  JOIN vehicle_latest_states s ON s.jeepney_id = j.id`}
  JOIN lease ON lease.fence = s.writer_fence
  JOIN traccar_device_mappings m ON m.id = s.mapping_id AND m.jeepney_id = j.id
    AND m.gps_device_id = s.gps_device_id
    AND date_trunc('milliseconds', m.mapped_at) = date_trunc('milliseconds', s.mapping_mapped_at)
  JOIN gps_devices device ON device.id = m.gps_device_id AND device.status = 'ACTIVE'
  JOIN gps_setup_requests request ON request.id = m.gps_setup_request_id AND request.jeepney_id = j.id
    AND request.status = 'INSTALLED' AND request.verification_status = 'VERIFIED'
  JOIN vehicle_applications application ON application.id = request.vehicle_application_id
    AND application.jeepney_id = j.id AND application.status = 'APPROVED'
  CROSS JOIN clock
  WHERE j.status = 'ACTIVE' AND j.tracking_context_version = s.context_version
    ${entitlement ? '' : "AND s.tracker_status = 'ONLINE' AND s.location_status = 'FRESH' AND s.fix_time <= clock.now AND s.fresh_until > clock.now"}
  ORDER BY j.id LIMIT ${direction ? '$2' : '$5'}
)
SELECT clock.now AS snapshot_at, EXISTS(SELECT 1 FROM scope) AS authorized,
  EXISTS(SELECT 1 FROM lease) AS available, candidates.*
FROM clock LEFT JOIN candidates ON true ORDER BY candidates.jeepney_id`;
}

export class MobileTrackingReadService {
  constructor(private readonly pool: Pick<pg.Pool, 'query'>, private readonly readLive?: ReadPrivateLive) {}

  async direction(directionId: string) {
    if (this.readLive !== undefined) return projectAdaptiveMobile(await this.directionEntitlements(directionId), this.readLive);
    return this.read('route-direction', directionId, snapshotSql(true), [directionId, maximumVehicles + 1]);
  }

  async group(groupId: string, actor: { id: string; roles: readonly string[] }) {
    if (this.readLive !== undefined) return projectAdaptiveMobile(await this.groupEntitlements(groupId, actor), this.readLive);
    // Keep the same OPERATOR-first path as the existing fleet-group membership API.
    const operator = actor.roles.includes('OPERATOR');
    return this.read('fleet-group', groupId, snapshotSql(false), [groupId, actor.id,
      operator, !operator && actor.roles.includes('DRIVER'), maximumVehicles + 1]);
  }

  /** Private business entitlement lookup, independent of durable fix freshness.
   * Never expose this result directly to a public mobile client. */
  directionEntitlements(directionId: string) {
    return this.readEntitlements('route-direction', directionId, snapshotSql(true, true),
      [directionId, maximumVehicles + 1]);
  }

  groupEntitlements(groupId: string, actor: { id: string; roles: readonly string[] }) {
    const operator = actor.roles.includes('OPERATOR');
    return this.readEntitlements('fleet-group', groupId, snapshotSql(false, true), [
      groupId, actor.id, operator, !operator && actor.roles.includes('DRIVER'), maximumVehicles + 1,
    ]);
  }

  private async readEntitlements(kind: 'route-direction' | 'fleet-group', id: string, sql: string, values: unknown[]) {
    const { rows } = await this.pool.query<SnapshotRow>(sql, values);
    const first = rows[0];
    if (first === undefined) throw new Error('Missing scoped tracking entitlement metadata');
    if (!first.authorized) throw new ApiError(404, 'NOT_FOUND', 'Tracking scope not found');
    if (rows.length > maximumVehicles) throw new ApiError(422, 'VALIDATION_ERROR', 'Tracking scope is too large');
    const vehicles = rows.flatMap(row => row.jeepney_id === null || row.writer_fence === null ||
      row.context_version === null || row.lease_expires_at === null ? [] : [{
        jeepneyId: row.jeepney_id, directionId: row.direction_id, writerFence: row.writer_fence,
        contextVersion: row.context_version, leaseExpiresAt: row.lease_expires_at.toISOString(),
        corridorM: row.corridor_m,
        ...(kind === 'route-direction' ? publicVehicleMetadata(row.plate_no, row.color_hex) : {}),
      }]);
    return { scope: { kind, id }, snapshotAt: first.snapshot_at.toISOString(),
      availability: first.available ? 'AVAILABLE' as const : 'UNAVAILABLE' as const, vehicles };
  }

  private async read(kind: 'route-direction' | 'fleet-group', id: string, sql: string, values: unknown[]) {
    const { rows } = await this.pool.query<SnapshotRow>(sql, values);
    const first = rows[0];
    if (first === undefined) throw new Error('Missing scoped tracking snapshot metadata');
    if (!first.authorized) throw new ApiError(404, 'NOT_FOUND', 'Tracking scope not found');
    if (rows.length > maximumVehicles) throw new ApiError(422, 'VALIDATION_ERROR', 'Tracking scope is too large');
    const vehicles = rows.flatMap((row) =>
      row.jeepney_id === null || row.latitude === null || row.longitude === null || row.heading === null ||
        row.fix_time === null || row.available_until === null || row.compliance === null ? [] : [{
          jeepneyId: row.jeepney_id,
          directionId: row.direction_id,
          ...(kind === 'route-direction' ? publicVehicleMetadata(row.plate_no, row.color_hex) : {}),
          routeCompliance: row.compliance,
          availableUntil: row.available_until.toISOString(),
          position: { latitude: row.latitude, longitude: row.longitude,
            heading: row.heading, fixTime: row.fix_time.toISOString() },
        }]);
    return { schemaVersion: 1 as const, scope: { kind, id }, snapshotAt: first.snapshot_at.toISOString(),
      availability: first.available ? 'AVAILABLE' as const : 'UNAVAILABLE' as const, vehicles };
  }
}
