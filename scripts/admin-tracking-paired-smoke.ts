import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';

import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { developmentFixtureManifest as ids } from '../src/dev-fixtures/fixture-manifest.js';
import { seedDevelopmentFixtures } from '../src/services/development-fixture-service.js';

const databaseUrl = checkedDatabaseUrl();
const expectedDatabase = databaseUrl.pathname.slice(1);
const writerRole = 'valryde_smoke_writer_' + randomBytes(5).toString('hex');
let writerCreated = false;
const bridgeDirectory = process.env.VALRYDE_BRIDGE_CHECKOUT;
assert.ok(bridgeDirectory, 'Set VALRYDE_BRIDGE_CHECKOUT to the candidate Bridge checkout');
const entrypoint = resolve(bridgeDirectory, 'src/bridge.js');
const config = loadConfig({
  DATABASE_URL: databaseUrl.href, DATABASE_SCHEMA: 'dbo', DATABASE_SSL: 'false',
  NODE_ENV: 'test', JWT_SECRET: randomBytes(48).toString('base64url'),
});
const pool = new pg.Pool({ connectionString: databaseUrl.href, options: '-c search_path=dbo,public' });
const app = await buildApp({ config, logger: false });
const sockets = new Set<Socket>();
let socket: Socket | undefined;
let worker: ChildProcess | undefined;
let stopWorker: Promise<number | null> | undefined;
let workerFailure: unknown;
const server = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/session') {
    res.writeHead(200, { 'Set-Cookie': 'JSESSIONID=admin-smoke; Path=/' }).end('{}');
    return;
  }
  if (req.headers.cookie !== 'JSESSIONID=admin-smoke') { res.writeHead(401).end(); return; }
  if (req.url === '/api/devices') {
    res.end(JSON.stringify([{ id: 701, uniqueId: syntheticTracker, status: 'online', lastUpdate: new Date().toISOString() }]));
  } else if (req.url === '/api/positions') {
    res.end('[]');
  } else {
    res.writeHead(404).end();
  }
});
server.on('upgrade', (req, connection) => {
  const key = req.headers['sec-websocket-key'];
  if (req.url !== '/api/socket' || req.headers.cookie !== 'JSESSIONID=admin-smoke' || typeof key !== 'string') {
    connection.destroy();
    return;
  }
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  connection.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
  socket = connection as Socket;
  sockets.add(socket);
  socket.on('error', () => undefined);
  socket.on('close', () => { sockets.delete(connection as Socket); });
});

