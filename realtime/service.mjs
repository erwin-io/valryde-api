// Optional long-running gateway process behind a TLS reverse proxy. Do not
// provision or deploy as part of development. Vercel entrypoint remains intact.
import pg from 'pg';
import {createClient} from 'redis';
import {createGateway} from './gateway.mjs';
import {createScopeReader} from './mobile-scope.mjs';
import {createAuthorizer} from './auth.mjs';
import {LiveRouteIndex,loadLiveRouteIndex} from './live-index.mjs';

const loopback=hostname=>['127.0.0.1','localhost','[::1]'].includes(hostname);
const origin=new URL(process.env.VALRYDE_AUTH_ORIGIN);
if(origin.origin!==process.env.VALRYDE_AUTH_ORIGIN||
  (origin.protocol!=='https:'&&!(origin.protocol==='http:'&&loopback(origin.hostname))))throw new Error('Exact HTTPS API origin required');
const origins=new Set((process.env.VALRYDE_GATEWAY_ALLOWED_ORIGINS??'').split(',').map(s=>s.trim()).filter(Boolean));
if(!origins.size||[...origins].some(s=>{const u=new URL(s);return u.origin!==s||(u.protocol!=='https:'&&!(u.protocol==='http:'&&loopback(u.hostname)));}))throw new Error('Exact trusted origins required');
const db=new URL(process.env.VALRYDE_GATEWAY_DATABASE_URL);
if(!['postgresql:','postgres:'].includes(db.protocol)||db.search)throw new Error('Query-free PostgreSQL URL required');
const redisUrl=new URL(process.env.VALRYDE_GATEWAY_REDIS_URL);
if(redisUrl.protocol!=='rediss:'&&!(redisUrl.protocol==='redis:'&&loopback(redisUrl.hostname)))throw new Error('Verified TLS Redis required');
const port=Number(process.env.PORT??8092);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Valid loopback port required');
const pool=new pg.Pool({connectionString:db.href,ssl:loopback(db.hostname)?false:{rejectUnauthorized:true},max:2,
  connectionTimeoutMillis:2000,statement_timeout:2500});
const command=createClient({url:redisUrl.href,disableOfflineQueue:true,socket:{connectTimeout:2000}});
const subscriber=command.duplicate();
for(const client of [command,subscriber])client.on('error',()=>console.error('Private live store unavailable'));
await Promise.all([command.connect(),subscriber.connect()]);
const liveIndex=new LiveRouteIndex();
const hub=await loadLiveRouteIndex(command,subscriber,liveIndex);
const expiration=setInterval(()=>liveIndex.expire(),1000);
const gateway=createGateway({origins,authorize:createAuthorizer(origin),readScope:createScopeReader(origin,fetch,{includeSnapshot:true}),
  liveIndex,liveReady:hub.isReady,
  async readRevision(){return (await pool.query('SELECT revision::text FROM dbo.admin_tracking_ws_revision WHERE stream_id')).rows[0]?.revision;}});
gateway.listen(port,'127.0.0.1',()=>console.log('Adaptive gateway listening on loopback'));
let stopping=false;
async function stop(){
  if(stopping)return;stopping=true;
  clearInterval(expiration);gateway.close();
  const limit=setTimeout(()=>process.exit(0),5000);limit.unref();
  await hub.close().catch(()=>{});
  await Promise.allSettled([command.quit(),subscriber.quit(),pool.end()]);
  process.exit(0);
}
process.on('SIGTERM',()=>void stop());
process.on('SIGINT',()=>void stop());
