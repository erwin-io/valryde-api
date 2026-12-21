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
    async function connect(port, token, mode) {
      const socket = new WebSocket('ws://127.0.0.1:'+port+'/api/ws',{origin:'https://valryde-acceptance.example.test'});
      sockets.push(socket);
      await once(socket,'open');
      const result = once(socket,mode ? 'message' : 'close');
      socket.send(JSON.stringify({ type:'authenticate', token }));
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