let syntheticTracker = '';
const password = `Smoke-${randomBytes(18).toString('base64url')}!`;
try {
  const safety = await pool.query<{ db: string; addr: string; schema: string; users: number; state: number }>(`
    SELECT current_database() AS db, host(inet_server_addr()) AS addr, current_schema() AS schema,
      (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM vehicle_latest_states) AS state`);
  assert.deepEqual(safety.rows[0], { db: expectedDatabase, addr: '127.0.0.1', schema: 'dbo', users: 0, state: 0 },
    'Use a newly migrated, empty loopback valryde_test; the smoke seeds and writes synthetic tracking data');
  await seedDevelopmentFixtures(pool, {
    environment: 'development', expectedDatabase, schema: 'dbo',
    confirmation: 'SEED_VALRYDE_DEVELOPMENT_FIXTURES', password,
  });
  // A real tracker may expose its serial/Traccar unique ID without an IMEI.
  const optionalImei = await pool.query<{ imei: string | null }>('UPDATE gps_devices SET imei=NULL WHERE id=$1 RETURNING imei', [ids.gpsDevice]);
  assert.deepEqual(optionalImei.rows, [{ imei: null }]);
    // Exercise exact PostgreSQL sub-millisecond origin times and JS Date round-trip.
  await pool.query("UPDATE traccar_device_mappings SET mapped_at=date_trunc('milliseconds',mapped_at)+interval '456 microseconds' WHERE id=$1",[ids.deviceMapping]);
  await pool.query("UPDATE jeepneys SET tracking_context_changed_at=date_trunc('milliseconds',tracking_context_changed_at)+interval '789 microseconds' WHERE id=$1",[ids.jeepneys.activeA]);
  const mapping = await pool.query<{ traccar_unique_id: string }>(
    'SELECT traccar_unique_id FROM traccar_device_mappings WHERE id=$1', [ids.deviceMapping],
  );
  syntheticTracker = mapping.rows[0]?.traccar_unique_id ?? '';
  assert.ok(syntheticTracker, 'Expected one synthetic mapping');

  // CI supplies a disposable PostgreSQL superuser solely to provision the same writer role used in deployment.
  const grant = await readFile(new URL('../db/grants/tracking_bridge_role.sql', import.meta.url), 'utf8');
  await pool.query(grant);
  const role = await pool.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [writerRole]);
  assert.equal(role.rowCount, 0, 'Use a clean PostgreSQL cluster so the temporary writer role cannot inherit existing grants');
  const writerPassword = randomBytes(32).toString('hex');
  await pool.query(`CREATE ROLE ${writerRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION
    NOBYPASSRLS PASSWORD '${writerPassword}'; GRANT valryde_tracking_bridge TO ${writerRole}`);
  const writerUrl = new URL(databaseUrl);
  writerCreated = true;
  writerUrl.username = writerRole;
  writerUrl.password = writerPassword;

  await new Promise<void>((done, reject) => { server.once('error', reject).listen(0, '127.0.0.1', done); });
  const serverAddress = server.address() as AddressInfo;
  const apiBase = await app.listen({ host: '127.0.0.1', port: 0 });
  const route = `${apiBase}/api/admin/tracking/vehicles/${ids.jeepneys.activeA}`;
  async function login(email: string): Promise<Record<string, string>> {
    const response = await fetch(apiBase + '/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(response.status, 200, 'Fixture sign-in must work');
    const payload = await response.json() as { accessToken: string };
    return { authorization: 'Bearer ' + payload.accessToken };
  }
  const admin = await login(ids.accounts.admin.email);
  const driver = await login(ids.accounts.driverA.email);
  assert.equal((await fetch(route)).status, 401);
  assert.equal((await fetch(route, { headers: driver })).status, 403);

  worker = spawn(process.execPath, [entrypoint], {
    cwd: bridgeDirectory, stdio: 'ignore',
    env: {
      NODE_ENV: 'test', TRACCAR_BASE_URL: 'http://127.0.0.1:' + serverAddress.port,
      TRACCAR_EMAIL: 'bridge@valryde.test', TRACCAR_PASSWORD: 'synthetic-transport-only',
      VALRYDE_DATABASE_URL: writerUrl.href, DATABASE_SCHEMA: 'dbo', DATABASE_SSL: 'false',
      BRIDGE_HEALTH_PORT: '0', BRIDGE_POSITION_WINDOW_MS: '0', BRIDGE_WRITE_LANES: '1', BRIDGE_CHECKPOINT_MODE: 'every-fix',
    },
  });
  stopWorker = new Promise((done) => {
    worker?.once('error', (err) => { workerFailure = err; done(null); });
    worker?.once('exit', (code) => { workerFailure = code ?? -1; done(code); });
  });
  await until('Bridge running with authenticated provider socket and active writer lease', async () => {
    const { rows } = await pool.query("SELECT 1 FROM tracking_bridge_leases WHERE deployment_key='primary' AND phase='RUNNING' AND expires_at>clock_timestamp()");
    return socket !== undefined && !socket.destroyed && rows.length === 1;
  });
  if (new Date().getUTCSeconds() === 59) await delay(1100);
  const clock = await pool.query<{ fix: Date }>("SELECT clock_timestamp() AS fix");
  const measured = clock.rows[0]?.fix.toISOString();
  assert.ok(measured, 'PostgreSQL time not available');
  const point = { id: 904, deviceId: 701, valid: true, latitude: 10.3, longitude: 123.88,
    fixTime: measured, deviceTime: measured, serverTime: measured, speed: 10, course: 90 };
  const data = Buffer.from(JSON.stringify({ positions: [point] }));
  assert.ok(data.length > 125 && data.length < 65_536, 'Expected a 16-bit test frame length');
  const frame = Buffer.alloc(4);
  frame[0] = 0x81;
  frame[1] = 126;
  frame.writeUInt16BE(data.length, 2);
  assert.ok(socket);
  socket.write(Buffer.concat([frame, data]));

  async function vehicle() {
    const response = await fetch(route, { headers: admin });
    assert.equal(response.status, 200, 'Admin tracking endpoint did not return a snapshot');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return (await response.json() as { vehicle: {
      jeepneyId: string; locationStatus: string; routeCompliance: string; availableUntil: string | null;
      position: { fixTime: string; latitude: number; longitude: number } | null;
    } }).vehicle;
  }
  await until('Bridge-written fix appears as CURRENT in the candidate Fastify API',
    async () => (await vehicle()).locationStatus === 'CURRENT');
  const current = await vehicle();
  assert.equal(current.jeepneyId, ids.jeepneys.activeA);
  assert.deepEqual(current.position && { ...current.position, speedKph: undefined, heading: undefined }, {
    fixTime: measured, latitude: point.latitude, longitude: point.longitude, speedKph: undefined, heading: undefined,
  });
  const durable = await pool.query<{ traccar_position_id: string }>(
    'SELECT traccar_position_id FROM vehicle_latest_states WHERE jeepney_id=$1', [ids.jeepneys.activeA],
  );
  assert.equal(durable.rows[0]?.traccar_position_id, String(point.id));
  assert.ok(!JSON.stringify(current).includes(syntheticTracker));
  const second = { ...point, id: 905, fixTime: new Date(Date.parse(measured)+1).toISOString(),
    serverTime: new Date(Date.parse(measured)+1).toISOString(), deviceTime: new Date(Date.parse(measured)+1).toISOString() };
  const secondData = Buffer.from(JSON.stringify({ positions: [second] }));
  frame.writeUInt16BE(secondData.length, 2);
  socket.write(Buffer.concat([frame, secondData]));
  await until('second genuine position persists in same minute', async () =>
    (await pool.query<{ traccar_position_id: string }>('SELECT traccar_position_id FROM vehicle_latest_states WHERE jeepney_id=$1',[ids.jeepneys.activeA])).rows[0]?.traccar_position_id === '905');
  const history = await fetch(apiBase + '/api/admin/tracking/jeepneys/' + ids.jeepneys.activeA + '/history?' +
    new URLSearchParams({ from: new Date(Date.parse(measured)-60_000).toISOString(), to: new Date(Date.parse(measured)+60_000).toISOString() }).toString(),
    { headers: admin });
  assert.equal(history.status, 200);
  const historyBody = await history.json() as { positions: Array<{ fixTime:string }> };
  assert.equal(historyBody.positions.length, 1, 'actual Bridge writes only one retained sample for the same minute');
  assert.equal(historyBody.positions[0]?.fixTime, measured);
  console.log('Bridge sampled-history regression passed: sub-millisecond source mapping/context, real measured time and minute deduplication.');
  await until('Unchanged point expires and is not shown as current', async () => {
    const latest = await vehicle();
    return latest.locationStatus === 'LAST_KNOWN' && latest.availableUntil === null && latest.routeCompliance === 'UNKNOWN';
  });
  console.log('Paired Admin upstream smoke passed: simulated Traccar over real WebSocket → restricted Bridge → PostGIS → Fastify; Admin/driver/unauthenticated gates and stale masking.');
} finally {
  if (worker && stopWorker && worker.exitCode === null) {
    worker.kill('SIGTERM');
    const finished = await Promise.race([stopWorker.then(() => true), delay(5_000, false, { ref: false })]);
    if (!finished) { worker.kill('SIGKILL'); await stopWorker; }
  }
  for (const connection of sockets) connection.destroy();
  if (server.listening) await new Promise<void>((done) => { server.close(() => done()); });
  await app.close();
  if (writerCreated) await pool.query(`DROP ROLE ${writerRole}`);
  await pool.end();
}

async function until(description: string, check: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 42_000;
  while (Date.now() < end) {
    if (workerFailure !== undefined) throw new Error('Bridge child exited before: ' + description);
    if (await check()) return;
    await delay(500);
  }
  throw new Error('Timed out: ' + description);
}

function checkedDatabaseUrl(): URL {
  assert.equal(process.env.CONFIRM_VALRYDE_PAIRED_SMOKE, 'yes',
    'Set CONFIRM_VALRYDE_PAIRED_SMOKE=yes only for a disposable empty local database');
  const raw = process.env.TEST_DATABASE_URL;
  assert.ok(raw, 'TEST_DATABASE_URL is required');
  const url = new URL(raw);
  assert.ok((url.protocol === 'postgres:' || url.protocol === 'postgresql:') && url.hostname === '127.0.0.1' &&
    /^\/valryde_test(?:_history_[a-f0-9]{10})?$/.test(url.pathname) && url.search === '' && url.hash === '',
  'The paired smoke only uses a loopback PostgreSQL valryde_test with no URL options');
  return url;
}
