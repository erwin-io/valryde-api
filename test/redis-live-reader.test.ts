import { expect, it } from 'vitest';
import { createRedisLiveReader } from '../src/tracking/redis-live-reader.js';
const one='d6000000-0000-4000-8000-000000000001',two='d6000000-0000-4000-8000-000000000002';
it('uses bounded private keys for exactly the entitled UUIDs, rejects mismatched payload IDs',async()=>{
  const read=createRedisLiveReader({mGet:async keys=>{
    expect(keys).toEqual([one,two].map(id=>'valryde:tracking:v1:vehicle:{'+id+'}:latest'));
    return [JSON.stringify({jeepneyId:one}),JSON.stringify({jeepneyId:one})];
  }});
  expect((await read([one,two])).size).toBe(1);
  await expect(read(['not-authorized-id'])).rejects.toThrow();
  await expect(read(Array.from({length:1001},()=>one))).rejects.toThrow();
});
it('outage and incomplete responses fail the whole source, malformed value never appears live',async()=>{
  await expect(createRedisLiveReader({mGet:async()=>[]})([one])).rejects.toThrow('Incomplete');
  await expect(createRedisLiveReader({mGet:async()=>{throw new Error('outage');}})([one])).rejects.toThrow('outage');
  expect((await createRedisLiveReader({mGet:async()=>['invalid']})([one])).size).toBe(0);
});
