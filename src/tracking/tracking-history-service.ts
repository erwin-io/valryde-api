import type pg from 'pg';

import type { User } from '../domain/identity.js';
import { ApiError } from '../lib/api-error.js';
import { TrackingVisibilityService } from '../services/tracking-visibility-service.js';
import { type HistoryRange, type TraccarClient, type TraccarDevice, TraccarError, validateHistoryRange } from './traccar-client.js';

interface CurrentMapping { id: string; uniqueId: string; mappedAt: string }

export class PgTrackingMappingRepository {
  constructor(private readonly pool: Pick<pg.Pool, 'query'>) {}

  async currentMappingForJeepney(jeepneyId: string): Promise<CurrentMapping | null> {
    const result = await this.pool.query<{ id: string; traccar_unique_id: string; mapped_at: Date }>(
      `SELECT m.id, m.traccar_unique_id,
         to_timestamp((ceil(EXTRACT(EPOCH FROM m.mapped_at) * 1000) / 1000)::double precision) AS mapped_at
       FROM traccar_device_mappings m
       JOIN gps_devices d ON d.id = m.gps_device_id AND d.status = 'ACTIVE'
       JOIN jeepneys j ON j.id = m.jeepney_id AND j.status = 'ACTIVE'
       JOIN gps_setup_requests s ON s.id = m.gps_setup_request_id
         AND s.jeepney_id = m.jeepney_id AND s.status = 'INSTALLED' AND s.verification_status = 'VERIFIED'
       JOIN vehicle_applications a ON a.id = s.vehicle_application_id AND a.jeepney_id = m.jeepney_id
         AND a.status = 'APPROVED'
       WHERE m.jeepney_id = $1`, [jeepneyId],
    );
    const row = result.rows[0];
    // Round up to the provider's millisecond precision, never back into a preceding mapping.
    return row === undefined ? null : { id: row.id, uniqueId: row.traccar_unique_id, mappedAt: row.mapped_at.toISOString() };
  }

  async uniqueIdForJeepney(jeepneyId: string): Promise<string | null> {
    return (await this.currentMappingForJeepney(jeepneyId))?.uniqueId ?? null;
  }
}

interface ReadScope { device: TraccarDevice; range: HistoryRange; mapping: CurrentMapping }

// Raw provider identifiers are confined to this integration boundary.
export class TrackingHistoryService {
  constructor(
    private readonly visibility: Pick<TrackingVisibilityService, 'assertCanReadPrivateTracking'>,
    private readonly mappings: Pick<PgTrackingMappingRepository, 'currentMappingForJeepney'>,
    private readonly traccar: Pick<TraccarClient, 'devices' | 'history' | 'events'>,
  ) {}

  async history(actor: User, jeepneyId: string, requested: HistoryRange) {
    const scope = await this.authorizedDevice(actor, jeepneyId, requested);
    if (scope === null) return [];
    const { device, range, mapping } = scope;
    const positions = await this.traccar.history(device.id, range);
    this.assertDevice(positions, device.id);
    await this.assertUnchanged(actor, jeepneyId, mapping);
    return positions
      .filter((p) => p.valid && inRange(p.fixTime, range) && Date.parse(p.serverTime) >= Date.parse(mapping.mappedAt))
      .sort((a, b) => Date.parse(a.fixTime) - Date.parse(b.fixTime) || a.id - b.id)
      .map((p) => ({
        jeepneyId,
        latitude: p.latitude, longitude: p.longitude,
        fixTime: p.fixTime, deviceTime: p.deviceTime, serverTime: p.serverTime,
        speedKph: p.speed * 1.852, heading: p.course,
      }));
  }

  async events(actor: User, jeepneyId: string, requested: HistoryRange) {
    const scope = await this.authorizedDevice(actor, jeepneyId, requested);
    if (scope === null) return [];
    const { device, range, mapping } = scope;
    const events = await this.traccar.events(device.id, range);
    this.assertDevice(events, device.id);
    await this.assertUnchanged(actor, jeepneyId, mapping);
    return events.filter((e) => inRange(e.eventTime, range)).map((e) => ({
      jeepneyId, source: 'TRACCAR' as const, type: e.type, occurredAt: e.eventTime,
    }));
  }

  private async authorizedDevice(actor: User, jeepneyId: string, range: HistoryRange): Promise<ReadScope | null> {
    if (actor.status !== 'ACTIVE') throw new ApiError(403, 'FORBIDDEN', 'This role cannot view tracking history');
    await this.visibility.assertCanReadPrivateTracking(actor, jeepneyId);
    try { validateHistoryRange(range); } catch {
      throw new ApiError(400, 'VALIDATION_ERROR', 'An ordered ISO time range of at most 30 days is required');
    }
    const mapping = await this.mappings.currentMappingForJeepney(jeepneyId);
    if (mapping === null) return null;
    const cutoff = Date.parse(mapping.mappedAt);
    if (!Number.isFinite(cutoff)) throw new TraccarError('UNAVAILABLE');
    if (Date.parse(range.to) <= cutoff) return null;
    const clipped = cutoff > Date.parse(range.from) ? { from: mapping.mappedAt, to: range.to } : range;
    const devices = await this.traccar.devices(mapping.uniqueId);
    if (devices.some((d) => d.uniqueId !== mapping.uniqueId) || devices.length !== 1) {
      // A verified database mapping but no accessible provider device is an integration failure,
      // not proof that GPS history is empty.
      throw new TraccarError('INVALID_RESPONSE');
    }
    return { device: devices[0]!, mapping, range: clipped };
  }

