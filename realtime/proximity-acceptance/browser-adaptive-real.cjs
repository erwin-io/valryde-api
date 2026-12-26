// Run only inside the same disposable-cloud shell as real Fastify and gateway.
// Uses fixture sign-in solely to establish a real authorized session, not login simulation.
const { chromium } = require('playwright');
const { createServer } = require('node:https');
const http = require('node:http');
const net = require('node:net');
const { readFile, stat, mkdtemp, rm } = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
const { resolve, extname, join } = require('node:path');
const { tmpdir } = require('node:os');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const types={'.mjs':'application/javascript','.js':'application/javascript','.html':'text/html','.css':'text/css','.json':'application/json','.png':'image/png','.svg':'image/svg+xml','.woff2':'font/woff2'};
const env=process.env;
const origin='https://127.0.0.1:18443';
function port(name){const p=Number(env[name]);assert(Number.isInteger(p)&&p>1024&&p<65536,name);return p;}
function proxy(req,res,target,originHeader){
 const request=http.request({hostname:'127.0.0.1',port:target,path:req.url,method:req.method,headers:{...req.headers,host:'127.0.0.1:'+target,origin:originHeader}},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});
 request.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});req.pipe(request);
}
// A VALRYDE route opens in a compact native Ionic sheet. A button can be
// logically visible to Playwright but physically below the tab bar; expand the
// sheet using its real user handle until the action is pointer-accessible.
async function revealSheetAction(page, action) {
 const handle=page.locator('ion-modal.map-sheet .modal-handle');
 for(let attempt=0;attempt<4;attempt++){
  try{await action.click({trial:true,timeout:1500});return;}
  catch(error){
   if(attempt===3||error.name!=='TimeoutError')throw error;
   await handle.click();
  }
 }
}
async function run(){
 const root=resolve(env.PROXIMITY_COMMUTER_DEV_BUILD??'');assert(root.includes('simulator-commuter'),'Select isolated actual commuter dev build');
 const apiPort=port('PROXIMITY_API_PORT'), gatewayPort=port('PROXIMITY_GATEWAY_PORT');
 const near={latitude:Number(env.PROXIMITY_NEAR_LAT),longitude:Number(env.PROXIMITY_NEAR_LON),accuracy:8};
 assert(near.latitude>10&&near.latitude<11&&near.longitude>123&&near.longitude<124,'Use synthetic Cebu route location');
 assert(env.PROXIMITY_FIXTURE_EMAIL?.endsWith('@valryde.test')&&env.PROXIMITY_FIXTURE_PASSWORD,'Require isolated fixture credentials');
 const routeId=env.PROXIMITY_ROUTE_ID,directionId=env.PROXIMITY_DIRECTION_ID;
 assert(/^[a-f0-9-]{36}$/i.test(routeId??'')&&/^[a-f0-9-]{36}$/i.test(directionId??''),'Fixture route/direction IDs required');
 const scratch=await mkdtemp(join(tmpdir(),'valryde-adaptive-browser-'));
 let app,browser,page,phase="initialization";const errors=[],sent=[],received=[],deltas=[];
 try{
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1','-keyout',join(scratch,'key.pem'),'-out',join(scratch,'cert.pem')],{stdio:'ignore'});
  app=createServer({key:await readFile(join(scratch,'key.pem')),cert:await readFile(join(scratch,'cert.pem'))},async(req,res)=>{
   if(req.url.startsWith('/api/'))return proxy(req,res,apiPort,origin);
   try{
    const path=resolve(root,'.'+new URL(req.url,origin).pathname);assert(path===root||path.startsWith(root+'/'));
    let file=path;try{if(!(await stat(file)).isFile())file=resolve(root,'index.html');}catch{file=resolve(root,'index.html');}
    res.writeHead(200,{'content-type':types[extname(file)]??'application/octet-stream'});res.end(await readFile(file));
   }catch{res.writeHead(500).end();}
  });
  app.on('upgrade',(req,socket,head)=>{
    if(req.url!=='/api/ws'){socket.destroy();return;}
    const upstream=net.connect(gatewayPort,'127.0.0.1',()=>{
      const headers=Object.entries(req.headers).map(([k,v])=>k+': '+v).join('\r\n');
      upstream.write(req.method+' '+req.url+' HTTP/1.1\r\n'+headers+'\r\n\r\n');if(head.length)upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error',()=>socket.destroy());socket.on('error',()=>upstream.destroy());
  });
  app.listen(18443,'127.0.0.1');await once(app,'listening');
  browser=await chromium.launch({...(env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{}),headless:true,args:['--no-sandbox','--enable-webgl','--use-gl=angle','--use-angle=swiftshader']});
  const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:390,height:788},geolocation:near,permissions:['geolocation']});
  // The serverless Chrome build emits POSITION_UNAVAILABLE on a live CDP override
  // change. Inject a deterministic browser geolocation stream externally instead:
  // production Capacitor/web location code and actual WebSocket + backend are unchanged.
  // The separate browser-smoke proves native browser getCurrentPosition overrides.
  await context.addInitScript(initial=>{
    const watchers=new Map();let id=0,current=initial;
    const position=()=>({coords:{...current, altitude:null,altitudeAccuracy:null,heading:null,speed:null},timestamp:Date.now()});
    const geo={
      getCurrentPosition(success){setTimeout(()=>success(position()),0);},
      watchPosition(success,error){const next=++id;watchers.set(next,{success,error});setTimeout(()=>{if(watchers.has(next))success(position());},0);return next;},
      clearWatch(key){watchers.delete(Number(key));},
    };
    Object.defineProperty(navigator,'geolocation',{configurable:true,value:geo});
    window.__setSyntheticGeolocation=next=>{current=next;for(const {success} of watchers.values())setTimeout(()=>success(position()),0);};
    window.__syntheticWatchCount=()=>watchers.size;
  },near);
  page=await context.newPage();
  page.on('pageerror',e=>errors.push(e.message));
  page.on('websocket',ws=>{
    if(ws.url()!==origin.replace('https:','wss:')+'/api/ws')return;
    ws.on('framesent',event=>{try{const f=JSON.parse(String(event.payload));sent.push({type:f.type,center:f.center??f.scope?.center,deltaCapability:f.capabilities?.includes('tracking-delta-v1')===true});}catch{/* no secrets logged */}});
    ws.on('framereceived',event=>{try{const f=JSON.parse(String(event.payload));if(f.type==='tracking-snapshot')received.push(f);else if(f.type==='tracking-delta')deltas.push(f);}catch{/* no log */}});
  });
  await page.route('https://**/*',r=>{
    if(r.request().url().startsWith(origin))return r.continue();
    if(r.request().url().includes('style'))return r.fulfill({json:{version:8,sources:{},layers:[{id:'background',type:'background',paint:{'background-color':'#efefef'}}]}});
    return r.abort();
  });
  phase='session fixture setup';console.log('BROWSER phase: '+phase);
  await page.goto(origin+'/tabs/account/sign-in');
  await page.locator('ion-input[formcontrolname="email"] input').fill(env.PROXIMITY_FIXTURE_EMAIL);
  await page.locator('ion-input[formcontrolname="password"] input').fill(env.PROXIMITY_FIXTURE_PASSWORD);
  await page.locator('ion-button[type="submit"]').click();await page.waitForURL('**/tabs/account');
  phase='map startup';console.log('BROWSER phase: '+phase);
  await page.locator('ion-tab-button[tab="map"]').click();await page.locator('app-map-page').waitFor();
  // Existing configuration is set by an external development-only harness.
  // This does not add environment variables or private test paths to application code.
  await page.evaluate(({routeId,directionId,origin})=>{
    const component=window.ng.getComponent(document.querySelector('app-map-page'));
    window.__proximityDiagnostics=[];
    const stop=component.stopFollowing.bind(component);
    component.stopFollowing=function(){window.__proximityDiagnostics.push({type:'camera-stop',stack:new Error().stack?.split('\n').slice(1,5)});return stop();};
    const watch=component.location.watch.bind(component.location);
    component.location.watch=(onPosition,onError)=>watch(onPosition,result=>{window.__proximityDiagnostics.push({type:'location-error',kind:result.kind});onError(result);});
    component.config.trackingPreviewWsEndpoint=origin.replace('https:','wss:')+'/api/ws';
    return component.router.navigate(['/tabs/map'],{queryParams:{route:routeId,direction:directionId}});
  },{routeId,directionId,origin});
  phase='nearby control visible';console.log('BROWSER phase: '+phase);
  await page.getByText('Enable nearby live tracking',{exact:true}).waitFor({timeout:30000});
  assert(!sent.some(f=>f.center),'No center transmission before consent');
  phase='consent control';console.log('BROWSER phase: '+phase);
  const enableNearby=page.getByText('Enable nearby live tracking',{exact:true});
  await revealSheetAction(page,enableNearby);
  assert(!sent.some(f=>f.center),'Expanding route details must not grant location consent');
  await enableNearby.click();
  phase='consent confirmation';console.log('BROWSER phase: '+phase);
  await page.getByText('Enable',{exact:true}).click();
  phase='consent enabled';console.log('BROWSER phase: '+phase);
  await page.waitForFunction(()=>document.body.textContent.includes('Live GPS within range; estimated samples farther away.'),{},{timeout:30000});
  phase='live marker state';console.log('BROWSER phase: '+phase);
  await page.waitForFunction(()=>window.ng.getComponent(document.querySelector('app-map-page')).mapVehicles().some(row=>row.tier==='live'),{},{timeout:30000});
  assert(received.some(f=>f.vehicles.some(v=>v.tier==='live')),'Expected measured nearby fixture vehicle');
  phase='live MapLibre source';console.log('BROWSER phase: '+phase);
  await page.waitForFunction(async()=>{const map=window.ng.getComponent(document.querySelector('app-transit-map')).map;const src=map?.getSource('valryde-adaptive-vehicles');return !!src&&(await src.getData()).features.some(f=>f.properties.tier==='live');},{},{timeout:10000});
  assert(sent.some(f=>f.type==='authenticate'&&f.center),'Expected consented center frame');
  phase='negotiated real measured movement delta';console.log('BROWSER phase: '+phase);
  assert(sent.some(f=>f.deltaCapability&&f.center),'Expected negotiated delta capability');
  assert(received.some(f=>f.delivery==='delta-v1'&&f.sequence===0),'Expected negotiated sequence-zero baseline');
  for(let i=0;i<125&&!deltas.some(f=>f.centerVersion===0&&f.sequence>0&&f.positions.some(p=>p.tier==='live'));i++)await new Promise(r=>setTimeout(r,200));
  const actualDelta=deltas.filter(f=>f.centerVersion===0&&f.sequence>0&&f.positions.some(p=>p.tier==='live')).at(-1);
  assert(actualDelta,'Expected actual live vehicle fix delta');
  const movedVehicle=actualDelta.positions.find(p=>p.tier==='live');
  await page.waitForFunction(expected=>{const pageComponent=window.ng.getComponent(document.querySelector('app-map-page'));return pageComponent.mapVehicles().some(v=>v.jeepneyId===expected.jeepneyId&&Date.parse(v.position.fixTime)>=Date.parse(expected.position.fixTime));},movedVehicle,{timeout:10000});

  phase='move to estimated tier';console.log('BROWSER phase: '+phase);
  await page.evaluate(next=>window.__setSyntheticGeolocation(next),{latitude:near.latitude+.032,longitude:near.longitude,accuracy:8});
  await page.waitForFunction(()=>window.ng.getComponent(document.querySelector('app-map-page')).mapVehicles().some(row=>row.tier==='estimated'),{},{timeout:30000});
  await page.waitForFunction(async()=>{const map=window.ng.getComponent(document.querySelector('app-transit-map')).map;const src=map?.getSource('valryde-adaptive-vehicles');return !!src&&(await src.getData()).features.some(f=>f.properties.tier==='estimated');},{},{timeout:10000});
  assert(received.some(f=>f.centerVersion>0&&f.vehicles.some(v=>v.tier==='estimated')),'Expected authorized estimate tier confirmation');
  phase='move beyond 5km';console.log('BROWSER phase: '+phase);
  await page.evaluate(next=>window.__setSyntheticGeolocation(next),{latitude:near.latitude+.07,longitude:near.longitude,accuracy:8});
  await page.waitForFunction(()=>window.ng.getComponent(document.querySelector('app-map-page')).mapVehicles().length===0,{},{timeout:30000});
  for(let i=0;i<100&&!received.some(f=>f.centerVersion>0&&f.vehicles.length===0);i++)await new Promise(r=>setTimeout(r,200));
  assert(sent.some(f=>f.type==='update-center'),'Expected simulated rider movement to reach the actual gateway');
  assert(received.some(f=>f.centerVersion>0&&f.vehicles.length===0),'Expected gateway-confirmed distant vehicle removal');
  await page.waitForFunction(async()=>{const map=window.ng.getComponent(document.querySelector('app-transit-map')).map;const src=map?.getSource('valryde-adaptive-vehicles');return !!src&&(await src.getData()).features.length===0;},{},{timeout:10000});
  phase='return near';console.log('BROWSER phase: '+phase);
  await page.evaluate(next=>window.__setSyntheticGeolocation(next),near);
  await page.waitForFunction(()=>window.ng.getComponent(document.querySelector('app-map-page')).mapVehicles().some(row=>row.tier==='live'),{},{timeout:30000});
  phase='stop consent';console.log('BROWSER phase: '+phase);
  const stopNearby=page.getByText('Stop sharing nearby location',{exact:true});
  await revealSheetAction(page,stopNearby);
  await stopNearby.click();
  await page.getByText('Enable nearby live tracking',{exact:true}).waitFor({timeout:10000});
  // The current app can still display authorized non-proximity route snapshots.
  // Revocation requires that no new rider center is sent, not that GPS disappears.
  const sentBeforeRevokedMovement=sent.length;
  await page.evaluate(next=>window.__setSyntheticGeolocation(next),{latitude:near.latitude+.02,longitude:near.longitude,accuracy:8});
  await page.waitForTimeout(2500);
  assert(!sent.slice(sentBeforeRevokedMovement).some(f=>f.center),'Revoking nearby sharing must stop all rider center transmission');
  assert(await page.evaluate(()=>!window.ng.getComponent(document.querySelector('app-map-page')).shareNearby()));

  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({result:'PASS',proof:'real authenticated browser with external simulated navigator watch, consent, measured near marker, estimated distant marker, gateway centerVersion distant removal, re-entry, stop sharing',receivedSnapshots:received.length,receivedDeltas:deltas.length}));
 }catch(error){
  const state=await page?.evaluate(async()=>{
    const c=window.ng?.getComponent(document.querySelector('app-map-page'));
    const map=window.ng?.getComponent(document.querySelector('app-transit-map'))?.map;
    const src=map?.getSource('valryde-adaptive-vehicles');
    return {urlPath:location.pathname,hidden:document.hidden,share:c?.shareNearby(),following:c?.following(),
      locationPresent:!!c?.userLocation(),directionPresent:!!c?.selection.direction(),visible:c?.active(),
      adaptiveRows:c?.mapVehicles().map(row=>({tier:row.tier,distance:row.distanceMeters})),
      syntheticWatchCount:window.__syntheticWatchCount?.(),mapState:window.ng?.getComponent(document.querySelector('app-transit-map'))?.state(),
      features:src?(await src.getData()).features.map(f=>({tier:f.properties.tier})):[],events:window.__proximityDiagnostics};
  }).catch(()=>null);
  console.error(JSON.stringify({phase,error:String(error.message).split('\n')[0],state,sent:sent.map(f=>({type:f.type,hasCenter:!!f.center})),received:received.map(f=>({version:f.centerVersion,tiers:f.vehicles.map(v=>v.tier)})),deltas:deltas.map(f=>({version:f.centerVersion,sequence:f.sequence,changed:f.positions.length,removed:f.removedVehicleIds.length})),pageErrorCount:errors.length}));
  throw error;
 }finally{await browser?.close();if(app)await new Promise(r=>app.close(r));await rm(scratch,{recursive:true,force:true});}
}
run().catch(e=>{console.error(e.message);process.exitCode=1;});
