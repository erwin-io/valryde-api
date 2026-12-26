import type pg from 'pg';

import type { PrivateLiveRecord, ReadPrivateLive } from './adaptive-mobile-projection.js';
import { ApiError } from '../lib/api-error.js';
import { effectiveRouteDecisions } from '../services/transit-service.js';

const maxVehicles = 1_000;
const maxEventRangeMs = 30 * 24 * 60 * 60 * 1_000;
const unknown = 'UNKNOWN' as const;

export interface VehicleFilters {
  jeepneyId?: string;
  operatorId?: string;
  directionId?: string;
  routeId?: string;
}

export interface EventFilters extends VehicleFilters {
  from: string;
  to: string;
  limit?: number;
  offset?: number;
}

interface SnapshotRow {
  jeepney_id: string;
  plate_no: string;
  color_hex: string;
  operator_id: string | null;
  route_direction_id: string | null;
  route_id: string | null;
  active_direction_ids: string[];
  group_ids: string[];
  revision: string | null;
  context_current: boolean;
  lease_current: boolean;
  writer_fence: string | null;
  context_version: string | null;
  lease_expires_at: Date | null;
  fresh: boolean;
  fix_not_future: boolean;
  db_now: Date;
  fix_time: Date | null;
  available_until: Date | null;
  latitude: number | null;
  longitude: number | null;
  speed_kph: number | null;
  heading: number | null;
  tracker_status: 'ONLINE' | 'OFFLINE' | 'UNKNOWN' | null;
  motion_status: 'MOVING' | 'STOPPED' | 'UNKNOWN' | null;
  route_compliance: 'ON_ROUTE' | 'OFF_ROUTE' | 'UNKNOWN' | null;
  distance_m: number | null;
}

interface ComplianceEventRow {
  id: string;
  jeepney_id: string;
  route_direction_id: string | null;
  route_id: string;
  event_type: 'ROUTE_DEVIATION' | 'ROUTE_REENTRY';
  state_revision: string;
  fix_time: Date;
  distance_m: number;
  corridor_m: number;
}

