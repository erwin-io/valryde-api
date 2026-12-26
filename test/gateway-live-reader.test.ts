import { createServer } from 'node:http';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createGatewayLiveReader, trackingGatewayReadConfig } from '../src/tracking/gateway-live-reader.js';
import { projectAdaptiveMobile } from '../src/tracking/adaptive-mobile-projection.js';

const secret = 'fixture_private_read_secret_123456789';
const id = 'e6000000-0000-4000-8000-000000000001';
const other = 'e6000000-0000-4000-8000-000000000002';
const direction = 'e5000000-0000-4000-8000-000000000001';
const route = 'e4000000-0000-4000-8000-000000000001';
const canonical = 'https://valryde-services-valryde-websocket.vercel.app/api/ws';
describe('private Gateway live read', () => {
  it('requires exactly the app-owned HTTPS endpoint and secret in production, permits local loopback only outside production', () => {
    expect(trackingGatewayReadConfig({}, 'production')).toBeUndefined();
    expect(trackingGatewayReadConfig({ TRACKING_GATEWAY_READ_URL: canonical, TRACKING_GATEWAY_READ_SECRET: secret }, 'production'))
      .toEqual({ url: canonical, secret });
    for (const url of ['https://untrusted.vercel.app/api/ws', canonical + '?x=1', 'http://127.0.0.1:8092/api/ws',
      'https://user:pass@valryde-services-valryde-websocket.vercel.app/api/ws']) {
      expect(() => trackingGatewayReadConfig({ TRACKING_GATEWAY_READ_URL: url, TRACKING_GATEWAY_READ_SECRET: secret }, 'production')).toThrow();
    }
    expect(() => trackingGatewayReadConfig({ TRACKING_GATEWAY_READ_URL: canonical }, 'production')).toThrow();
    expect(() => trackingGatewayReadConfig({ TRACKING_GATEWAY_READ_URL: canonical, TRACKING_GATEWAY_READ_SECRET: 'short' }, 'production')).toThrow();
    expect(trackingGatewayReadConfig({ TRACKING_GATEWAY_READ_URL: 'http://127.0.0.1:8092/api/ws', TRACKING_GATEWAY_READ_SECRET: secret }, 'development')).toBeDefined();
  });

  it('uses actual bounded HTTP, passes only entitled IDs, projects measured fixes and fails closed on outage or foreign records', async () => {
    const now = Date.now(), fix = now - 500;
    const record = { schemaVersion: 1, jeepneyId: id, routeId: route, directionId: direction, routeCompliance: 'ON_ROUTE',
      trackerStatus: 'ONLINE', motionStatus: 'MOVING', commuterEligible: true, distanceM: 0,
      writerFence: '1', contextVersion: '1', revision: '2', availableUntil: new Date(fix + 30_000).toISOString(),
      position: { latitude: 10.321, longitude: 123.901, heading: 45, speedKph: 10, fixTime: new Date(fix).toISOString() } };
    let status = 200, records = [record], requestIds: unknown, authorization: unknown;
    const server = createServer((req, res) => { void (async () => {
      authorization = req.headers.authorization;
      let body = '';
      for await (const chunk of req) body += String(chunk);
      requestIds = JSON.parse(body);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ records }));
    })(); });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Missing test listener');
    const read = createGatewayLiveReader({ url: 'http://127.0.0.1:' + address.port + '/api/ws', secret });
    const entitlements = { scope: { kind: 'route-direction' as const, id: direction },
      availability: 'AVAILABLE' as const, snapshotAt: new Date(now).toISOString(),
      vehicles: [{ jeepneyId: id, routeId: route, directionId: direction, activeDirectionIds: [direction], writerFence: '1', contextVersion: '1',
        corridorM: 100, leaseExpiresAt: new Date(now + 10000).toISOString() }] };
    try {
      const live = await projectAdaptiveMobile(entitlements, read);
      expect(requestIds).toEqual({ jeepneyIds: [id] });
      expect(authorization).toBe('Bearer ' + secret);
      expect(live.vehicles[0]?.position.latitude).toBe(record.position.latitude);
      expect(live.vehicles[0]?.availableUntil).toBe(entitlements.vehicles[0]?.leaseExpiresAt);
      records = [{ ...record, jeepneyId: other }];
      expect((await projectAdaptiveMobile(entitlements, read)).availability).toBe('UNAVAILABLE');
      records = [record]; status = 503;
      expect((await projectAdaptiveMobile(entitlements, read)).availability).toBe('UNAVAILABLE');
      await expect(read(Array<string>(1001).fill(id))).rejects.toThrow();
    } finally { await new Promise<void>(done => server.close(() => done())); }
  });
});
