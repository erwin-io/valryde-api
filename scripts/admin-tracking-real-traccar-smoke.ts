import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { cebuOneWayRoute, replayCadenceMs } from './cebu-one-way-timeline.js';

import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { developmentFixtureManifest as ids } from '../src/dev-fixtures/fixture-manifest.js';
import { seedDevelopmentFixtures } from '../src/services/development-fixture-service.js';

const databaseUrl = checkedDatabaseUrl();
const bridgeDirectory = process.env.VALRYDE_BRIDGE_CHECKOUT;
assert.ok(bridgeDirectory, 'Set VALRYDE_BRIDGE_CHECKOUT to the candidate Bridge checkout');
const entrypoint = resolve(bridgeDirectory, 'src/bridge.js');
const config = loadConfig({
  DATABASE_URL: databaseUrl.href, DATABASE_SCHEMA: 'dbo', DATABASE_SSL: 'false',
  NODE_ENV: 'test', JWT_SECRET: randomBytes(48).toString('base64url'),
});
const pool = new pg.Pool({ connectionString: databaseUrl.href, options: '-c search_path=dbo,public' });
const app = await buildApp({ config, logger: false });
let worker: ChildProcess | undefined;
let stopWorker: Promise<number | null> | undefined;
let workerFailure: unknown;
const traccar = 'http://127.0.0.1:18082';
const osmand = 'http://127.0.0.1:15055';
const providerEmail = 'replay@valryde.test';
const providerPassword = randomBytes(28).toString('base64url');
const providerAuth = 'Basic ' + Buffer.from(providerEmail + ':' + providerPassword).toString('base64');
let syntheticTracker = '';
const password = `Smoke-${randomBytes(18).toString('base64url')}!`;
try {
  const safety = await pool.query<{ db: string; addr: string; schema: string; users: number; state: number }>(`
    SELECT current_database() AS db, host(inet_server_addr()) AS addr, current_schema() AS schema,
      (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM vehicle_latest_states) AS state`);
  assert.deepEqual(safety.rows[0], { db: 'valryde_test', addr: '127.0.0.1', schema: 'dbo', users: 0, state: 0 },
    'Use a newly migrated, empty loopback valryde_test; the smoke seeds and writes synthetic tracking data');
  await seedDevelopmentFixtures(pool, {
    environment: 'development', expectedDatabase: 'valryde_test', schema: 'dbo',
    confirmation: 'SEED_VALRYDE_DEVELOPMENT_FIXTURES', password,
  });
  const mapping = await pool.query<{ traccar_unique_id: string }>(
    'SELECT traccar_unique_id FROM traccar_device_mappings WHERE id=$1', [ids.deviceMapping],
  );
  syntheticTracker = mapping.rows[0]?.traccar_unique_id ?? '';
  assert.ok(syntheticTracker, 'Expected one synthetic mapping');

  // CI supplies a disposable PostgreSQL superuser solely to provision the same writer role used in deployment.
  const grant = await readFile(new URL('../db/grants/tracking_bridge_role.sql', import.meta.url), 'utf8');
  await pool.query(grant);
  const role = await pool.query("SELECT 1 FROM pg_roles WHERE rolname='valryde_smoke_writer'");
  assert.equal(role.rowCount, 0, 'Use a clean PostgreSQL cluster so the temporary writer role cannot inherit existing grants');
  const writerPassword = randomBytes(32).toString('hex');
  await pool.query(`CREATE ROLE valryde_smoke_writer LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION
    NOBYPASSRLS PASSWORD '${writerPassword}'; GRANT valryde_tracking_bridge TO valryde_smoke_writer`);
  const writerUrl = new URL(databaseUrl);
  writerUrl.username = 'valryde_smoke_writer';
  writerUrl.password = writerPassword;

  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run only in the disposable hosted CI job');
  const providerUser = await fetch(traccar + '/api/users', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'VALRYDE synthetic CI owner', email: providerEmail, password: providerPassword }),
    signal: AbortSignal.timeout(5000), redirect: 'error',
  });
  assert.ok(providerUser.ok, 'Disposable Traccar registration failed: ' + providerUser.status);
  const registered = await fetch(traccar + '/api/devices', {
    method: 'POST', headers: { authorization: providerAuth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'VALRYDE synthetic route replay', uniqueId: syntheticTracker }),
    signal: AbortSignal.timeout(5000), redirect: 'error',
  });
  assert.ok(registered.ok, 'Disposable tracker registration failed: ' + registered.status);
  const tracker = await registered.json() as { id: number };
  assert.ok(Number.isSafeInteger(tracker.id) && tracker.id > 0);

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
  let admin = await login(ids.accounts.admin.email);
  const driver = await login(ids.accounts.driverA.email);
  assert.equal((await fetch(route)).status, 401);
  assert.equal((await fetch(route, { headers: driver })).status, 403);

  worker = spawn(process.execPath, [entrypoint], {
    cwd: bridgeDirectory, stdio: 'ignore',
    env: {
      NODE_ENV: 'test', TRACCAR_BASE_URL: traccar,
      TRACCAR_EMAIL: providerEmail, TRACCAR_PASSWORD: providerPassword,
      VALRYDE_DATABASE_URL: writerUrl.href, DATABASE_SCHEMA: 'dbo', DATABASE_SSL: 'false',
      BRIDGE_HEALTH_PORT: '0', BRIDGE_POSITION_WINDOW_MS: '0', BRIDGE_WRITE_LANES: '1',
    },
  });
  stopWorker = new Promise((done) => {
    worker?.once('error', (err) => { workerFailure = err; done(null); });
    worker?.once('exit', (code) => { workerFailure = code ?? -1; done(code); });
  });
  await until('Bridge running with authenticated provider socket and active writer lease', async () => {
    const { rows } = await pool.query("SELECT 1 FROM tracking_bridge_leases WHERE deployment_key='primary' AND phase='RUNNING' AND expires_at>clock_timestamp()");
    return rows.length === 1;
  });
  async function vehicle() {
    let response = await fetch(route, { headers: admin });
    if (response.status === 401) {
      // The full trip runs longer than the fixture Admin access-token lifetime.
      // Renew once through normal authentication; never change server token policy.
      admin = await login(ids.accounts.admin.email);
      response = await fetch(route, { headers: admin });
      console.log('Renewed the fixture Admin session during the trip.');
    }
    assert.equal(response.status, 200, 'Admin tracking endpoint did not return a snapshot');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return (await response.json() as { vehicle: {
      jeepneyId: string; locationStatus: string; routeCompliance: string; availableUntil: string | null;
      position: { fixTime: string; latitude: number; longitude: number } | null;
    } }).vehicle;
  }
  const { points, totalMeters } = cebuOneWayRoute();
  console.log('Starting one-way Parkmall to Urgello replay:', totalMeters, 'meters,', points.length, 'fixes, interval', replayCadenceMs, 'ms');
  const observed = new Set<string>();
  for (const [index, point] of points.entries()) {
    const emittedAt = Date.now();
    const measured = new Date(emittedAt).toISOString();
    const notBefore = new Date(Date.parse(measured) - 5000).toISOString();
    const url = new URL(osmand);
    for (const [key, value] of Object.entries({ id: syntheticTracker, timestamp: measured, valid: true, accuracy: 8, ...point })) {
      url.searchParams.set(key, String(value));
    }
    const receipt = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(5000), redirect: 'error' });
    assert.ok(receipt.ok, 'OsmAnd rejected fix ' + (index + 1) + ': ' + receipt.status);
    await until('Traccar stores and Bridge delivers fix ' + (index + 1), async () => {
      const query = new URL('/api/positions', traccar);
      query.searchParams.set('deviceId', String(tracker.id));
      query.searchParams.set('from', notBefore);
      query.searchParams.set('to', new Date().toISOString());
      const response = await fetch(query, { headers: { authorization: providerAuth }, signal: AbortSignal.timeout(5000), redirect: 'error' });
      assert.ok(response.ok, 'Traccar positions lookup failed: ' + response.status);
      const raw = await response.json() as { id: number; fixTime: string; latitude: number; longitude: number }[];
      const hit = raw.find(p => Date.parse(p.fixTime) === Date.parse(measured) && p.latitude === point.lat && p.longitude === point.lon);
      if (!hit) return false;
      const latest = await vehicle();
      if (latest.locationStatus !== 'CURRENT' || latest.position?.fixTime !== new Date(hit.fixTime).toISOString()) return false;
      assert.equal(latest.position.latitude, point.lat);
      assert.equal(latest.position.longitude, point.lon);
      const durable = await pool.query<{ traccar_position_id: string }>(
        'SELECT traccar_position_id FROM vehicle_latest_states WHERE jeepney_id=$1', [ids.jeepneys.activeA],
      );
      if (durable.rows[0]?.traccar_position_id !== String(hit.id)) return false;
      assert.equal(latest.jeepneyId, ids.jeepneys.activeA);
      assert.ok(!JSON.stringify(latest).includes(syntheticTracker));
      observed.add(String(hit.id));
      return true;
    });
    if ((index + 1) % 25 === 0 || index === points.length - 1) console.log('Verified', index + 1, '/', points.length, 'fixes');
    if (index < points.length - 1) await delay(Math.max(0, replayCadenceMs - (Date.now() - emittedAt)));
  }
  assert.equal(observed.size, points.length, 'Every separate Traccar fix should reach VALRYDE');
  await until('Unchanged point expires and is not shown as current', async () => {
    const latest = await vehicle();
    return latest.locationStatus === 'LAST_KNOWN' && latest.availableUntil === null && latest.routeCompliance === 'UNKNOWN';
  });
  console.log('PASS: all', points.length, 'timestamped Parkmall-to-Urgello synthetic fixes reached real Traccar, Bridge, PostGIS and the Admin API. No return trip or physical hardware.');
} finally {
  if (worker && stopWorker && worker.exitCode === null) {
    worker.kill('SIGTERM');
    const finished = await Promise.race([stopWorker.then(() => true), delay(5_000, false, { ref: false })]);
    if (!finished) { worker.kill('SIGKILL'); await stopWorker; }
  }
  await app.close();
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
    url.pathname === '/valryde_test' && url.search === '' && url.hash === '',
  'The paired smoke only uses a loopback PostgreSQL valryde_test with no URL options');
  return url;
}
