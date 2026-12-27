import type { PrivateLiveRecord, ReadPrivateLive } from './adaptive-mobile-projection.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const decimal = /^[1-9][0-9]{0,18}$/;
const maxResponseBytes = 1_048_576;
export interface TrackingGatewayReadConfig { url: string; secret: string }

export function trackingGatewayReadConfig(source: NodeJS.ProcessEnv, environment: string): TrackingGatewayReadConfig | undefined {
  const raw = source.TRACKING_GATEWAY_READ_URL ?? '';
  const secret = source.TRACKING_GATEWAY_READ_SECRET ?? '';
  if (!raw && !secret) return undefined;
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(secret)) throw new Error('Invalid TRACKING_GATEWAY_READ_SECRET');
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('Invalid TRACKING_GATEWAY_READ_URL'); }
  const canonical = url.href === 'https://valryde-services-valryde-websocket.vercel.app/api/ws';
  const local = environment !== 'production' && url.protocol === 'http:' &&
    url.hostname === '127.0.0.1' && Number(url.port) >= 1024 && Number(url.port) <= 65535;
  if ((!canonical && !local) || url.username || url.password || url.search || url.hash ||
    url.pathname !== '/api/ws' || raw !== url.href) throw new Error('Invalid TRACKING_GATEWAY_READ_URL');
  return { url: url.href, secret };
}
function recordOf(value: unknown): PrivateLiveRecord {
  if (typeof value !== 'object' || value === null) throw new Error('Invalid live record');
  const row = value as Partial<PrivateLiveRecord>;
  const p = row.position;
  if (row.schemaVersion !== 1 || typeof row.jeepneyId !== 'string' || !uuid.test(row.jeepneyId) ||
    typeof row.writerFence !== 'string' || !decimal.test(row.writerFence) ||
    typeof row.contextVersion !== 'string' || !decimal.test(row.contextVersion) ||
    typeof row.revision !== 'string' || !decimal.test(row.revision) ||
    (row.routeId !== undefined && row.routeId !== null && (typeof row.routeId !== 'string' || !uuid.test(row.routeId))) ||
    (row.directionId !== null && (typeof row.directionId !== 'string' || !uuid.test(row.directionId))) ||
    !['ON_ROUTE', 'OFF_ROUTE', 'UNKNOWN'].includes(row.routeCompliance ?? '') ||
    row.trackerStatus !== 'ONLINE' || typeof row.commuterEligible !== 'boolean' ||
    (row.routeCorridorEligible !== undefined && typeof row.routeCorridorEligible !== 'boolean') ||
    (row.distanceM !== null && (typeof row.distanceM !== 'number' || !Number.isFinite(row.distanceM))) ||
    typeof row.availableUntil !== 'string' || !Number.isFinite(Date.parse(row.availableUntil)) ||
    p == null || typeof p !== 'object' || !Number.isFinite(p.latitude) || !Number.isFinite(p.longitude) ||
    !Number.isFinite(p.heading) || typeof p.fixTime !== 'string' || !Number.isFinite(Date.parse(p.fixTime))) {
    throw new Error('Invalid live record');
  }
  return { ...row, routeId: row.routeId ?? null } as PrivateLiveRecord;
}
/** Only call after business SQL determines entitled IDs. No Redis credentials are used here. */
export function createGatewayLiveReader(config: TrackingGatewayReadConfig, request = fetch): ReadPrivateLive {
  return async ids => {
    if (ids.length > 1000 || ids.some(id => !uuid.test(id))) throw new Error('Invalid private live scope');
    if (!ids.length) return new Map();
    const unique = [...new Set(ids)];
    const response = await request(config.url, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.secret },
      body: JSON.stringify({ jeepneyIds: unique }), redirect: 'error',
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok || response.redirected || !response.body ||
      Number(response.headers.get('content-length') ?? 0) > maxResponseBytes) {
      await response.body?.cancel();
      throw new Error('Private live gateway unavailable');
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const result: unknown = await reader.read();
        if (typeof result !== 'object' || result === null || !('done' in result)) throw new Error('Invalid live response stream');
        if (result.done === true) break;
        if (!('value' in result) || !(result.value instanceof Uint8Array)) throw new Error('Invalid live response chunk');
        const value = result.value;
        size += value.byteLength;
        if (size > maxResponseBytes) { await reader.cancel(); throw new Error('Private live response too large'); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || !('records' in parsed) ||
      !Array.isArray(parsed.records) || parsed.records.length > unique.length) throw new Error('Invalid private live snapshot');
    const requested = new Set(unique);
    const result = new Map<string, PrivateLiveRecord>();
    for (const value of parsed.records) {
      const row = recordOf(value);
      if (!requested.has(row.jeepneyId) || result.has(row.jeepneyId)) throw new Error('Invalid private live scope');
      result.set(row.jeepneyId, row);
    }
    return result;
  };
}
