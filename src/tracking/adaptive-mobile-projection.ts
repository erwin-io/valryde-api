import type { MobileTrackingReadService } from './mobile-tracking-read-service.js';

type ScopeKind = 'route-direction' | 'route' | 'fleet-group' | 'driver-self';
type Entitlements<K extends ScopeKind> = Omit<Awaited<ReturnType<MobileTrackingReadService['directionEntitlements']>>, 'scope'> & { scope: { kind: K; id: string } };
type Compliance = 'ON_ROUTE' | 'OFF_ROUTE' | 'UNKNOWN';
export interface PrivateLiveRecord {
  schemaVersion: 1;
  jeepneyId: string;
  writerFence: string;
  contextVersion: string;
  routeId: string | null;
  directionId: string | null;
  routeCompliance: Compliance;
  trackerStatus: 'ONLINE' | 'OFFLINE' | 'UNKNOWN';
  revision?: string;
  motionStatus?: 'MOVING' | 'STOPPED' | 'UNKNOWN';
  commuterEligible: boolean;
  routeCorridorEligible?: boolean;
  distanceM: number | null;
  availableUntil: string | null;
  position: { latitude: number; longitude: number; heading: number; fixTime: string; speedKph?: number } | null;
}
export type ReadPrivateLive = (jeepneyIds: readonly string[]) => Promise<ReadonlyMap<string, PrivateLiveRecord>>;

export interface PublicVehicleMetadata { plateNo?: string; colorHex?: string }

/** Registered public display metadata only, never inferred from live records. */
export function publicVehicleMetadata(plate: unknown, color: unknown): PublicVehicleMetadata {
  return {
    ...(typeof plate === 'string' && plate.trim().length > 0 && plate.length <= 32 ? { plateNo: plate.trim() } : {}),
    ...(typeof color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(color) ? { colorHex: color.toUpperCase() } : {}),
  };
}

/** Optional measured speed only; never infer speed from coordinate differences. */
export function measuredSpeed(speed: unknown): { speedKph?: number } {
  return typeof speed === 'number' && Number.isFinite(speed) && speed >= 0 && speed <= 300
    ? { speedKph: speed } : {};
}

/** Candidate mobile projection for a future checkpoint cutover. The
 * entitlement query remains authoritative for business visibility. No route,
 * mapping or lease authority is inferred from Redis alone. */
export async function projectAdaptiveMobile<K extends ScopeKind>(entitlements: Entitlements<K>, readLive: ReadPrivateLive) {
  const base = { schemaVersion: 1 as const, scope: entitlements.scope, snapshotAt: entitlements.snapshotAt };
  const unavailable = { ...base, availability: 'UNAVAILABLE' as const, vehicles: [] };
  if (entitlements.availability === 'UNAVAILABLE') return unavailable;
  let records: ReadonlyMap<string, PrivateLiveRecord>;
  try { records = await readLive(entitlements.vehicles.map(v => v.jeepneyId)); }
  catch { return unavailable; }
  const now = Date.parse(entitlements.snapshotAt);
  const vehicles = entitlements.vehicles.flatMap(authority => {
    const record = records.get(authority.jeepneyId);
    const p = record?.position;
    if (!record || record.schemaVersion !== 1 || record.jeepneyId !== authority.jeepneyId ||
      record.routeId !== authority.routeId ||
      (entitlements.scope.kind === 'route-direction' && record.directionId !== authority.directionId) ||
      (record.directionId !== null && !authority.activeDirectionIds.includes(record.directionId)) || record.writerFence !== authority.writerFence ||
      record.contextVersion !== authority.contextVersion || record.trackerStatus !== 'ONLINE' ||
      !['ON_ROUTE', 'OFF_ROUTE', 'UNKNOWN'].includes(record.routeCompliance) ||
      p == null || record.availableUntil === null ||
      !Number.isFinite(p.latitude) || Math.abs(p.latitude) > 90 ||
      !Number.isFinite(p.longitude) || Math.abs(p.longitude) > 180 ||
      !Number.isFinite(p.heading) || p.heading < 0 || p.heading >= 360) return [];
    const fix = Date.parse(p.fixTime);
    const expiry = Math.min(Date.parse(record.availableUntil), Date.parse(authority.leaseExpiresAt), fix + 30_000);
    if (!Number.isFinite(now) || !Number.isFinite(fix) || !Number.isFinite(expiry) || fix > now || expiry <= now) return [];
    if (entitlements.scope.kind === 'route-direction' &&
      (record.routeCompliance !== 'ON_ROUTE' || !record.commuterEligible ||
        authority.corridorM === null || record.distanceM === null ||
        !Number.isFinite(record.distanceM) || record.distanceM > authority.corridorM || record.distanceM < 0)) return [];
    if (entitlements.scope.kind === 'route' &&
      !(record.directionId !== null && record.routeCompliance === 'ON_ROUTE' && record.commuterEligible ||
        record.directionId === null && record.routeCompliance === 'UNKNOWN' && record.routeCorridorEligible === true &&
        authority.corridorM !== null && record.distanceM !== null && Number.isFinite(record.distanceM) &&
        record.distanceM >= 0 && record.distanceM <= authority.corridorM)) return [];
    return [{
      jeepneyId: authority.jeepneyId, routeId: authority.routeId, directionId: record.directionId,
      routeCompliance: record.routeId !== null && authority.activeDirectionIds.length>0 && (record.directionId!==null || record.routeCompliance==='OFF_ROUTE') ? record.routeCompliance : 'UNKNOWN' as const,
      ...((entitlements.scope.kind === 'route-direction' || entitlements.scope.kind === 'route') ? publicVehicleMetadata(authority.plateNo, authority.colorHex) : {}),
      availableUntil: new Date(expiry).toISOString(),
      position: { latitude: p.latitude, longitude: p.longitude, heading: p.heading, fixTime: new Date(fix).toISOString(),
        ...(entitlements.scope.kind === 'route' ? measuredSpeed(p.speedKph) : {}) },
    }];
  });
  return { ...base, availability: 'AVAILABLE' as const, vehicles };
}
