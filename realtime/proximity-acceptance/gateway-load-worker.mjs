// Independent gateway process, real shared Redis and authorized Fastify reader.
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const api=resolve(process.env.VALRYDE_API_CHECKOUT),bridge=resolve(process.env.VALRYDE_BRIDGE_CHECKOUT);
const {createClient}=createRequire(resolve(bridge,'package.json'))('redis');
const load=p=>import(pathToFileURL(resolve(api,p)));
const {createGateway}=await load('realtime/gateway.mjs'),{LiveRouteIndex,loadLiveRouteIndex}=await load('realtime/live-index.mjs'),{createScopeReader}=await load('realtime/mobile-scope.mjs');
const apiBase=process.env.PROXIMITY_GATEWAY_AUTH_BASE,redisUrl=process.env.TEST_REDIS_URL;
assert.equal(new URL(apiBase).hostname,'127.0.0.1');assert.equal(new URL(redisUrl).hostname,'127.0.0.1');
const stats={requests:0,statuses:{}},actualFetch=async(...args)=>{const r=await fetch(...args);stats.requests++;stats.statuses[r.status]=(stats.statuses[r.status]??0)+1;return r;};
const redis=createClient({url:redisUrl}),sub=redis.duplicate();await redis.connect();await sub.connect();
const index=new LiveRouteIndex(),hub=await loadLiveRouteIndex(redis,sub,index),expiry=setInterval(()=>index.expire(),1000);
const gate=createGateway({origins:new Set([apiBase]),authorize:async()=>null,readRevision:async()=>0,
readScope:createScopeReader(apiBase,actualFetch),scopePollMs:8000,sessionMs:180000,mobileLimit:12,clientLimit:100,scopeConcurrency:8,liveIndex:index,liveReady:hub.isReady});
gate.listen(0,'127.0.0.1');await once(gate,'listening');process.send({type:'ready',port:gate.address().port,pid:process.pid});
async function stop(){clearInterval(expiry);await new Promise(r=>gate.close(r));await hub.close();if(sub.isOpen)await sub.quit();if(redis.isOpen)await redis.quit();process.disconnect?.();}
process.on('message',m=>{if(m?.type==='stats')process.send({type:'stats',id:m.id,stats});else if(m?.type==='stop')void stop();});
