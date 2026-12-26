// Disposable loopback only. Real Traccar, PostGIS, standalone Bridge, Redis,
// Fastify and WebSocket gateway. This is a short integration smoke, not the full
// scenario, mobile UI, checkpoint-reduction or load acceptance.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { setInterval, clearInterval } from 'node:timers';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import pg from 'pg';
import { createRedisLiveReader } from '../src/tracking/redis-live-reader.ts';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { developmentFixtureManifest as ids } from '../src/dev-fixtures/fixture-manifest.ts';
import { seedDevelopmentFixtures } from '../src/services/development-fixture-service.ts';
import { createGateway } from '../realtime/gateway.mjs';
import { LiveRouteIndex, loadLiveRouteIndex } from '../realtime/live-index.mjs';
import { createScopeReader } from '../realtime/mobile-scope.mjs';

assert.equal(process.env.CONFIRM_VALRYDE_PAIRED_SMOKE,'yes');
const databaseUrl=new URL(process.env.TEST_DATABASE_URL);
assert.equal(databaseUrl.hostname,'127.0.0.1');
assert.equal(databaseUrl.pathname,'/valryde_test');
assert.equal(databaseUrl.search,'');
const redisUrl=new URL(process.env.TEST_REDIS_URL);
assert.equal(redisUrl.hostname,'127.0.0.1');
const bridgeDirectory=resolve(process.env.VALRYDE_BRIDGE_CHECKOUT);
const bridgeRequire=createRequire(resolve(bridgeDirectory,'package.json'));
const {createClient}=bridgeRequire('redis');
const {WebSocket}=createRequire(new URL('../realtime/package.json',import.meta.url))('ws');
const config=loadConfig({DATABASE_URL:databaseUrl.href,DATABASE_SCHEMA:'dbo',DATABASE_SSL:'false',
  NODE_ENV:'test',JWT_SECRET:randomBytes(48).toString('base64url')});
const pool=new pg.Pool({connectionString:databaseUrl.href,options:'-c search_path=dbo,public'});
const redis=createClient({url:redisUrl.href});
const app=await buildApp({config,logger:false,...(process.env.PROXIMITY_USE_HOT_READER==='yes'?
  {readLiveTracking:createRedisLiveReader(redis)}:{})});
