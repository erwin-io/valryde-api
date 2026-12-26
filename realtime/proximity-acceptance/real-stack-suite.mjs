import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import net from 'node:net';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {roadAt,roadLength,destination,distance,directedFixtureBearing} from './scenarios.mjs';
const apiDir=resolve(process.env.VALRYDE_API_CHECKOUT),bridgeDir=resolve(process.env.VALRYDE_BRIDGE_CHECKOUT);
const apiRequire=createRequire(resolve(apiDir,'package.json')),wsRequire=createRequire(resolve(apiDir,'realtime/package.json'));
const bridgeRequire=createRequire(resolve(bridgeDir,'package.json'));
const pg=apiRequire('pg'),{WebSocket}=wsRequire('ws'),{createClient}=bridgeRequire('redis');
const load=path=>import(pathToFileURL(resolve(apiDir,path)));
const {buildApp}=await load('src/app.ts'),{loadConfig}=await load('src/config.ts');
const {seedDevelopmentFixtures}=await load('src/services/development-fixture-service.ts');
const {developmentFixtureManifest:ids}=await load('src/dev-fixtures/fixture-manifest.ts');
const {createRedisLiveReader}=await load('src/tracking/redis-live-reader.ts');
const {createGateway}=await load('realtime/gateway.mjs'),{createScopeReader}=await load('realtime/mobile-scope.mjs');
const {LiveRouteIndex,loadLiveRouteIndex}=await load('realtime/live-index.mjs');
assert.equal(process.env.CONFIRM_VALRYDE_PAIRED_SMOKE,'yes');
const databaseUrl=new URL(process.env.TEST_DATABASE_URL),redisUrl=new URL(process.env.TEST_REDIS_URL);
assert.equal(databaseUrl.hostname,'127.0.0.1');assert.equal(databaseUrl.pathname,'/valryde_test');assert.equal(databaseUrl.search,'');assert.equal(redisUrl.hostname,'127.0.0.1');
const deltaRequested=process.env.PROXIMITY_USE_DELTA==='yes';
const count=Number(process.env.PROXIMITY_LOAD_TRACKERS??'1000'), viewers=Number(process.env.PROXIMITY_LOAD_VIEWERS??'12');
const groups=Number(process.env.PROXIMITY_LOAD_ROUTE_GROUPS??'1'), batchSize=Number(process.env.PROXIMITY_LOAD_BATCH??'100');
assert(Number.isInteger(groups)&&groups>=1&&groups<=20);assert(Number.isInteger(batchSize)&&batchSize>=1&&batchSize<=100);
assert(Number.isInteger(count)&&count>=12&&count<=1000);assert(Number.isInteger(viewers)&&viewers>=1&&viewers<=50);
const pool=new pg.Pool({connectionString:databaseUrl.href,options:'-c search_path=dbo,public'});
const redis=createClient({url:redisUrl.href}),config=loadConfig({DATABASE_URL:databaseUrl.href,DATABASE_SCHEMA:'dbo',DATABASE_SSL:'false',NODE_ENV:'test',JWT_SECRET:randomBytes(48).toString('base64url')});
const app=await buildApp({config,logger:false,readLiveTracking:createRedisLiveReader(redis)});
const password='Smoke-'+randomBytes(18).toString('base64url')+'!';
const traccar='http://127.0.0.1:18082',providerEmail='full-suite@valryde.test',providerPassword=randomBytes(28).toString('base64url'),auth='Basic '+Buffer.from(providerEmail+':'+providerPassword).toString('base64');
const direction=ids.directions.routeAOutbound, scopeDirections=[direction];
const fixtureDirections=new Map();
const results={provenance:'disposable real Traccar, Bridge, PostGIS, Redis/H3, Fastify, native WS',checkpointMode:'adaptive',positionWindowMs:15,writeLanes:1,trackers:count,viewers,routeGroups:groups,batchSize,cases:[],load:null};
const sockets=new Set();let worker,gateway,hub,subscriber,expiryTimer,workerExit,apiBase,token,devices=[];
const now=()=>Date.now(),origin=roadAt(2000);
function failDescription(e){return String(e?.message??e).split('\n')[0];}
async function until(description,condition,ms=15000){
 const end=now()+ms;
 while(now()<end){if(workerExit!==undefined)throw Error('Bridge ended before '+description);const v=await condition();if(v)return v;await delay(50);}
 throw Error('timeout '+description);
}
const key=id=>'valryde:tracking:v1:vehicle:{'+id+'}:latest';
async function hot(d){const v=await redis.get(key(d.id));return v?JSON.parse(v):null;}
async function sendFix(d,position,opts={}){
 const fixTime=opts.fixTime??new Date().toISOString();
 const url=new URL('http://127.0.0.1:15055');
 for(const [k,v] of Object.entries({id:d.unique,timestamp:fixTime,valid:opts.valid??true,accuracy:opts.accuracy??8,lat:position.latitude,lon:position.longitude,speed:opts.speed??12,bearing:opts.heading??directedFixtureBearing(position,fixtureDirections.get(d.direction))}))url.searchParams.set(k,String(v));
 const reply=await fetch(url,{method:'POST'});assert.ok(reply.ok,'Traccar request '+reply.status);
 return fixTime;
}
async function fix(d,p,opts={}){
 const old=await hot(d),oldRev=BigInt(old?.revision??0);await sendFix(d,p,opts);
 return until('real hot fix '+d.id,async()=>{const h=await hot(d);return h&&BigInt(h.revision)>oldRev&&Math.abs(h.position.latitude-p.latitude)<1e-6&&Math.abs(h.position.longitude-p.longitude)<1e-6&&h;});
}
function client(center,scope=direction,port=gateway.address().port){
 const ws=new WebSocket('ws://127.0.0.1:'+port+'/api/ws',{origin:apiBase,handshakeTimeout:8000});
 const c={ws,frames:[],version:0,center,scope,closed:false,bytes:0,totalFrames:0,deltaFrames:0,snapshotFrames:0,deltaBytes:0,snapshotBytes:0,badScope:0,seen:new Map(),deliveries:[],rows:new Map(),sequence:null};sockets.add(ws);
 ws.on('message',raw=>{try{
   let f=JSON.parse(String(raw));if(f.type==='ready'){c.ready=true;return;}
   if(!['tracking-snapshot','tracking-delta'].includes(f.type))return;
   c.totalFrames++;c.bytes+=raw.length;
   if(f.centerVersion<c.version)return;
   assert.equal(f.centerVersion,c.version);assert.equal(f.scope.id,scope);
   if(f.type==='tracking-snapshot'){
     if(deltaRequested)assert.equal(f.delivery,'delta-v1','negotiated delivery must not silently fall back');
     c.snapshotFrames++;c.snapshotBytes+=raw.length;
     if(f.delivery==='delta-v1'){assert.equal(f.sequence,0);c.sequence=0;}else c.sequence=null;
     c.rows=new Map(f.vehicles.map(v=>[v.jeepneyId,v]));
   }else{
     assert.notEqual(c.sequence,null,'delta requires valid negotiated baseline');
     c.deltaFrames++;c.deltaBytes+=raw.length;
     assert.equal(f.sequence,c.sequence+1);c.sequence=f.sequence;
     for(const id of f.removedVehicleIds)assert(c.rows.delete(id),'unknown removal');
     for(const row of f.positions)c.rows.set(row.jeepneyId,row);
     f={...f,type:'tracking-snapshot',vehicles:[...c.rows.values()]};
   }
   if(f.vehicles.some(v=>v.directionId!==scope))c.badScope++;
   c.frames.push(f);if(c.frames.length>12)c.frames.shift();
   for(const row of f.vehicles){const time=Date.parse(row.position?.fixTime);if(row.tier==='live'&&Number.isFinite(time)&&time>(c.seen.get(row.jeepneyId)??-Infinity)){c.seen.set(row.jeepneyId,time);c.deliveries.push({fix:time,delay:now()-time});if(c.deliveries.length>20000)c.deliveries.shift();}}
 }catch(e){c.protocolError=failDescription(e);ws.terminate();}});
 ws.on('close',(code,reason)=>{c.closed=true;c.closeCode=code;c.closeReason=String(reason);sockets.delete(ws);});ws.on('error',()=>{});
 c.open=async()=>{if(ws.readyState===WebSocket.CONNECTING)await once(ws,'open');assert.equal(ws.readyState,WebSocket.OPEN,'socket open');ws.send(JSON.stringify({type:'authenticate',token,scope:{kind:'route-direction',id:scope,center},...(process.env.PROXIMITY_USE_DELTA==='yes'?{capabilities:['tracking-delta-v1']}:{})}));await until('auth ready',()=>{if(c.closed)throw Error('socket closed '+c.closeCode+' '+c.closeReason);return c.ready||false;});};
 c.move=async(next,delayMs=1100)=>{await delay(delayMs);c.version++;c.center=next;c.sequence=null;c.rows.clear();ws.send(JSON.stringify({type:'update-center',center:next}));};
 c.close=()=>ws.terminate();
 c.expect=async(d,tier,position)=>until('tier '+tier+' version '+c.version,()=>{
  if(c.closed)throw Error('socket closed '+c.closeCode+' '+(c.protocolError??''));assert.equal(c.badScope,0,'scope data leak');
  const f=c.frames.at(-1);if(!f||f.centerVersion!==c.version)return false;
  const v=f.vehicles.find(v=>v.jeepneyId===d.id);
  if(tier===null)return !v?f:false;
  return v&&v.tier===tier&&(!position||distance(v.position,position)<2)&&v;
 });
 return c;
}
// Real loopback TCP delay relay; does not inspect/modify auth frames or bypass API limits.
async function networkRelay(delayMs) {
 const pairs=new Set(),timeouts=new Set();
 const server=net.createServer(peer=>{
  const upstream=net.connect(gateway.address().port,'127.0.0.1');pairs.add(peer);pairs.add(upstream);
  const forward=(from,to)=>from.on('data',chunk=>{
   if(timeouts.size>2000){from.destroy();to.destroy();return;}
   const timer=setTimeout(()=>{timeouts.delete(timer);if(!to.destroyed)to.write(chunk);},delayMs);
   timeouts.add(timer);
  });
  forward(peer,upstream);forward(upstream,peer);
  for(const [a,b] of [[peer,upstream],[upstream,peer]]){
   a.on('error',()=>b.destroy());a.on('close',()=>{pairs.delete(a);b.destroy();});
  }
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 return {port:server.address().port,drop(){for(const p of pairs)p.destroy();},async close(){for(const t of timeouts)clearTimeout(t);for(const p of pairs)p.destroy();await new Promise(done=>server.close(done));}};
}
async function named(name,fn){
 if(process.env.PROXIMITY_CASE_FILTER&&!process.env.PROXIMITY_CASE_FILTER.split(',').some(prefix=>name.startsWith(prefix)))return;
 const started=now();
 try{await fn();results.cases.push({name,result:'PASS',durationMs:now()-started});console.log('PASS '+name);}
 catch(e){results.cases.push({name,result:'FAIL',reason:failDescription(e),durationMs:now()-started});console.log('FAIL '+name+': '+failDescription(e));}
}
async function scoped(d,p,run){
 await fix(d,p);const c=client(p);try{await c.open();await c.expect(d,'live',p);await run(c);}finally{c.close();}
}
async function seedLoadScopes(geometry){
 for(let i=1;i<groups;i++){
  const rid=randomUUID(),id=randomUUID();
  await pool.query("INSERT INTO transit_routes(id,route_code,public_name,route_color_hex,status) VALUES($1,$2,$3,'#006644','ACTIVE')",[rid,'SIM-'+i,'Synthetic load scope '+i]);
  await pool.query("INSERT INTO route_directions(id,route_id,direction_label,origin_name,destination_name,geometry,corridor_m,status) VALUES($1,$2,'Load outbound','Parkmall','Urgello',ST_SetSRID(ST_GeomFromGeoJSON($3),4326),100,'ACTIVE')",[id,rid,geometry]);
  scopeDirections.push(id);
 }
}
async function seedFleet(n){
 const cn=await pool.connect();try{await cn.query('BEGIN');
 await cn.query(`CREATE TEMP TABLE full_fleet AS SELECT s n,gen_random_uuid() jid,gen_random_uuid() aid,gen_random_uuid() rid,gen_random_uuid() did,gen_random_uuid() mid,gen_random_uuid() bid FROM generate_series(1,$1::int) s`,[n]);
 await cn.query(`INSERT INTO jeepneys(id,operator_id,created_by_user_id,plate_no,color_hex,status,approved_at) SELECT jid,$1,$2,'FULL-'||n,'#006644','ACTIVE',now() FROM full_fleet`,[ids.operators.operatorA,ids.accounts.operatorA.id]);
 await cn.query(`ALTER TABLE full_fleet ADD COLUMN intended_direction_id uuid`);
 await cn.query(`UPDATE full_fleet SET intended_direction_id=CASE WHEN n=$2::int-1 THEN $3::uuid WHEN n=$2::int THEN $4::uuid ELSE COALESCE(($5::uuid[])[(n%$6::int)+1],$1::uuid) END`,[direction,n,ids.directions.routeAInbound,ids.directions.routeBOutbound,scopeDirections,groups]);
 await cn.query(`INSERT INTO vehicle_route_assignments(id,jeepney_id,route_id,assigned_by_user_id) SELECT f.rid,f.jid,d.route_id,$1 FROM full_fleet f JOIN route_directions d ON d.id=f.intended_direction_id`,[ids.accounts.operatorA.id]);
 await cn.query(`INSERT INTO vehicle_applications(id,jeepney_id,submitted_by_user_id,status,reviewed_by_user_id,reviewed_at) SELECT aid,jid,$1,'APPROVED',$2,now() FROM full_fleet`,[ids.accounts.operatorA.id,ids.accounts.admin.id]);
 await cn.query(`INSERT INTO gps_setup_requests(id,vehicle_application_id,jeepney_id,requested_by_user_id,status,verification_status,installed_at,verification_checks,verified_by_user_id,verified_at) SELECT bid,aid,jid,$1,'INSTALLED','VERIFIED',now(),'{"powerOk":true,"simOk":true,"serverOk":true,"gpsFixOk":true}'::jsonb,$2,now() FROM full_fleet`,[ids.accounts.operatorA.id,ids.accounts.admin.id]);
 await cn.query(`INSERT INTO gps_devices(id,imei,serial_number,status) SELECT did,'870'||lpad(n::text,12,'0'),'FULL-GPS-'||n,'ACTIVE' FROM full_fleet`);
 await cn.query(`INSERT INTO traccar_device_mappings(id,gps_setup_request_id,gps_device_id,jeepney_id,traccar_unique_id,mapped_by_user_id) SELECT mid,bid,did,jid,'full-suite-traccar-'||n,$1 FROM full_fleet`,[ids.accounts.admin.id]);
 const all=await cn.query("SELECT f.jid id,'full-suite-traccar-'||f.n AS unique,f.n,f.intended_direction_id direction FROM full_fleet f ORDER BY f.n");await cn.query('COMMIT');return all.rows;
 }catch(e){await cn.query('ROLLBACK');throw e;}finally{cn.release();}
}
try{
 assert.equal((await pool.query('SELECT count(*)::int AS users FROM users')).rows[0].users,0);
 await redis.connect();
 await seedDevelopmentFixtures(pool,{environment:'development',expectedDatabase:'valryde_test',schema:'dbo',confirmation:'SEED_VALRYDE_DEVELOPMENT_FIXTURES',password});
 const route=JSON.parse(await readFile(new URL('../../scripts/fixtures/cebu-01k-parkmall-urgello.geojson',import.meta.url),'utf8'));
 const geometry=JSON.stringify(route.type==='Feature'?route.geometry:route);
 await pool.query("UPDATE route_directions SET geometry=ST_SetSRID(ST_GeomFromGeoJSON($1),4326),corridor_m=100 WHERE id=$2",[geometry,direction]);
 await pool.query(await readFile(resolve(apiDir,'db/grants/tracking_bridge_role.sql'),'utf8'));
 const writerPassword=randomBytes(32).toString('hex');
 await pool.query(`CREATE ROLE valryde_proximity_writer LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${writerPassword}'; GRANT valryde_tracking_bridge TO valryde_proximity_writer`);
 const writerUrl=new URL(databaseUrl);writerUrl.username='valryde_proximity_writer';writerUrl.password=writerPassword;
 const mapping=await pool.query('SELECT traccar_unique_id FROM traccar_device_mappings WHERE id=$1',[ids.deviceMapping]);
 const first={id:ids.jeepneys.activeA,unique:mapping.rows[0].traccar_unique_id,direction};
 await seedLoadScopes(geometry);
 for(const row of (await pool.query("SELECT id,ST_AsGeoJSON(geometry)::jsonb AS geometry FROM route_directions WHERE status='ACTIVE'")).rows)fixtureDirections.set(row.id,row.geometry.coordinates);
 devices=[first,...await seedFleet(count+1)];
 const other=devices.at(-1),reverse=devices.at(-2),routeFleet=devices.slice(0,-2);
 let res=await fetch(traccar+'/api/users',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Synthetic full-suite',email:providerEmail,password:providerPassword})});assert.ok(res.ok,'register test user '+res.status);
 for(let i=0;i<devices.length;i+=25){
   await Promise.all(devices.slice(i,i+25).map(async d=>{const r=await fetch(traccar+'/api/devices',{method:'POST',headers:{authorization:auth,'content-type':'application/json'},body:JSON.stringify({name:'Synthetic '+d.unique,uniqueId:d.unique})});assert.ok(r.ok,'Traccar register '+r.status);}));
 }
 console.log('Registered '+devices.length+' actual synthetic Traccar mappings');
 worker=spawn(process.execPath,[resolve(bridgeDir,'src/bridge.js')],{cwd:bridgeDir,stdio:'ignore',env:{NODE_ENV:'test',TRACCAR_BASE_URL:traccar,TRACCAR_EMAIL:providerEmail,TRACCAR_PASSWORD:providerPassword,VALRYDE_DATABASE_URL:writerUrl.href,DATABASE_SCHEMA:'dbo',DATABASE_SSL:'false',BRIDGE_HEALTH_PORT:'0',BRIDGE_POSITION_WINDOW_MS:'15',BRIDGE_WRITE_LANES:'1',BRIDGE_REDIS_URL:redisUrl.href,BRIDGE_CHECKPOINT_MODE:'adaptive'}});
 worker.on('exit',code=>workerExit=code??-1);
 await until('bridge lease',async()=>(await pool.query("SELECT 1 FROM tracking_bridge_leases WHERE deployment_key='primary' AND phase='RUNNING' AND expires_at>clock_timestamp()")).rowCount===1,30000);
 apiBase=await app.listen({host:'127.0.0.1',port:0});res=await fetch(apiBase+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:ids.accounts.commuter.email,password})});assert.equal(res.status,200);({accessToken:token}=await res.json());
 const index=new LiveRouteIndex();subscriber=redis.duplicate();await subscriber.connect();hub=await loadLiveRouteIndex(redis,subscriber,index);expiryTimer=setInterval(()=>index.expire(),1000);
 gateway=createGateway({origins:new Set([apiBase]),authorize:async()=>null,readRevision:async()=>0,readScope:createScopeReader(apiBase),scopePollMs:8000,sessionMs:180000,mobileLimit:Math.max(4,viewers),clientLimit:100,scopeConcurrency:8,liveIndex:index,liveReady:hub.isReady});
 gateway.listen(0,'127.0.0.1');await once(gateway,'listening');
 const d=first;
 await named('01 actual stationary vehicle/rider',()=>scoped(d,origin,async c=>{await fix(d,origin,{speed:0});await c.expect(d,'live',origin);}));
 await named('02 actual enter 2500m boundary',()=>scoped(d,origin,async c=>{await c.move(destination(origin,3100));await c.expect(d,'estimated');await c.move(destination(origin,2501));await c.expect(d,'estimated');await c.move(destination(origin,2499));await c.expect(d,'live');}));
 await named('03 actual hysteresis exit 3000m',()=>scoped(d,origin,async c=>{await c.move(destination(origin,2999));await c.expect(d,'live');await c.move(destination(origin,3001));await c.expect(d,'estimated');await c.move(destination(origin,2750));await c.expect(d,'estimated');}));
 await named('04 actual far tier 5000m',()=>scoped(d,origin,async c=>{await c.move(destination(origin,4999));await c.expect(d,'estimated');await c.move(destination(origin,5001));await c.expect(d,null);}));
 await named('05 actual moving commuter',()=>scoped(d,origin,async c=>{await c.move(destination(origin,2520,15));await c.expect(d,'live');await c.move(destination(origin,3300,15));await c.expect(d,'estimated');await c.move(destination(origin,2490,15));await c.expect(d,'live');}));
 await named('06 actual rider on-board',()=>scoped(d,roadAt(150),async c=>{await fix(d,roadAt(220));await c.move(roadAt(220));await c.expect(d,'live',roadAt(220));}));
 await named('07 actual approach/pass/recede',()=>scoped(d,roadAt(1100),async c=>{await c.move(roadAt(1200));await fix(d,roadAt(1200));await c.expect(d,'live',roadAt(1200));await fix(d,roadAt(1400));await c.expect(d,'live',roadAt(1400));}));
 await named('08 actual stop/congestion/resume',()=>scoped(d,roadAt(850),async c=>{await fix(d,roadAt(850),{speed:0});await fix(d,roadAt(865),{speed:5});await c.expect(d,'live',roadAt(865));}));
 await named('09 actual route turn and heading',()=>scoped(d,roadAt(1400),async c=>{const heading=directedFixtureBearing(roadAt(1450));await fix(d,roadAt(1450),{speed:10,heading});const row=await c.expect(d,'live',roadAt(1450));assert(Math.abs(row.position.heading-heading)<0.1);}));
 await named('10 actual wrong route isolation',async()=>{const p=(await pool.query('SELECT ST_Y(ST_StartPoint(geometry)) lat,ST_X(ST_StartPoint(geometry)) lon FROM route_directions WHERE id=$1',[ids.directions.routeBOutbound])).rows[0];const observed=await fix(other,{latitude:p.lat,longitude:p.lon});assert.equal(observed.directionId,other.direction);assert.equal(observed.routeId,ids.routes.routeB);await scoped(d,origin,c=>c.expect(other,null));});
 await named('11 actual opposite direction isolation',async()=>{const p=(await pool.query('SELECT ST_Y(ST_StartPoint(geometry)) lat,ST_X(ST_StartPoint(geometry)) lon FROM route_directions WHERE id=$1',[ids.directions.routeAInbound])).rows[0];const observed=await fix(reverse,{latitude:p.lat,longitude:p.lon});assert.equal(observed.directionId,reverse.direction);assert.equal(observed.routeId,ids.routes.routeA);await scoped(d,origin,c=>c.expect(reverse,null));});
 await named('12 actual route deviation removes commuter visibility',()=>scoped(d,origin,async c=>{const off=destination(origin,1200,50);for(let i=0;i<3;i++){await delay(1100);await fix(d,off);}await c.expect(d,null);for(let i=0;i<2;i++){await delay(1100);await fix(d,origin);}await c.expect(d,'live',origin);}));
 await named('13 actual stale feed cut-off and recovery',()=>scoped(d,origin,async c=>{await delay(31500);await c.expect(d,null);await fix(d,origin);await c.expect(d,'live',origin);}));
 await named('14 actual missing GPS feed expiry',()=>scoped(d,origin,async c=>{const last=await hot(d);assert(last);await delay(31500);await c.expect(d,null);}));
 await named('15 actual GPS boundary jitter',()=>scoped(d,origin,async c=>{await c.move(destination(origin,2490));await c.expect(d,'live');await c.move(destination(origin,2510));await c.expect(d,'live');await c.move(destination(origin,2485));await c.expect(d,'live');}));
 await named('16 actual out-of-order fix never replaces latest',()=>scoped(d,origin,async c=>{const old=await hot(d);await sendFix(d,roadAt(2600),{fixTime:new Date(Date.parse(old.position.fixTime)-10000).toISOString()});await delay(1200);const h=await hot(d);assert(h&&distance(h.position,origin)<2);await c.expect(d,'live',origin);}));
 await named('17 actual invalid coordinates never reach viewer',()=>scoped(d,origin,async c=>{await sendFix(d,{latitude:95,longitude:origin.longitude},{valid:false}).catch(()=>{});await delay(1200);const f=c.frames.at(-1);assert(!f.vehicles.some(v=>Math.abs(v.position.latitude)>90));assert(!f.vehicles.some(v=>v.jeepneyId===d.id&&distance(v.position,origin)>2));}));
 await named('18 actual delayed and duplicate device messages',()=>scoped(d,origin,async c=>{await delay(250);const p=roadAt(2100),t=await sendFix(d,p);await sendFix(d,p,{fixTime:t});await c.expect(d,'live',p);}));
 await named('19 actual WebSocket disconnect/reconnect',()=>scoped(d,origin,async c=>{c.close();await fix(d,roadAt(2200));const n=client(roadAt(2200));try{await n.open();await n.expect(d,'live',roadAt(2200));}finally{n.close();}}));
 await named('20 actual missed frame then reconnect snapshot',()=>scoped(d,origin,async c=>{await fix(d,roadAt(2300));c.frames.length=0;c.close();const n=client(destination(roadAt(2300),5500));try{await n.open();await n.expect(d,null);}finally{n.close();}}));
 await named('21 actual dense route fleet',async()=>{const subset=routeFleet.slice(0,Math.min(50,routeFleet.length));await Promise.all(subset.map((v,i)=>fix(v,roadAt(1500+i*20))));const c=client(origin);try{await c.open();for(const v of subset)await c.expect(v,'live');}finally{c.close();}});
 await named('22 actual combined disconnect, delayed fix and move',()=>scoped(d,origin,async c=>{c.close();await delay(400);await fix(d,roadAt(2300));const n=client(destination(roadAt(2300),3400));try{await n.open();await n.expect(d,'estimated');}finally{n.close();}}));
 await named('24 actual WebSocket network latency via delayed TCP relay',async()=>{
   await fix(d,origin);const relay=await networkRelay(250);const c=client(origin,direction,relay.port);
   try{const started=now();await c.open();assert(now()-started>=450,'real TCP delay applied');await c.expect(d,'live',origin);const p=roadAt(2150);await fix(d,p);await c.expect(d,'live',p);}
   finally{c.close();await relay.close();}
 });
 await named('25 actual network partition + authorized snapshot recovery',async()=>{
   await fix(d,origin);const relay=await networkRelay(150);const c=client(origin,direction,relay.port);
   try{await c.open();await c.expect(d,'live');relay.drop();await until('TCP partition closes connection',()=>c.closed);
     const p=roadAt(2250);await fix(d,p);const retry=client(p,direction,relay.port);try{await retry.open();await retry.expect(d,'live',p);}finally{retry.close();}
   }finally{c.close();await relay.close();}
 });
 if(deltaRequested)await named('28 actual negotiated delta measured position, expiry removal and return',()=>scoped(d,origin,async c=>{
   const p=roadAt(2420),before=c.deltaFrames;await fix(d,p);await c.expect(d,'live',p);
   await until('negotiated measured position delta',()=>c.deltaFrames>before&&c.rows.get(d.id)&&distance(c.rows.get(d.id).position,p)<2);
   const seq=c.sequence;await delay(31500);await c.expect(d,null);assert(c.sequence>seq,'expiry removal advances delta sequence');
   const removedSeq=c.sequence;await fix(d,origin);await c.expect(d,'live',origin);assert(c.sequence>removedSeq,'return advances delta sequence');
 }));
 if(Number(process.env.PROXIMITY_TRACCAR_STATUS_TIMEOUT??600)<=20)await named('26 actual Traccar HTTP no-report unknown status and recovery',()=>scoped(d,origin,async c=>{
   await until('Traccar device reports unknown due to no telemetry',async()=>{const r=await fetch(traccar+'/api/devices',{headers:{authorization:auth}});assert.ok(r.ok);const list=await r.json();return list.some(x=>x.uniqueId===d.unique&&x.status==='unknown');},90000);
   await c.expect(d,null);await fix(d,origin);await c.expect(d,'live',origin);
 }));
 await named('27 bounded real multi-gateway viewer capacity ramp',async()=>{
  assert(groups>=2,'Use representative multiple route scopes for ramp');
  const fleet=routeFleet,workers=[],clients=[],stages=[],basePositions=Object.fromEntries(fleet.map((v,i)=>[v.id,200+(i%300)*20]));
  results.scaling={gateways:2,perGatewayLimit:12,apiRateLimitUnchanged:true,requestedWaveRate:100,delta:process.env.PROXIMITY_USE_DELTA==='yes',stages};
  async function startWorker(){
    const p=spawn(process.execPath,[new URL('./gateway-load-worker.mjs',import.meta.url).pathname],{stdio:['ignore','ignore','inherit','ipc'],env:{...process.env,PROXIMITY_GATEWAY_AUTH_BASE:apiBase}});
    const info=await new Promise((resolve,reject)=>{const t=setTimeout(()=>reject(Error('gateway worker startup timeout')),10000);p.once('exit',code=>reject(Error('gateway worker exited '+code)));p.on('message',m=>{if(m?.type==='ready'){clearTimeout(t);resolve(m);}});});
    workers.push({p,port:info.port,pid:info.pid});
  }
  async function stats(){return Promise.all(workers.map(w=>new Promise((resolve,reject)=>{
    const id=randomUUID(),l=m=>{if(m?.type==='stats'&&m.id===id){clearTimeout(t);w.p.off('message',l);resolve({pid:w.pid,...m.stats});}};
    const t=setTimeout(()=>{w.p.off('message',l);reject(Error('stats timeout'));},5000);w.p.on('message',l);w.p.send({type:'stats',id});
  })));}
  let number=0;
  async function wave(){
    const started=now(),positions=Object.fromEntries(fleet.map(v=>[v.id,roadAt(basePositions[v.id]+number*3)]));number++;
    let sent=0;
    for(let i=0;i<fleet.length;i+=10){const batch=fleet.slice(i,i+10);await Promise.all(batch.map(async v=>{await sendFix(v,positions[v.id]);sent++;}));const slack=started+(i+batch.length)*10-now();if(slack>0)await delay(slack);}
    const sendMs=now()-started;let accepted=0;
    await until('ramp wave all hot fixes',async()=>{const rows=await redis.mGet(fleet.map(v=>key(v.id)));accepted=rows.filter((row,i)=>{if(!row)return false;const v=JSON.parse(row);return distance(v.position,positions[fleet[i].id])<2&&Date.parse(v.position.fixTime)>=started-1000;}).length;return accepted===fleet.length;},30000);
    const metrics={wave:number,sent,accepted,rate:Math.round(sent/(sendMs/1000)*10)/10,ingestMs:now()-started};console.log('RAMP WAVE '+JSON.stringify(metrics));return metrics;
  }
  try{
    await startWorker();await startWorker();await wave();
    for(const [target,rounds] of [[4,2],[12,3],[24,4]]){
      const started=now(),before=clients.map(c=>({bytes:c.bytes,frames:c.totalFrames,deltaFrames:c.deltaFrames,deltaBytes:c.deltaBytes})),httpBefore=await stats(),add=[];
      while(clients.length<target){const i=clients.length,c=client(roadAt(1000+(i%5)*500),scopeDirections[i%groups],workers[i%2].port);clients.push(c);add.push(c);}
      const admissions=await Promise.allSettled(add.map(c=>c.open()));
      const stage={target,admittedAtStart:clients.filter(c=>c.ready&&!c.closed).length,admissionErrors:admissions.filter(v=>v.status==='rejected').map(v=>failDescription(v.reason)),waves:[]};stages.push(stage);
      for(let i=0;i<rounds;i++){stage.waves.push(await wave());if(clients.some(c=>c.closed||c.badScope))break;}
      const latency=clients.flatMap(c=>c.deliveries.filter(v=>v.fix>=started).map(v=>v.delay)).sort((a,b)=>a-b);
      stage.durationMs=now()-started;stage.remaining=clients.filter(c=>c.ready&&!c.closed).length;
      stage.closes=clients.filter(c=>c.closed).map(c=>({code:c.closeCode,reason:c.closeReason,protocolError:c.protocolError}));stage.scopeViolations=clients.reduce((sum,c)=>sum+c.badScope,0);
      stage.payloadBytes=clients.reduce((sum,c,i)=>sum+c.bytes-(before[i]?.bytes??0),0);stage.frames=clients.reduce((sum,c,i)=>sum+c.totalFrames-(before[i]?.frames??0),0);stage.deltaFrames=clients.reduce((sum,c,i)=>sum+c.deltaFrames-(before[i]?.deltaFrames??0),0);stage.deltaBytes=clients.reduce((sum,c,i)=>sum+c.deltaBytes-(before[i]?.deltaBytes??0),0);
      stage.uniqueLiveObservations=latency.length;stage.fixToObservedFrameP95Ms=latency.length?latency[Math.min(latency.length-1,Math.floor(latency.length*.95))]:null;
      const after=await stats();stage.gatewayHttp=after.map((v,i)=>({pid:v.pid,requests:v.requests-httpBefore[i].requests,status429:(v.statuses[429]??0)-(httpBefore[i].statuses[429]??0),statuses:v.statuses}));
      console.log('RAMP STAGE '+JSON.stringify(stage));assert.equal(stage.scopeViolations,0,'scope isolation under ramp');
      if(stage.remaining<target||stage.admittedAtStart<target||!stage.uniqueLiveObservations||stage.gatewayHttp.some(g=>g.status429>0)){results.scaling.firstLimitedStage=target;break;}
      results.scaling.highestVerifiedViewers=target;
    }
    assert(results.scaling.highestVerifiedViewers>=4,'at least one bounded pilot stage must pass');
  }finally{
    for(const c of clients)c.close();
    for(const w of workers){w.p.send({type:'stop'});await Promise.race([once(w.p,'exit'),delay(5000)]);if(w.p.exitCode===null)w.p.kill();}
  }
 });
 // Real Traccar ingress, actual Bridge and Redis; rate is paced and measured, never offloaded to mocks.
 await named('23 actual tracker-scale burst + viewer fan-out',async()=>{
  const fleet=routeFleet;
  const waves=Number(process.env.PROXIMITY_LOAD_WAVES??'3');assert(Number.isInteger(waves)&&waves>=1&&waves<=6);
  const clients=[];const waveResults=[];
  results.load={waves:waveResults,clientsRequested:viewers,clientAdmission:null};
  try{
   for(let wave=0;wave<waves;wave++){
    const positions=Object.fromEntries(fleet.map((v,i)=>[v.id,roadAt(200+(i%300)*20+wave*5)]));
    const started=now(),times=[];let sent=0;
    for(let i=0;i<fleet.length;i+=batchSize){
     const batch=fleet.slice(i,i+batchSize),batchStart=now();
     await Promise.all(batch.map(async v=>{const t=now();await sendFix(v,positions[v.id]);times.push(now()-t);sent++;}));
     const left=batchSize*10-(now()-batchStart);if(left>0)await delay(left);
    }
    const sentMs=now()-started;
    let matched=0;
    try{
     await until('all actual wave fixes reflected in Redis',async()=>{
       const values=await redis.mGet(fleet.map(v=>key(v.id)));
       matched=values.map(v=>v&&JSON.parse(v)).filter((v,i)=>v&&distance(v.position,positions[fleet[i].id])<2&&Date.parse(v.position.fixTime)>=started-1000).length;
       return matched===fleet.length;
     },30000);
    }finally{
     times.sort((a,b)=>a-b);
     waveResults.push({wave:wave+1,sent,fresh:matched,sendWindowMs:sentMs,actualRatePerSecond:Math.round(sent/(sentMs/1000)*10)/10,traccarHttpP95Ms:times[Math.floor(times.length*.95)],totalIngestAndRedisMs:now()-started});
     console.log('LOAD WAVE '+JSON.stringify(waveResults.at(-1)));
    }
    if(wave===0){
      if(count===1000&&groups===1){
        // Route-level entitlement includes the auxiliary reverse control even
        // when it has no current fix. Prove the intentional 1000-row cap rather
        // than accidentally asking the extreme load test to authorize 1001.
        // Keep every one of the 1000 moving tracker fixtures and all viewers.
        const routeRows=await pool.query(`SELECT count(*)::int AS total FROM vehicle_route_assignments a
          JOIN vehicle_latest_states s ON s.jeepney_id=a.jeepney_id
          JOIN route_directions d ON d.route_id=a.route_id AND d.id=$1
          WHERE a.active_to IS NULL`,[direction]);
        assert.equal(routeRows.rows[0].total,1001,'exact over-cap canonical route fixture');
        const scopeUrl=apiBase+'/api/tracking/route-directions/'+direction+'/vehicles';
        const headers={authorization:'Bearer '+token};
        const over=await fetch(scopeUrl,{headers});
        assert.equal(over.status,422,'route authorization fails closed above the existing 1000-vehicle cap');
        const overBody=await over.json();
        assert.equal(overBody.error?.code,'VALIDATION_ERROR');
        const denied=client(origin);
        try{
          await assert.rejects(denied.open(),/socket closed 1013/);
          assert.equal(denied.closeCode,1013);
        }finally{denied.close();}
        // Retire ONLY the nonmoving reverse-direction negative control from
        // this extreme scope after proving denial. The reverse device remains
        // registered; all 1000 moving IDs and the requested 12 viewers remain.
        assert(!fleet.some(v=>v.id===reverse.id));
        const cn=await pool.connect();
        try{
          await cn.query('BEGIN');
          await cn.query('SELECT pg_advisory_xact_lock(2,hashtext(d.route_id::text)) FROM route_directions d WHERE d.id=$1',[direction]);
          await cn.query("SELECT pg_advisory_xact_lock(hashtextextended('valryde:tracking-context:'||$1::uuid::text,0))",[reverse.id]);
          const retired=await cn.query('UPDATE vehicle_route_assignments SET active_to=clock_timestamp() WHERE jeepney_id=$1 AND active_to IS NULL',[reverse.id]);
          assert.equal(retired.rowCount,1);
          await cn.query('UPDATE jeepneys SET tracking_context_version=tracking_context_version+1,tracking_context_changed_at=clock_timestamp() WHERE id=$1',[reverse.id]);
          await cn.query('COMMIT');
        }catch(error){await cn.query('ROLLBACK');throw error;}finally{cn.release();}
        const cappedRows=await pool.query(`SELECT count(*)::int AS total FROM vehicle_route_assignments a
          JOIN vehicle_latest_states s ON s.jeepney_id=a.jeepney_id
          JOIN route_directions d ON d.route_id=a.route_id AND d.id=$1
          WHERE a.active_to IS NULL`,[direction]);
        assert.equal(cappedRows.rows[0].total,1000,'exact at-cap canonical route fixture');
        const capped=await fetch(scopeUrl,{headers});
        assert.equal(capped.status,200,'existing cap accepts 1000 entitlements');
        const cappedSnapshot=await capped.json();
        assert(cappedSnapshot.vehicles.length>0,'at-cap live snapshot nonempty');
        results.load.routeCapBoundary={overEntitlements:1001,overStatus:over.status,overSocketClose:denied.closeCode,
          atEntitlements:1000,atStatus:capped.status,atLiveRows:cappedSnapshot.vehicles.length,
          movingTrackersRetained:fleet.length,viewersRequested:viewers};
        console.log('ROUTE CAP BOUNDARY '+JSON.stringify(results.load.routeCapBoundary));
      }
      for(let i=0;i<viewers;i++)clients.push(client(roadAt(1000+(i%5)*500),scopeDirections[i%groups]));
      const outcomes=await Promise.allSettled(clients.map(c=>c.open()));
      const admitted=clients.filter((c,i)=>outcomes[i].status==='fulfilled'&&!c.closed);
      const markerCounts=await Promise.allSettled(admitted.map(c=>until('nonempty real scoped route snapshot',()=>{const f=c.frames.at(-1);return f&&f.vehicles.length?f.vehicles.length:false;})));
      results.load.clientAdmission={admitted:admitted.length,requested:viewers,failures:outcomes.filter(v=>v.status==='rejected').map(v=>failDescription(v.reason)),markers:markerCounts.map(v=>v.status==='fulfilled'?v.value:failDescription(v.reason))};
      console.log('LOAD VIEWERS '+JSON.stringify(results.load.clientAdmission));
      assert.equal(admitted.length,viewers,'all configured pilot viewers admitted');
      assert(markerCounts.every(v=>v.status==='fulfilled'&&v.value<=Math.ceil(count/groups)),'each admitted viewer receives only its actual scoped population');
    }else{
      const viewerMetrics=clients.map(c=>({closed:c.closed,code:c.closeCode,reason:c.closeReason,bytes:c.bytes,frames:c.totalFrames,deltaFrames:c.deltaFrames,snapshotFrames:c.snapshotFrames,deltaBytes:c.deltaBytes,snapshotBytes:c.snapshotBytes}));waveResults.at(-1).viewers=viewerMetrics;console.log('VIEWER METRICS '+JSON.stringify(viewerMetrics));
      assert(clients.every(c=>!c.closed),'all viewers remain connected while hot telemetry waves flow');
      const delivery=await Promise.all(clients.map(c=>until('viewer receives live fix in actual load wave',()=>{const f=c.frames.at(-1);return f?.vehicles.some(v=>v.tier==='live'&&Date.parse(v.position.fixTime)>=started)&&c.totalFrames;},20000)));
      waveResults.at(-1).viewerFrameCounts=delivery;console.log('LOAD DELIVERY '+JSON.stringify({wave:wave+1,delivery}));
    }
   }
  }finally{for(const c of clients)c.close();}

 });
}finally{
 await writeFile(process.env.PROXIMITY_RESULTS??'/tmp/valryde-proximity-full-stack-results.json',JSON.stringify(results,null,2));
 for(const ws of sockets)ws.terminate();
 if(gateway)await new Promise(done=>gateway.close(done));
 if(worker&&workerExit===undefined){worker.kill('SIGTERM');await Promise.race([once(worker,'exit'),delay(5000)]);}
 clearInterval(expiryTimer);if(hub)await hub.close();if(subscriber?.isOpen)await subscriber.quit();if(redis.isOpen)await redis.quit();await app.close();await pool.end();
}
if(results.cases.some(c=>c.result==='FAIL'))process.exitCode=1;