const snapshotSql = `
WITH clock AS (SELECT statement_timestamp() AS now),
${effectiveRouteDecisions('($1::uuid IS NULL OR jeepney.id=$1) AND ($2::uuid IS NULL OR jeepney.operator_id=$2) AND ($6::uuid IS NULL OR EXISTS(SELECT 1 FROM operators o WHERE o.id=jeepney.operator_id AND o.owner_user_id=$6 AND o.status=\'ACTIVE\'))')},
lease AS (
  SELECT fence, expires_at FROM tracking_bridge_leases
  WHERE deployment_key = 'primary' AND phase = 'RUNNING' AND owner_id IS NOT NULL
),
candidate AS (
  SELECT j.id AS jeepney_id, j.plate_no, j.color_hex, j.operator_id, j.status, decision.route_id,
    ARRAY(SELECT fg.id FROM fleet_group_jeepneys member JOIN fleet_groups fg ON fg.id=member.group_id
      AND fg.operator_id=j.operator_id AND fg.status='ACTIVE' WHERE member.jeepney_id=j.id ORDER BY fg.id) AS group_ids,
    ARRAY(SELECT d.id FROM route_directions d JOIN transit_routes tr ON tr.id=d.route_id AND tr.status='ACTIVE'
      WHERE d.route_id=decision.route_id AND d.status='ACTIVE') AS active_direction_ids,
    CASE WHEN s.route_id=decision.route_id AND s.route_resolution='RESOLVED' AND EXISTS (
      SELECT 1 FROM route_directions d JOIN transit_routes tr ON tr.id=d.route_id AND tr.status='ACTIVE'
      WHERE d.id=s.route_direction_id AND d.route_id=decision.route_id AND d.status='ACTIVE') THEN s.route_direction_id END AS route_direction_id,
    s.revision::text AS revision, s.location_status, s.fix_time, s.fresh_until, s.latitude,
    s.longitude, s.speed_kph, s.heading, s.tracker_status, s.motion_status, CASE WHEN s.route_id=decision.route_id AND (s.route_resolution='AMBIGUOUS' AND s.route_compliance='OFF_ROUTE' OR s.route_resolution='RESOLVED' AND EXISTS(SELECT 1 FROM route_directions d JOIN transit_routes tr ON tr.id=d.route_id AND tr.status='ACTIVE' WHERE d.id=s.route_direction_id AND d.route_id=decision.route_id AND d.status='ACTIVE')) THEN s.route_compliance ELSE 'UNKNOWN' END AS route_compliance,
    s.distance_m, s.writer_fence::text AS writer_fence, s.context_version::text AS context_version,
    COALESCE(j.status = 'ACTIVE' AND j.tracking_context_version = s.context_version
      AND m.id IS NOT NULL AND device.status = 'ACTIVE' AND request.status = 'INSTALLED'
      AND request.verification_status = 'VERIFIED' AND application.status = 'APPROVED', false) AS context_current
  FROM jeepneys j
  JOIN effective_route_decisions decision ON decision.jeepney_id=j.id
  LEFT JOIN vehicle_latest_states s ON s.jeepney_id = j.id
  LEFT JOIN traccar_device_mappings m ON m.id = s.mapping_id AND m.jeepney_id = j.id
    AND m.gps_device_id = s.gps_device_id
    AND date_trunc('milliseconds', m.mapped_at) = date_trunc('milliseconds', s.mapping_mapped_at)
  LEFT JOIN gps_devices device ON device.id = m.gps_device_id
  LEFT JOIN gps_setup_requests request ON request.id = m.gps_setup_request_id AND request.jeepney_id = j.id
  LEFT JOIN vehicle_applications application ON application.id = request.vehicle_application_id AND application.jeepney_id = j.id
  WHERE ($1::uuid IS NULL OR j.id = $1) AND ($2::uuid IS NULL OR j.operator_id = $2)
  ORDER BY j.id
)
SELECT c.*, clock.now AS db_now,
  lease.expires_at AS lease_expires_at,
  COALESCE(c.writer_fence = lease.fence::text AND lease.expires_at > clock.now, false) AS lease_current,
  COALESCE(c.location_status = 'FRESH' AND c.fix_time <= clock.now AND c.fresh_until >= clock.now, false) AS fresh,
  COALESCE(c.fix_time <= clock.now, false) AS fix_not_future,
  CASE WHEN lease.expires_at IS NOT NULL THEN LEAST(lease.expires_at, c.fresh_until) END AS available_until
FROM candidate c CROSS JOIN clock LEFT JOIN lease ON true
WHERE ($3::uuid IS NULL OR ($7::boolean AND c.route_id=(SELECT route_id FROM route_directions WHERE id=$3)) OR (NOT $7::boolean AND c.context_current AND c.route_direction_id = $3
  AND c.location_status='FRESH' AND c.fix_time<=clock.now AND c.fresh_until>clock.now AND c.writer_fence=lease.fence::text AND lease.expires_at>clock.now))
  AND ($4::uuid IS NULL OR c.route_id=$4)
ORDER BY c.jeepney_id LIMIT $5`;

export class AdminTrackingReadService {
  constructor(private readonly pool: Pick<pg.Pool, 'query'>,
    private readonly readLive?: ReadPrivateLive) {}