const password='Smoke-'+randomBytes(18).toString('base64url')+'!';
const traccar='http://127.0.0.1:18082';
const providerEmail='adaptive-replay@valryde.test';
const providerPassword=randomBytes(28).toString('base64url');
const providerAuth='Basic '+Buffer.from(providerEmail+':'+providerPassword).toString('base64');
let worker, gateway, socket, workerExit, subscriber, hub, expiryTimer;
async function until(description, condition) {
  for(let i=0;i<200;i++) {
    if(workerExit!==undefined) throw new Error('Bridge exited before '+description);
    const result=await condition();
    if(result) return result;
    await delay(100);
  }
  throw new Error('Timed out: '+description);
}
try {
  const state=await pool.query('SELECT count(*)::int AS users FROM users');
  assert.equal(state.rows[0].users,0,'Use a newly migrated database containing no users');
  await redis.connect();
  await seedDevelopmentFixtures(pool,{environment:'development',expectedDatabase:'valryde_test',schema:'dbo',
    confirmation:'SEED_VALRYDE_DEVELOPMENT_FIXTURES',password});
  await pool.query(await readFile(new URL('../db/grants/tracking_bridge_role.sql',import.meta.url),'utf8'));
  const reducedCheckpoint=process.env.PROXIMITY_USE_CHECKPOINT_CANDIDATE==='yes';
  if(reducedCheckpoint)assert.equal(process.env.PROXIMITY_USE_HOT_READER,'yes');
  const writerPassword=randomBytes(32).toString('hex');
  await pool.query(`CREATE ROLE valryde_proximity_writer LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION
    NOBYPASSRLS PASSWORD '${writerPassword}'; GRANT valryde_tracking_bridge TO valryde_proximity_writer`);
  const writerUrl=new URL(databaseUrl);writerUrl.username='valryde_proximity_writer';writerUrl.password=writerPassword;
  const mapping=await pool.query('SELECT traccar_unique_id FROM traccar_device_mappings WHERE id=$1',[ids.deviceMapping]);
  const uniqueId=mapping.rows[0].traccar_unique_id;
  const registeredUser=await fetch(traccar+'/api/users',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({name:'Synthetic adaptive smoke',email:providerEmail,password:providerPassword})});
  assert.ok(registeredUser.ok,'Disposable Traccar user registration: '+registeredUser.status);
  const registered=await fetch(traccar+'/api/devices',{method:'POST',headers:{authorization:providerAuth,'content-type':'application/json'},
    body:JSON.stringify({name:'Synthetic adaptive jeepney',uniqueId})});
  assert.ok(registered.ok);
  async function startWorker(){
    workerExit=undefined;
    worker=spawn(process.execPath,[resolve(bridgeDirectory,'src/bridge.js')],{cwd:bridgeDirectory,stdio:process.env.PROXIMITY_TEST_RESTART==='yes'?'inherit':'ignore',
    env:{NODE_ENV:'test',TRACCAR_BASE_URL:traccar,TRACCAR_EMAIL:providerEmail,TRACCAR_PASSWORD:providerPassword,
      VALRYDE_DATABASE_URL:writerUrl.href,DATABASE_SCHEMA:'dbo',DATABASE_SSL:'false',
      BRIDGE_HEALTH_PORT:'0',BRIDGE_POSITION_WINDOW_MS:reducedCheckpoint?'15':'0',BRIDGE_WRITE_LANES:'1',BRIDGE_REDIS_URL:redisUrl.href,BRIDGE_CHECKPOINT_MODE:reducedCheckpoint?'adaptive':'every-fix'}});
    worker.on('exit',code=>{workerExit=code??-1;});
    await until('running bridge lease',async()=>(await pool.query("SELECT 1 FROM tracking_bridge_leases WHERE deployment_key='primary' AND phase='RUNNING' AND expires_at>clock_timestamp()")).rowCount===1);
  }
  await startWorker();
  const apiBase=await app.listen({host:'127.0.0.1',port:0});
  const login=await fetch(apiBase+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({email:ids.accounts.commuter.email,password})});
  assert.equal(login.status,200);
  const {accessToken}=await login.json();
  const direction=ids.directions.routeAOutbound, jeepney=ids.jeepneys.activeA;
  const liveKey='valryde:tracking:v1:vehicle:{'+jeepney+'}:latest';
  let suppressed=0;
  async function fix(lat,lon) {
    const measured=new Date().toISOString();
    const url=new URL('http://127.0.0.1:15055');
    for(const [k,v] of Object.entries({id:uniqueId,timestamp:measured,valid:true,accuracy:8,lat,lon,speed:10,bearing:45})) url.searchParams.set(k,String(v));
    assert.ok((await fetch(url,{method:'POST'})).ok);
    await until('Redis reflects committed real Traccar fix',async()=>{
      const text=await redis.get(liveKey); if(!text)return false;
      const projected=JSON.parse(text);
      if(projected.position?.latitude!==lat||projected.position?.longitude!==lon)return false;
      const committed=await pool.query('SELECT revision,writer_fence,latitude,longitude FROM vehicle_latest_states WHERE jeepney_id=$1',[jeepney]);
      if(reducedCheckpoint){
        const durableRevision=committed.rows[0]?.revision;
        if(!durableRevision||BigInt(durableRevision)>BigInt(projected.revision))return false;
        if(BigInt(durableRevision)<BigInt(projected.revision))suppressed++;
      } else if(committed.rows[0]?.revision!==projected.revision)return false;
      assert.equal(projected.writerFence,committed.rows[0].writer_fence);
      assert.equal(projected.routeId,ids.routes.routeA);
      assert.equal(projected.directionId,direction);
      assert.equal(projected.routeCompliance,'ON_ROUTE');
      assert.ok(projected.cell);
      return true;
    });
  }
  await fix(10.265,123.865);
  const messages=[];
  let adaptiveOptions={};
  if(process.env.PROXIMITY_USE_REDIS_INDEX==='yes'){
    const liveIndex=new LiveRouteIndex();
    subscriber=redis.duplicate();await subscriber.connect();
    hub=await loadLiveRouteIndex(redis,subscriber,liveIndex);
    expiryTimer=setInterval(()=>liveIndex.expire(),1000);
    adaptiveOptions={liveIndex,liveReady:hub.isReady};
  }
  gateway=createGateway({origins:new Set([apiBase,'https://127.0.0.1:18443']),authorize:async()=>null,
    readRevision:async()=>0,readScope:createScopeReader(apiBase),scopePollMs:process.env.PROXIMITY_USE_REDIS_INDEX==='yes'?8000:100,sessionMs:60000,...adaptiveOptions});
  gateway.listen(0,'127.0.0.1');await once(gateway,'listening');
  socket=new WebSocket('ws://127.0.0.1:'+gateway.address().port+'/api/ws',{origin:apiBase});
  socket.on('message',frame=>messages.push(JSON.parse(frame)));
  await once(socket,'open');
  const send=(type,payload)=>socket.send(JSON.stringify({type,...payload}));
  send('authenticate',{token:accessToken,scope:{kind:'route-direction',id:direction,center:{latitude:10.26,longitude:123.86}}});
  async function marker(version,tier,latitude) {
    return until('client receives centerVersion '+version+' '+tier,()=>{
      const f=messages.find(f=>f.type==='tracking-snapshot'&&f.centerVersion===version&&
        (tier===null?f.vehicles.length===0:f.vehicles.some(v=>v.jeepneyId===jeepney&&v.tier===tier&&v.position.latitude===latitude)));
      return f||false;
    });
  }
  await marker(0,'live',10.265);
  await delay(1000);
  await fix(10.2651,123.8651);
  await marker(0,'live',10.2651);
  send('update-center',{center:{latitude:10.232,longitude:123.8651}});
  await marker(1,'estimated',10.2651);
  await delay(1100);
  send('update-center',{center:{latitude:10.21,longitude:123.8651}});
  await marker(2,null);
  if(process.env.PROXIMITY_TEST_RESTART==='yes'){
    assert.ok(reducedCheckpoint);
    const before=JSON.parse(await redis.get(liveKey));
    const exited=once(worker,'exit');worker.kill('SIGTERM');await exited;
    await startWorker();
    await until('new writer fence restored from actual Traccar anchored history',async()=>{
      const raw=await redis.get(liveKey);if(!raw)return false;
      const row=JSON.parse(raw);
      return BigInt(row.writerFence)>BigInt(before.writerFence)&&row.position?.fixTime===before.position.fixTime;
    });
    await fix(10.26515,123.86515);
    console.log('PASS actual routine-tail Bridge restart with new writer fence and real Traccar history.');
  }

  for(const browserScript of [process.env.PROXIMITY_BROWSER_SCRIPT,process.env.PROXIMITY_DRIVER_BROWSER_SCRIPT].filter(Boolean)){
    socket?.terminate(); socket=undefined;
    const child=spawn(process.execPath,[resolve(browserScript)],{stdio:'inherit',env:{...process.env,
      PROXIMITY_API_PORT:String(new URL(apiBase).port),PROXIMITY_GATEWAY_PORT:String(gateway.address().port),
      PROXIMITY_FIXTURE_EMAIL:ids.accounts.commuter.email,PROXIMITY_FIXTURE_PASSWORD:password,
      PROXIMITY_ROUTE_ID:ids.routes.routeA,PROXIMITY_DIRECTION_ID:direction,PROXIMITY_JEEPNEY_ID:jeepney,
      PROXIMITY_NEAR_LAT:'10.265',PROXIMITY_NEAR_LON:'123.865'}});
    let done=false;
    const completed=once(child,'exit').then(([code])=>{done=true;return code;});
    let step=0;
    try {
      while(!done){
        await fix(10.2652+(step%5)*0.00005,123.8652+(step%5)*0.00005);step++;
        await Promise.race([completed,delay(7000)]);
      }
      assert.equal(await completed,0,'Real Ionic browser proximity smoke failed');
    } finally {
      if(!done)child.kill('SIGTERM');
    }
  }
  if(reducedCheckpoint){
    assert.ok(suppressed>0,'Expected real accepted positions without routine SQL checkpoint');
    console.log('PASS: real adaptive runtime checkpoint mode published '+suppressed+' observed hot revisions ahead of the durable checkpoint.');
  }
  console.log('PASS real Traccar → committed PostGIS (+ Redis/H3 shadow) → Fastify → actual WebSocket: fix changes, nearby live, distant estimated, >5km hidden.');
} finally {
  socket?.terminate();
  if(gateway)await new Promise(done=>gateway.close(done));
  if(worker&&workerExit===undefined){worker.kill('SIGTERM');await Promise.race([once(worker,'exit'),delay(5000)]);}
  clearInterval(expiryTimer);
  if(hub)await hub.close();
  if(subscriber?.isOpen)await subscriber.quit();
  if(redis.isOpen)await redis.quit();
  await app.close();await pool.end();
}
