import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { evaluateOperatingPlanSimilarity, similarityPolicy } from '../src/services/operating-plan-similarity.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const databaseSchema = process.env.TEST_DATABASE_SCHEMA ?? 'dbo';
const describeDatabase = databaseUrl === undefined ? describe.skip : describe;

type Point = readonly [number, number];
// Cebu-area UTM coordinates in meters. Transform through real PostGIS for density-independent fixtures.
const east = 615000, north = 1140000;
const straight: Point[] = [[0,0],[6000,0]];
const dense: Point[] = [[0,0],[1,0],[8,0],[15,0],[500,0],[521,0],[4000,0],[5999,0],[6000,0]];
const y: Point[] = [[2000,-900],[2000,0],[6000,0]];
const wkt = (points: Point[]) => `LINESTRING(${points.map(([x,y])=>`${east+x} ${north+y}`).join(',')})`;

describeDatabase('operating plan similarity in disposable PostGIS', () => {
  const pool = new pg.Pool({connectionString:databaseUrl,options:`-c search_path=${databaseSchema},public`});
  afterAll(async()=>pool.end());

  async function isolated(fn:(db:pg.PoolClient)=>Promise<void>) {
    const db=await pool.connect();
    try { await db.query('BEGIN'); await fn(db); }
    finally { await db.query('ROLLBACK'); db.release(); }
  }
  async function route(db:pg.PoolClient,status='DRAFT') {
    const code=`SIM-${randomUUID().slice(0,12)}`;
    const result=await db.query<{id:string}>(`INSERT INTO transit_routes(route_code,public_name,route_color_hex,status)
      VALUES($1,$2,'#345678',$3::record_status) RETURNING id`,[code,code,status]);
    const id=result.rows[0]!.id;
    const plan=(await db.query<{id:string}>(`SELECT id FROM route_operating_plans WHERE route_id=$1 AND kind='NORMAL'`,[id])).rows[0]!.id;
    return {id,plan,code};
  }
  async function planDirection(db:pg.PoolClient, routeId:string,planId:string,label:string,points:Point[],status='ACTIVE') {
    const slot=randomUUID();
    await db.query(`INSERT INTO route_operating_direction_slots(id,route_id) VALUES($1,$2)`,[slot,routeId]);
    const row=(await db.query<{id:string}>(`INSERT INTO route_operating_plan_directions(plan_id,route_id,direction_id,direction_label,origin_name,destination_name,geometry,corridor_m,status)
      VALUES($1,$2,$3,$4,'Origin','Destination',ST_Transform(ST_GeomFromText($5,32651),4326),100,$6::record_status) RETURNING id`,[planId,routeId,slot,label,wkt(points),status])).rows[0]!;
    return row.id;
  }
  async function liveDirection(db:pg.PoolClient,routeId:string,label:string,points:Point[],status='ACTIVE') {
    const id=randomUUID();
    await db.query(`INSERT INTO route_operating_direction_slots(id,route_id) VALUES($1,$2) ON CONFLICT DO NOTHING`,[id,routeId]);
    await db.query(`INSERT INTO route_directions(id,route_id,direction_label,origin_name,destination_name,geometry,status)
      VALUES($1,$2,$3,'Origin','Destination',ST_Transform(ST_GeomFromText($4,32651),4326),$5::record_status)`,[id,routeId,label,wkt(points),status]);
    return id;
  }

  it('identifies duplicate directed paths despite irregular waypoint density', async()=>isolated(async db=>{
    const r=await route(db); const a=await planDirection(db,r.id,r.plan,'Sparse',straight); const b=await planDirection(db,r.id,r.plan,'Dense',dense);
    const result=await evaluateOperatingPlanSimilarity(db,r.id,r.plan);
    expect(result.errors).toHaveLength(1); expect(result.warnings).toEqual([]);
    expect(result.matches[0]).toMatchObject({kind:'duplicate',strong:true,disposition:'error',candidateCoveragePct:100,matchedCoveragePct:100});
    expect(new Set([result.matches[0]?.candidateDirectionId,result.matches[0]?.matchedDirectionId])).toEqual(new Set([a,b]));
  }));
  it('flags same-origin unfinished draft prefixes before either direction is configured', async()=>isolated(async db=>{
    const r=await route(db);
    const full:Point[]=[[0,0],[600,0],[900,300],[1500,300],[7500,300]];
    const prefix:Point[]=[[5,0],[250,0],[600,0],[900,300],[1050,300]];
    const a=await planDirection(db,r.id,r.plan,'Full draft',full,'DRAFT');
    const b=await planDirection(db,r.id,r.plan,'Unfinished draft',prefix,'DRAFT');
    let result=await evaluateOperatingPlanSimilarity(db,r.id,r.plan);
    expect(result.errors).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({kind:'contained-origin',strong:true,disposition:'error'});
    expect(new Set([result.matches[0]?.candidateDirectionId,result.matches[0]?.matchedDirectionId])).toEqual(new Set([a,b]));
    expect(result.matches[0]?.sharedOriginM).toBeGreaterThan(1100);
    await db.query("UPDATE route_operating_plan_directions SET status='INACTIVE' WHERE id=$1",[b]);
    result=await evaluateOperatingPlanSimilarity(db,r.id,r.plan);
    expect(result.matches).toEqual([]);
  }));
  it('does not block routes sharing less than 500m at the origin or a reversed partial path', async()=>isolated(async db=>{
    const r=await route(db);
    await planDirection(db,r.id,r.plan,'Long',straight,'DRAFT');
    await planDirection(db,r.id,r.plan,'Branch',[[0,0],[400,0],[400,1800]],'DRAFT');
    await planDirection(db,r.id,r.plan,'Opposite partial',[[1200,0],[0,0]],'DRAFT');
    expect((await evaluateOperatingPlanSimilarity(db,r.id,r.plan)).matches).toEqual([]);
  }));
  it('detects a 750m same-direction start even when both long routes diverge after it', async()=>isolated(async db=>{
    const r=await route(db);
    await planDirection(db,r.id,r.plan,'Original',[[0,0],[750,0],[6000,0]],'DRAFT');
    await planDirection(db,r.id,r.plan,'Modified',[[5,0],[250,0],[750,0],[750,1500],[1200,1700],[900,2500]],'DRAFT');
    const result=await evaluateOperatingPlanSimilarity(db,r.id,r.plan);
    expect(result.errors).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({kind:'shared-origin',disposition:'error',strong:true});
    expect(result.matches[0]?.sharedOriginM).toBeGreaterThanOrEqual(500);
  }));
  it('warns for a contained prefix across a different transit code, not an invalid duplicate', async()=>isolated(async db=>{
    const r=await route(db); await planDirection(db,r.id,r.plan,'Unfinished',[[5,0],[1200,0]],'DRAFT');
    const other=await route(db,'ACTIVE'); await liveDirection(db,other.id,'Official long',straight);
    const result=await evaluateOperatingPlanSimilarity(db,r.id,r.plan);
    expect(result.errors).toEqual([]); expect(result.matches[0]).toMatchObject({kind:'contained-origin',disposition:'warning',samePlan:false});
  }));
  it('does not confuse forward and opposite-direction geometry, including reversed closed loops', async()=>isolated(async db=>{
    const r=await route(db); await planDirection(db,r.id,r.plan,'Forward',straight); await planDirection(db,r.id,r.plan,'Reverse',[...straight].reverse());
    const result=await evaluateOperatingPlanSimilarity(db,r.id,r.plan); expect(result.matches).toEqual([]);
    const loop=await route(db); const square:Point[]=[[10000,10000],[12000,10000],[12000,12000],[10000,12000],[10000,10000]];
    await planDirection(db,loop.id,loop.plan,'Clockwise',square);await planDirection(db,loop.id,loop.plan,'Anticlockwise',[...square].reverse());
    expect((await evaluateOperatingPlanSimilarity(db,loop.id,loop.plan)).matches).toEqual([]);
  }));
  it('uses common ordered terminal path, not a 1km origin rule, for Y branches', async()=>isolated(async db=>{
    const r=await route(db); await planDirection(db,r.id,r.plan,'West branch',straight); await planDirection(db,r.id,r.plan,'South branch',y);
    const result=await evaluateOperatingPlanSimilarity(db,r.id,r.plan);
    expect(result.errors).toHaveLength(1);expect(result.matches[0]).toMatchObject({kind:'shared-terminal',strong:true,disposition:'error'});
    expect(result.matches[0]?.originDistanceM ?? 0).toBeGreaterThan(1000);
    expect(result.matches[0]?.sharedTerminalM ?? 0).toBeGreaterThan(3900);
  }));
  it('ignores crossing-only, nearby unrelated origin and short common trunk',async()=>isolated(async db=>{
    const r=await route(db);await planDirection(db,r.id,r.plan,'Straight',straight);
    await planDirection(db,r.id,r.plan,'Crossing',[[3000,-3000],[3000,3000]]);
    await planDirection(db,r.id,r.plan,'Different origin path',[[40,0],[40,3000]]);
    await planDirection(db,r.id,r.plan,'Short trunk',[[5500,-3500],[5500,0],[6000,0]]);
    expect((await evaluateOperatingPlanSimilarity(db,r.id,r.plan)).matches).toEqual([]);
  }));
  it('prompts manual review rather than hard-rejecting close parallel carriageways',async()=>isolated(async db=>{
    const r=await route(db);await planDirection(db,r.id,r.plan,'East lane A',straight);await planDirection(db,r.id,r.plan,'East lane B',[[0,6],[6000,6]]);
    const result=await evaluateOperatingPlanSimilarity(db,r.id,r.plan);expect(result.errors).toEqual([]);expect(result.warnings).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({strong:false,disposition:'warning'});
  }));
  it('ignores corresponding directions in alternate plans and inactive rows, but reviews cross-code similarities',async()=>isolated(async db=>{
    const r=await route(db);await planDirection(db,r.id,r.plan,'Current',straight);await planDirection(db,r.id,r.plan,'Inactive',straight,'INACTIVE');
    const alt=(await db.query<{id:string}>(`INSERT INTO route_operating_plans(route_id,name,kind,service_type) VALUES($1,'Event','EVENT','ONE_WAY') RETURNING id`,[r.id])).rows[0]!.id;
    await planDirection(db,r.id,alt,'Alternate',straight);
    await liveDirection(db,r.id,'Own live projection',straight);
    const inactive=await route(db,'INACTIVE');await liveDirection(db,inactive.id,'Not operational',straight);
    const different=await route(db,'ACTIVE'); const matched=await liveDirection(db,different.id,'Cross-code match',dense); await liveDirection(db,different.id,'Dormant',dense,'INACTIVE');
    const result=await evaluateOperatingPlanSimilarity(db,r.id,r.plan);
    expect(result.errors).toEqual([]);expect(result.warnings).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({kind:'duplicate',matchedRouteId:different.id,matchedDirectionId:matched,samePlan:false,disposition:'warning'});
    expect(result.matches[0]?.matchedRouteCode?.toLowerCase()).toBe(different.code.toLowerCase());
  }));
  it('never hard-rejects when route length makes bounded samples too coarse',async()=>isolated(async db=>{
    const r=await route(db);const long:Point[]=[[0,0],[25000,0]];
    await planDirection(db,r.id,r.plan,'Long A',long);await planDirection(db,r.id,r.plan,'Long B',long);
    const result=await evaluateOperatingPlanSimilarity(db,r.id,r.plan);expect(result.errors).toEqual([]);expect(result.matches[0]).toMatchObject({disposition:'warning',strong:false});
  }));
  it('fails explicitly instead of silently omitting same-plan pairs above the work bound',async()=>isolated(async db=>{
    const r=await route(db);for(let i=0;i<=similarityPolicy.maxPlanDirections;i++) await planDirection(db,r.id,r.plan,`Direction ${i}`,straight);
    const result=await evaluateOperatingPlanSimilarity(db,r.id,r.plan);expect(result.errors[0]).toContain('cannot safely run');expect(result.matches).toEqual([]);
  }));
  it('reviews a distant-origin Y against another route code without hard blocking',async()=>isolated(async db=>{
    const r=await route(db);await planDirection(db,r.id,r.plan,'Current branch',straight);
    const other=await route(db,'ACTIVE');await liveDirection(db,other.id,'Other branch',y);
    const result=await evaluateOperatingPlanSimilarity(db,r.id,r.plan);
    expect(result.errors).toEqual([]);expect(result.matches[0]).toMatchObject({kind:'shared-terminal',strong:true,disposition:'warning',samePlan:false});
    expect(result.matches[0]?.originDistanceM ?? 0).toBeGreaterThan(1000);
  }));
  it('reports an incomplete external review and caps evaluated matches rather than silently truncating',async()=>isolated(async db=>{
    const r=await route(db);await planDirection(db,r.id,r.plan,'Current',straight);
    for(let i=0;i<=similarityPolicy.maxExternalPairs;i++) {
      const other=await route(db,'ACTIVE');await liveDirection(db,other.id,'Other',straight);
    }
    const before=performance.now();
    const result=await evaluateOperatingPlanSimilarity(db,r.id,r.plan);
    const elapsed=performance.now()-before;
    expect(result.errors).toEqual([]);expect(result.matches).toHaveLength(similarityPolicy.maxExternalPairs);
    expect(result.warnings[0]).toContain('Similarity review incomplete');
    // This is an observed disposable-fixture runtime, not a production capacity claim.
    console.info(`120 shortlisted simple external pairs: ${Math.round(elapsed)} ms`);
  }),30_000);
});