  private async assertUnchanged(actor: User, jeepneyId: string, before: CurrentMapping): Promise<void> {
    await this.visibility.assertCanReadPrivateTracking(actor, jeepneyId);
    const current = await this.mappings.currentMappingForJeepney(jeepneyId);
    if (current?.id !== before.id || current.uniqueId !== before.uniqueId || current.mappedAt !== before.mappedAt) {
      throw new TraccarError('UNAVAILABLE');
    }
  }

  private assertDevice(records: Array<{ deviceId: number }>, expected: number): void {
    if (records.some((row) => row.deviceId !== expected)) throw new TraccarError('INVALID_RESPONSE');
  }
}

// MVP #18/#67 uses sampled Bridge checkpoints already written to VALRYDE.
// Raw Traccar retrieval remains a separate, deferred provider integration.
export class SampledTrackingHistoryService {
  constructor(
    private readonly pool: Pick<pg.Pool, 'query'>,
    private readonly visibility: Pick<TrackingVisibilityService, 'assertCanReadPrivateTracking'>,
    private readonly mappings: Pick<PgTrackingMappingRepository, 'currentMappingForJeepney'>,
  ) {}

  async history(actor: User, jeepneyId: string, requested: HistoryRange) {
    if (actor.status !== 'ACTIVE') throw new ApiError(403, 'FORBIDDEN', 'This role cannot view tracking history');
    try { validateHistoryRange(requested); } catch {
      throw new ApiError(400, 'VALIDATION_ERROR', 'An ordered ISO time range is required');
    }
    if (Date.parse(requested.to) - Date.parse(requested.from) > 24 * 60 * 60 * 1000) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Request at most 24 hours of GPS history');
    }
    try {
      await this.visibility.assertCanReadPrivateTracking(actor, jeepneyId);
      const mapping = await this.mappings.currentMappingForJeepney(jeepneyId);
      if (mapping === null || Date.parse(requested.to) < Date.parse(mapping.mappedAt)) {
        // An empty vehicle history still requires the sampled-history schema to be deployed.
        await this.pool.query('SELECT 1 FROM vehicle_tracking_history_samples WHERE false');
        return [];
      }
      const from = Date.parse(mapping.mappedAt) > Date.parse(requested.from) ? mapping.mappedAt : requested.from;
      const result = await this.pool.query<{
        latitude: number; longitude: number; fix_time: Date; device_time: Date; server_time: Date;
        speed_kph: number; heading: number;
      }>(
        `SELECT latitude, longitude, fix_time, device_time, server_time, speed_kph, heading
         FROM vehicle_tracking_history_samples
         WHERE jeepney_id = $1 AND mapping_id = $2 AND mapping_mapped_at <= $3::timestamptz
           AND fix_time BETWEEN $4::timestamptz AND $5::timestamptz
           AND server_time >= $3::timestamptz
         ORDER BY fix_time
         LIMIT 1442`, [jeepneyId, mapping.id, mapping.mappedAt, from, requested.to],
      );
      await this.visibility.assertCanReadPrivateTracking(actor, jeepneyId);
      const current = await this.mappings.currentMappingForJeepney(jeepneyId);
      if (current?.id !== mapping.id || current.uniqueId !== mapping.uniqueId || current.mappedAt !== mapping.mappedAt) {
        throw new TraccarError('UNAVAILABLE');
      }
      // A 24h inclusive range overlaps at most 1441 UTC minute buckets.
      // Never silently truncate an anomalous result.
      if (result.rows.length > 1441) throw new TraccarError('INVALID_RESPONSE');
      return result.rows.map((row) => ({
        jeepneyId, latitude: row.latitude, longitude: row.longitude,
        fixTime: row.fix_time.toISOString(), deviceTime: row.device_time.toISOString(),
        serverTime: row.server_time.toISOString(), speedKph: row.speed_kph, heading: row.heading,
      }));
    } catch (error) {
      if (error instanceof ApiError || error instanceof TraccarError) throw error;
      throw new TraccarError('UNAVAILABLE');
    }
  }
}

export function configureAdminTrackingHistory(pool: pg.Pool): SampledTrackingHistoryService {
  return new SampledTrackingHistoryService(pool, new TrackingVisibilityService(pool), new PgTrackingMappingRepository(pool));
}

function inRange(time: string, range: HistoryRange): boolean {
  return Date.parse(time) >= Date.parse(range.from) && Date.parse(time) <= Date.parse(range.to);
}
