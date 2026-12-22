import type { PrivateLiveRecord, ReadPrivateLive } from './adaptive-mobile-projection.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
/** Private bounded batch reader: only IDs previously entitled by the business
 * SQL service. All generation/lease/freshness checks remain in projections. */
export function createRedisLiveReader(client: { mGet(keys:string[]):Promise<(string|null)[]> }): ReadPrivateLive {
  return async ids => {
    if(ids.length>1000||ids.some(id=>!uuid.test(id)))throw new Error('Invalid private live scope');
    if(!ids.length)return new Map();
    const values=await client.mGet(ids.map(id=>'valryde:tracking:v1:vehicle:{'+id+'}:latest'));
    if(values.length!==ids.length)throw new Error('Incomplete private live snapshot');
    const result=new Map<string,PrivateLiveRecord>();
    for(let i=0;i<ids.length;i++){
      const value=values[i],id=ids[i];
      if(value==null||id===undefined)continue;
      try {
        const item: unknown=JSON.parse(value);
        if(typeof item!=='object'||item===null||!('jeepneyId' in item)||item.jeepneyId!==id)continue;
        result.set(id,item as PrivateLiveRecord);
      } catch { /* invalid record is not live */ }
    }
    return result;
  };
}