  async vehicles(filters: VehicleFilters) {
    const result = await this.pool.query<SnapshotRow>(snapshotSql, [
      filters.jeepneyId ?? null, filters.operatorId ?? null, filters.directionId ?? null, filters.routeId ?? null, maxVehicles + 1, null, this.readLive !== undefined,
    ]);
    if (result.rows.length > maxVehicles) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'Tracking scope is too large; filter by operator or direction');
    }
    const vehicles = (await this.projectRows(result.rows)).filter(v => filters.directionId === undefined || v.directionId === filters.directionId);
    const snapshotAt = result.rows[0]?.db_now ?? (await this.pool.query<{ now: Date }>(
      'SELECT statement_timestamp() AS now',
    )).rows[0]?.now;
    if (snapshotAt === undefined) throw new Error('Missing tracking snapshot database timestamp');
    return { schemaVersion: 1 as const, snapshotAt: snapshotAt.toISOString(), complete: true as const,
      summary: {
        total: vehicles.length,
        online: vehicles.filter((v) => v.trackerStatus === 'ONLINE').length,
        offline: vehicles.filter((v) => v.trackerStatus === 'OFFLINE').length,
        unknown: vehicles.filter((v) => v.trackerStatus === 'UNKNOWN').length,
        current: vehicles.filter((v) => v.locationStatus === 'CURRENT').length,
        offRoute: vehicles.filter((v) => v.routeCompliance === 'OFF_ROUTE').length,
      },
      vehicles,
    };
  }

  async operatorVehicles(ownerUserId:string) {
    const {rows}=await this.pool.query<SnapshotRow>(snapshotSql,[null,null,null,null,maxVehicles+1,ownerUserId,this.readLive!==undefined]);
    if(rows.length>maxVehicles) throw new ApiError(422,'VALIDATION_ERROR','Operator tracking scope is too large');
    const now=rows[0]?.db_now ?? (await this.pool.query<{now:Date}>("SELECT statement_timestamp() AS now FROM operators WHERE owner_user_id=$1 AND status='ACTIVE'",[ownerUserId])).rows[0]?.now;
    if(!now) throw new ApiError(403,'FORBIDDEN','Active operator profile required');
    const values=await this.projectRows(rows);
    return {schemaVersion:1 as const,complete:true as const,snapshotAt:now.toISOString(),vehicles:values.map(({jeepneyId,routeId,directionId,plateNo,physicalColorHex,trackerStatus,motionStatus,locationStatus,routeCompliance,availableUntil,position},index)=>({
      jeepneyId,routeId,directionId,plateNo,colorHex:physicalColorHex,assignedRouteId:routeId,groupIds:rows[index]?.group_ids??[],trackerStatus,motionStatus,locationStatus,routeCompliance,availableUntil,position,
    }))};
  }

  private async projectRows(rows:SnapshotRow[]) {
    let live:ReadonlyMap<string,PrivateLiveRecord>|undefined;
    if(this.readLive!==undefined){
      try{live=await this.readLive(rows.filter(r=>r.context_current&&r.lease_current).map(r=>r.jeepney_id));}
      catch{live=new Map();}
    }
    return rows.map(row=>this.readLive===undefined?projectVehicle(row):projectAdaptiveAdmin(row,live?.get(row.jeepney_id)));
  }

  async vehicle(jeepneyId: string) {
    const { snapshotAt, vehicles } = await this.vehicles({ jeepneyId });
    const vehicle = vehicles[0];
    if (vehicle === undefined) throw new ApiError(404, 'NOT_FOUND', 'Jeepney not found');
    return { snapshotAt, vehicle };
  }

  async events(filters: EventFilters) {
    const from = Date.parse(filters.from);
    const to = Date.parse(filters.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > maxEventRangeMs) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'An ordered date range of at most 30 days is required');
    }
    const limit = filters.limit ?? 50;
    const offset = filters.offset ?? 0;
    const result = await this.pool.query<ComplianceEventRow>(`
      SELECT e.id, e.jeepney_id, e.route_id, e.route_direction_id, e.event_type,
        e.state_revision::text AS state_revision, e.fix_time, e.distance_m, e.corridor_m
      FROM route_compliance_events e JOIN jeepneys j ON j.id = e.jeepney_id
      WHERE e.fix_time >= $1::timestamptz AND e.fix_time < $2::timestamptz
        AND ($3::uuid IS NULL OR e.jeepney_id = $3)
        AND ($4::uuid IS NULL OR j.operator_id = $4)
        AND ($5::uuid IS NULL OR e.route_direction_id = $5)
      AND ($6::uuid IS NULL OR e.route_id=$6)
      ORDER BY e.fix_time DESC, e.id DESC LIMIT $7 OFFSET $8`, [
      filters.from, filters.to, filters.jeepneyId ?? null, filters.operatorId ?? null,
      filters.directionId ?? null, filters.routeId ?? null, limit + 1, offset,
    ]);
    return {
      events: result.rows.slice(0, limit).map((e) => ({
        id: e.id, jeepneyId: e.jeepney_id, routeId: e.route_id, directionId: e.route_direction_id,
        type: e.event_type, stateRevision: e.state_revision, fixTime: e.fix_time.toISOString(),
        distanceM: e.distance_m, corridorM: e.corridor_m,
      })),
      nextOffset: result.rows.length > limit && offset + limit <= 10_000 ? offset + limit : null,
    };
  }
}

