import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { WebSocket } from 'ws';

import { buildApp } from '../dist/app.js';
import { loadConfig } from '../dist/config.js';
import { developmentFixtureManifest as fixture } from '../dist/dev-fixtures/fixture-manifest.js';
import { seedDevelopmentFixtures } from '../dist/services/development-fixture-service.js';

test('real Fastify roles, committed Postgres invalidation across gateway processes and REST reconnect', { timeout: 20000 }, async () => {
  assert.equal(process.env.CONFIRM_VALRYDE_WS_SMOKE, 'disposable');
  const db = new URL(process.env.DATABASE_URL);
  assert.equal(db.protocol, 'postgresql:');
  assert.equal(db.hostname, '127.0.0.1');
  assert.equal(db.pathname, '/valryde_ws_smoke');
  assert.equal(db.search, '');
  const pool = new pg.Pool({ connectionString: db.href, options: '-c search_path=dbo,public', statement_timeout: 3000 });
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_SCHEMA: 'dbo', DATABASE_URL: db.href, DATABASE_SSL: 'false',
    JWT_SECRET: randomBytes(40).toString('base64url'), EMAIL_DELIVERY_MODE: 'disabled',
  });
  const app = await buildApp({ config, logger: false });
  const workers = [], sockets = [];
  let transaction;
  try {
    const safety = await pool.query(`SELECT current_database() AS name, current_schema() AS schema,
      host(inet_server_addr()) AS host, (SELECT count(*)::int FROM users) AS users,
      (SELECT count(*)::int FROM vehicle_latest_states) AS states`);
    assert.deepEqual(safety.rows[0], { name:'valryde_ws_smoke', schema:'dbo', host:'127.0.0.1', users:0, states:0 });
    const password = 'Fixture-' + randomBytes(18).toString('base64url') + '!';
    await seedDevelopmentFixtures(pool, { environment:'development', expectedDatabase:'valryde_ws_smoke', schema:'dbo',
      confirmation:'SEED_VALRYDE_DEVELOPMENT_FIXTURES', password });
    const origin = await app.listen({ host:'127.0.0.1', port:0 });
    async function login(account) {
      const response = await fetch(origin+'/api/auth/login', {
        method: 'POST', headers: { 'content-type':'application/json' }, signal: AbortSignal.timeout(3000),
        body: JSON.stringify({ email: account.email, password }),
      });
      assert.equal(response.status, 200);
      return (await response.json()).accessToken;
    }
    const tokens = await Promise.all([fixture.accounts.admin,fixture.accounts.commuter,fixture.accounts.driverA,fixture.accounts.operatorA].map(login));
    async function spawnGateway() {
      const child = fork(new URL('./hosted-smoke-worker.mjs', import.meta.url), [], {
        env: { DATABASE_URL: db.href, VALRYDE_WS_TEST_AUTH_ORIGIN: origin }, stdio:['ignore','ignore','inherit','ipc'],
      });
      workers.push(child);
      return await Promise.race([once(child,'message').then(([port])=>port),
        once(child,'exit').then(()=>{throw new Error('Gateway process exited before readiness');})]);
    }
    const [one,two] = await Promise.all([spawnGateway(),spawnGateway()]);
    async function connect(port, token, mode, scope) {
      const socket = new WebSocket('ws://127.0.0.1:'+port+'/api/ws',{origin:'https://valryde-acceptance.example.test'});
      sockets.push(socket);
      await once(socket,'open');
      const result = once(socket,mode ? 'message' : 'close');
      socket.send(JSON.stringify({ type:'authenticate', token, ...(scope ? {scope} : {}) }));
      const [value]=await result;
      if (mode) assert.deepEqual(JSON.parse(value), {type:'ready',schemaVersion:1,mode});
      else assert.equal(value,1008);
      return socket;
    }
    await connect(one,'fixture.invalid.invalid',null);
    const admin = await Promise.all([connect(one,tokens[0],'push'),connect(one,tokens[0],'push'),connect(two,tokens[0],'push')]);
    const mobile = await Promise.all(tokens.slice(1).map((token,i)=>connect(i===1?two:one,token,'poll')));
    const counts = new Map();
    for (const socket of [...admin,...mobile]) {
      counts.set(socket,0);
      socket.on('message', raw => {
        assert.deepEqual(JSON.parse(raw),{type:'tracking-changed',schemaVersion:1});
        counts.set(socket,counts.get(socket)+1);
      });
    }
    const record = fixture.jeepneys.activeA;
    const put = 'INSERT INTO vehicle_latest_states(jeepney_id, writer_fence) VALUES ($1,1)';
    const revise = 'UPDATE vehicle_latest_states SET revision = revision + 1 WHERE jeepney_id=$1';
    transaction=await pool.connect();
    await transaction.query('BEGIN');
    await transaction.query(put,[record]);
    await delay(180);
    assert.ok([...counts.values()].every(n=>n===0),'uncommitted state leaked');
    await transaction.query('ROLLBACK');
    await delay(180);
    assert.ok([...counts.values()].every(n=>n===0),'rolled-back state leaked');
    await pool.query(put,[record]);
    for (let i=0;i<40&&!admin.every(s=>counts.get(s)===1);i++) await delay(50);
    assert.ok(admin.every(s=>counts.get(s)===1),'every Admin socket on both instances must receive one signal');
    assert.ok(mobile.every(s=>counts.get(s)===0),'mobile clients must never receive platform-wide events');

    const closing = once(admin[2],'close');
    admin[2].close(); await closing;
    await pool.query(revise,[record]);
    await connect(two,tokens[0],'push');
    const url=origin+'/api/admin/tracking/vehicles/'+record;
    const snapshot=await fetch(url,{headers:{Authorization:'Bearer '+tokens[0]},signal:AbortSignal.timeout(3000)});
    assert.equal(snapshot.status,200);
    assert.equal((await snapshot.json()).vehicle.stateRevision,'2');
    for (const token of tokens.slice(1)) {
      const scoped = await fetch(url,{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(3000)});
      assert.equal(scoped.status,403);
    }
    assert.ok(mobile.every(s=>counts.get(s)===0));
    const route={kind:'route-direction',id:fixture.directions.routeAOutbound};
    const unrelated={kind:'route-direction',id:fixture.directions.routeAInbound};
    const group={kind:'fleet-group',id:fixture.groups.primaryA};
    await connect(one,tokens[2],null,{kind:'fleet-group',id:fixture.groups.operatorB});
    await connect(two,tokens[1],null,group);
    await pool.query(`UPDATE dbo.tracking_bridge_leases SET phase='RUNNING',fence=1,owner_id=$1,
      heartbeat_at=statement_timestamp(),expires_at=statement_timestamp()+interval '60 seconds'`,[fixture.accounts.admin.id]);
    const [commuterA,commuterB,other,driver]=await Promise.all([
      connect(one,tokens[1],'push',route),connect(two,tokens[1],'push',route),
      connect(two,tokens[1],'push',unrelated),connect(one,tokens[2],'push',group),
    ]);
    const scoped=[commuterA,commuterB,driver];
    for(const ws of [...scoped,other]) {
      counts.set(ws,0);
      ws.on('message',frame=>{
        assert.deepEqual(JSON.parse(frame),{type:'tracking-changed',schemaVersion:1});
        counts.set(ws,counts.get(ws)+1);
      });
    }
    const setFix=`UPDATE dbo.vehicle_latest_states s SET mapping_id=m.id,gps_device_id=m.gps_device_id,
      mapping_mapped_at=m.mapped_at,mapping_fingerprint=repeat('a',64),traccar_device_id=1,traccar_position_id=1,
      fix_time=t.fix,device_time=t.fix,server_time=t.fix,latitude=10.3,longitude=123.88,speed_kph=24,heading=90,
      last_successful_update_at=t.fix,fresh_until=t.fix+interval '30 seconds',observed_at=t.fix,location_status='FRESH',
      location_reason='VALID_FIX',tracker_status='ONLINE',status_source='DEVICE',route_id=(SELECT route_id FROM dbo.route_directions WHERE id=$2),route_direction_id=$2,
      route_resolution='RESOLVED',context_version=j.tracking_context_version,context_cutover_at=j.tracking_context_changed_at,
      route_compliance='ON_ROUTE',distance_m=0 FROM dbo.jeepneys j
      JOIN dbo.traccar_device_mappings m ON m.jeepney_id=j.id
      CROSS JOIN (SELECT statement_timestamp()-interval '1 second' AS fix) t WHERE s.jeepney_id=j.id AND j.id=$1`;
    await transaction.query('BEGIN');
    await transaction.query(setFix,[record,route.id]);
    await delay(480);
    assert.ok([...scoped,other].every(ws=>counts.get(ws)===0),'uncommitted mobile fix leaked');
    await transaction.query('COMMIT');
    async function acceptChanges(n) {
      for(let i=0;i<30&&!scoped.every(ws=>counts.get(ws)===n);i++) await delay(100);
      assert.ok(scoped.every(ws=>counts.get(ws)===n),'mobile recheck did not see authorized committed fix/removal');
      assert.equal(counts.get(other),0,'unrelated direction received invalidation');
    }
    await acceptChanges(1);
    const getCurrent=async()=>{
      const reply=await fetch(origin+'/api/tracking/route-directions/'+route.id+'/vehicles',
        {headers:{Authorization:'Bearer '+tokens[1]},signal:AbortSignal.timeout(3000)});
      assert.equal(reply.status,200);
      return (await reply.json()).vehicles.map(v=>v.jeepneyId);
    };
    assert.deepEqual(await getCurrent(),[record]);
    await pool.query(`UPDATE dbo.vehicle_latest_states SET fix_time=statement_timestamp()-interval '31 seconds',
      fresh_until=statement_timestamp()-interval '1 second' WHERE jeepney_id=$1`,[record]);
    await acceptChanges(2);
    assert.deepEqual(await getCurrent(),[]);
    const revoked=once(driver,'close');
    await pool.query('DELETE FROM dbo.fleet_group_drivers WHERE group_id=$1 AND driver_id=$2',[group.id,fixture.drivers.driverA]);
    assert.equal((await revoked)[0],1008);
    await connect(one,tokens[2],null,group);
    assert.equal(counts.get(other),0);

  } finally {
    if (transaction) {
      await transaction.query('ROLLBACK').catch(()=>undefined);
      transaction.release();
    }
    sockets.forEach(s=>s.terminate());
    await Promise.all(workers.map(child=>child.exitCode!==null?undefined:new Promise(resolve=>{
      child.once('exit',resolve);
      child.kill('SIGKILL');
    })));
    await app.close(); await pool.end();
  }
});
