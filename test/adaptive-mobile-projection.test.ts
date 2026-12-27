import { expect, it } from 'vitest';
import { projectAdaptiveMobile, type PrivateLiveRecord } from '../src/tracking/adaptive-mobile-projection.js';
const clock=Date.parse('2026-12-22T00:00:00Z'), iso=(ms:number)=>new Date(clock+ms).toISOString();
const live:PrivateLiveRecord={schemaVersion:1,jeepneyId:'vehicle',writerFence:'1',contextVersion:'1',routeId:'route-identity',directionId:'route',
  trackerStatus:'ONLINE',routeCompliance:'ON_ROUTE',commuterEligible:true,distanceM:10,availableUntil:iso(30_000),
  position:{latitude:10.32,longitude:123.9,heading:90,fixTime:iso(0)}};
const authority={scope:{kind:'route-direction' as const,id:'route'},snapshotAt:iso(1000),
  availability:'AVAILABLE' as const,vehicles:[{jeepneyId:'vehicle',routeId:'route-identity',directionId:'route',activeDirectionIds:['route','other-active'],writerFence:'1',
    contextVersion:'1',corridorM:100,leaseExpiresAt:iso(10_000),plateNo:'ABC 1234',colorHex:'#12aabb'}]};
it('independent entitlement allows current measured Redis fix without extending lease or exposing private metadata',async()=>{
  const result=await projectAdaptiveMobile(authority,async()=>new Map([['vehicle',live]]));
  expect(result.vehicles).toHaveLength(1);
  expect(result.vehicles[0]).toMatchObject({availableUntil:iso(10_000),position:{fixTime:iso(0)},plateNo:'ABC 1234',colorHex:'#12AABB'});
  expect(result.vehicles[0]).not.toHaveProperty('writerFence');
  expect(result.vehicles[0]).not.toHaveProperty('contextVersion');
});
it('uses authoritative metadata only and does not expand fleet DTO', async()=>{
  const forged = {...live, plateNo:'FORGED', colorHex:'#ffffff', operatorId:'private'};
  const commuter = await projectAdaptiveMobile(authority,async()=>new Map([['vehicle',forged]]));
  expect(commuter.vehicles[0]).toMatchObject({plateNo:'ABC 1234',colorHex:'#12AABB'});
  expect(commuter.vehicles[0]).not.toHaveProperty('operatorId');
  const fleet = await projectAdaptiveMobile({...authority,scope:{kind:'fleet-group',id:'group'}},async()=>new Map([['vehicle',forged]]));
  expect(fleet.vehicles).toHaveLength(1);
  expect(fleet.vehicles[0]).not.toHaveProperty('plateNo');
  expect(fleet.vehicles[0]).not.toHaveProperty('colorHex');
});
it('rejects wrong generation, wrong route, scope-ineligible and expired Redis positions; outage fails closed',async()=>{
  for(const change of [{writerFence:'2'},{contextVersion:'2'},{directionId:'other'},{routeId:'foreign-route'},{directionId:null},
    {distanceM:101},{commuterEligible:false},{availableUntil:iso(0)}]){
    const result=await projectAdaptiveMobile(authority,async()=>new Map([['vehicle',{...live,...change}]]));
    expect(result.vehicles).toHaveLength(0);
  }
  expect(await projectAdaptiveMobile(authority,async()=>{throw new Error('outage');})).toMatchObject({
    availability:'UNAVAILABLE',vehicles:[],
  });
});

it('allows an observed direction change on the same route for authorized fleet tracking; unknown is not compliance', async()=>{
  const fleet = {...authority,scope:{kind:'fleet-group' as const,id:'group'}};
  expect((await projectAdaptiveMobile(fleet,async()=>new Map([['vehicle',{...live,directionId:'other-active'}]]))).vehicles[0]?.directionId).toBe('other-active');
  expect((await projectAdaptiveMobile(fleet,async()=>new Map([['vehicle',{...live,directionId:null}]]))).vehicles[0]).toMatchObject({directionId:null,routeCompliance:'UNKNOWN'});
});

it('route-wide scope keeps both active directions and positively proven ambiguous fixes, never foreign or unproven points',async()=>{
  const route={...authority,scope:{kind:'route' as const,id:'route-identity'}};
  const project=(change:Partial<PrivateLiveRecord>)=>projectAdaptiveMobile(route,async()=>new Map([['vehicle',{...live,...change}]]));
  expect((await project({directionId:'other-active'})).vehicles[0]?.directionId).toBe('other-active');
  const unknown={directionId:null,routeCompliance:'UNKNOWN' as const,commuterEligible:false};
  expect((await project({...unknown,routeCorridorEligible:true})).vehicles[0]).toMatchObject({directionId:null,routeCompliance:'UNKNOWN',routeId:'route-identity',plateNo:'ABC 1234'});
  for(const bad of [unknown,{...unknown,routeCorridorEligible:false},{...unknown,routeCorridorEligible:true,distanceM:null},{...unknown,routeCorridorEligible:true,distanceM:101},{...unknown,routeCorridorEligible:true,routeCompliance:'OFF_ROUTE' as const},{directionId:'foreign'},{routeId:'foreign'},{contextVersion:'2'},{availableUntil:iso(0)}]) {
    expect((await project(bad)).vehicles).toHaveLength(0);
  }
});

it('route-wide measured speed is optional and finite, preserves zero and moving values, and never expands other scopes',async()=>{
  const route={...authority,scope:{kind:'route' as const,id:'route-identity'}};
  for(const speed of [undefined,null,-1,0,18.75,300,301,Infinity,NaN,'35']){
    const record={...live,position:{...live.position!,speedKph:speed}} as unknown as PrivateLiveRecord;
    const result=await projectAdaptiveMobile(route,async()=>new Map([['vehicle',record]]));
    expect(result.vehicles).toHaveLength(1);
    const valid=typeof speed==='number' && Number.isFinite(speed) && speed>=0 && speed<=300;
    if(valid) expect(result.vehicles[0]?.position.speedKph).toBe(speed);
    else expect(result.vehicles[0]?.position).not.toHaveProperty('speedKph');
    const old=await projectAdaptiveMobile(authority,async()=>new Map([['vehicle',record]]));
    expect(old.vehicles[0]?.position).not.toHaveProperty('speedKph');
  }
});