function projectVehicle(row: SnapshotRow) {
  const position = row.context_current && row.fix_time !== null && row.fix_not_future &&
    row.latitude !== null && row.longitude !== null && row.speed_kph !== null && row.heading !== null
    ? { latitude: row.latitude, longitude: row.longitude, fixTime: row.fix_time.toISOString(),
      speedKph: row.speed_kph, heading: row.heading }
    : null;
  const current = position !== null && row.lease_current && row.fresh;
  return {
    jeepneyId: row.jeepney_id,
    plateNo: row.plate_no,
    physicalColorHex: row.color_hex,
    operatorId: row.operator_id,
    routeId: row.route_id,
    directionId: current ? row.route_direction_id : null,
    stateRevision: row.revision,
    trackerStatus: row.context_current && row.lease_current ? row.tracker_status ?? unknown : unknown,
    motionStatus: current ? row.motion_status ?? unknown : unknown,
    locationStatus: current ? 'CURRENT' as const : position !== null ? 'LAST_KNOWN' as const : 'NONE' as const,
    routeCompliance: current && row.route_id !== null && row.active_direction_ids.length>0 ? row.route_compliance ?? unknown : unknown,
    deviationDistanceM: current && row.route_id !== null && row.active_direction_ids.length>0 && row.route_compliance === 'OFF_ROUTE' ? row.distance_m : null,
    availableUntil: current ? row.available_until?.toISOString() ?? null : null,
    position,
  };
}

/** Candidate Admin hot overlay. On live-store outage or generation mismatch,
 * retain a checkpoint only as explicitly last-known, never current. */
function projectAdaptiveAdmin(row: SnapshotRow, live: PrivateLiveRecord | undefined) {
  const fallback = projectVehicle({ ...row, fresh: false, tracker_status: 'UNKNOWN' });
  if (!row.context_current || !row.lease_current || live === undefined || live.schemaVersion !== 1 ||
    live.jeepneyId !== row.jeepney_id || live.writerFence !== row.writer_fence ||
    live.contextVersion !== row.context_version || live.routeId !== row.route_id ||
    (live.directionId !== null && !row.active_direction_ids.includes(live.directionId))) return fallback;
  if (!['ONLINE', 'OFFLINE', 'UNKNOWN'].includes(live.trackerStatus)) return fallback;
  const position = live.position;
  if (position === null || live.availableUntil === null || row.lease_expires_at === null) {
    return { ...fallback, trackerStatus: live.trackerStatus };
  }
  const now = row.db_now.getTime(), fix = Date.parse(position.fixTime);
  const expiry = Math.min(Date.parse(live.availableUntil), row.lease_expires_at.getTime(), fix + 30_000);
  const speed = position.speedKph;
  if (!Number.isFinite(fix) || !Number.isFinite(expiry) || fix > now || expiry <= now ||
    !Number.isFinite(position.latitude) || Math.abs(position.latitude) > 90 ||
    !Number.isFinite(position.longitude) || Math.abs(position.longitude) > 180 ||
    !Number.isFinite(position.heading) || position.heading < 0 || position.heading >= 360 ||
    speed === undefined || !Number.isFinite(speed) || speed < 0 || speed > 300 ||
    !['ON_ROUTE', 'OFF_ROUTE', 'UNKNOWN'].includes(live.routeCompliance) ||
    live.revision === undefined || !/^[1-9][0-9]*$/.test(live.revision)) return fallback;
  return { ...fallback, directionId: live.directionId, stateRevision: live.revision, trackerStatus: live.trackerStatus,
    motionStatus: live.motionStatus && ['MOVING', 'STOPPED', 'UNKNOWN'].includes(live.motionStatus) ? live.motionStatus : unknown, locationStatus: 'CURRENT' as const,
    routeCompliance: live.routeId!==null && row.active_direction_ids.length>0 && (live.directionId!==null || live.routeCompliance==='OFF_ROUTE') ? live.routeCompliance : unknown,
    deviationDistanceM: live.routeId !== null && row.active_direction_ids.length>0 && live.routeCompliance === 'OFF_ROUTE' && live.distanceM !== null &&
      Number.isFinite(live.distanceM) && live.distanceM >= 0 ? live.distanceM : null,
    availableUntil: new Date(expiry).toISOString(),
    position: { latitude: position.latitude, longitude: position.longitude,
      fixTime: new Date(fix).toISOString(), speedKph: speed, heading: position.heading },
  };
}
