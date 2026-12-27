import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import type { SelfRegistrationRole, User } from '../src/domain/identity.js';
import { PgIdentityRepository } from '../src/repositories/pg-identity-repository.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const databaseSchema = process.env.TEST_DATABASE_SCHEMA ?? 'dbo';
const describeDatabase = databaseUrl ? describe : describe.skip;
interface ProposalFixture { id: string; operatorId: string; status: string }
interface ProposalResponse { proposal: ProposalFixture }
interface ProposalList { proposals: ProposalFixture[] }
const path = '/api/transit-route-proposals';
const sample = () => ({
  proposedRouteCode: 'PR-' + randomUUID().slice(0, 8),
  publicName: 'Test extension', originName: 'North terminal', destinationName: 'South terminal',
  reason: 'A new proposed service area',
});

describeDatabase('isolated official route proposal workflow', () => {
  const pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${databaseSchema},public` });
  const repository = new PgIdentityRepository(pool);
  const ids: string[] = [];
  const official: string[] = [];
  const config: AppConfig = {
    environment: 'test', host: '127.0.0.1', port: 3000, logLevel: 'silent', corsOrigins: [],
    databaseUrl: databaseUrl!, databaseSsl: false, databaseSchema,
    jwtSecret: 'transit-proposal-test-secret-at-least-32-characters', jwtIssuer: 'valryde-api-test', jwtAudience: 'valryde-test-clients',
    accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, authChallengeTtlMinutes: 30, authResendCooldownSeconds: 60,
    googleClientIds: [], email: { deliveryMode: 'disabled' },
  };
  let app: Awaited<ReturnType<typeof buildApp>>;
  let operator: User, foreign: User, driver: User, commuter: User, admin: User;

  async function user(role: SelfRegistrationRole): Promise<User> {
    const created = await repository.createUser({ email: `${randomUUID()}@example.test`, displayName: role + ' fixture',
      role, passwordHash: null, emailVerifiedAt: new Date() });
    ids.push(created.id); return created;
  }
  function auth(actor: User) {
    return { authorization: 'Bearer ' + app.jwt.sign({ sub: actor.id, roles: actor.roles, ver: actor.credentialsVersion, type: 'access' }) };
  }
  function submit(actor: User, payload = sample()) {
    return app.inject({ method:'POST', url:path, headers:auth(actor), payload });
  }
  function review(actor: User, id: string, decision: 'APPROVED' | 'REJECTED', reviewNotes?: string) {
    return app.inject({ method:'PATCH', url:`/api/admin/transit-route-proposals/${id}/review`, headers:auth(actor),
      payload: { decision, ...(reviewNotes === undefined ? {} : { reviewNotes }) } });
  }

  beforeAll(async () => {
    app = await buildApp({ config, logger: false });
    operator = await user('OPERATOR'); foreign = await user('OPERATOR'); commuter = await user('COMMUTER'); driver = await user('DRIVER');
    admin = await repository.addRole((await user('COMMUTER')).id, 'ADMIN');
  });
  afterAll(async () => {
    try {
      await pool.query('DELETE FROM audit_logs WHERE actor_user_id=ANY($1::uuid[])',[ids]);
      await pool.query('DELETE FROM transit_route_proposals WHERE submitted_by_user_id=ANY($1::uuid[])',[ids]);
      await pool.query('DELETE FROM transit_routes WHERE id=ANY($1::uuid[])',[official]);
      await pool.query('DELETE FROM drivers WHERE user_id=ANY($1::uuid[])',[ids]);
      await pool.query('DELETE FROM operators WHERE owner_user_id=ANY($1::uuid[])',[ids]);
      await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])',[ids]);
    } finally { await app?.close(); await pool.end(); }
  });

  it('creates an owned pending proposal, hides it from foreign and unauthorized roles, and records approval without canonical writes', async () => {
    const body = sample();
    const before = await pool.query('SELECT id,status,route_code FROM transit_routes WHERE route_code=$1::citext',[body.proposedRouteCode]);
    const created = await submit(operator, { ...body, publicName: '  '+body.publicName+'  ' });
    expect(created.statusCode).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    const proposal = created.json<ProposalResponse>().proposal;
    expect(proposal).toMatchObject({ status:'PENDING', publicName:body.publicName, submittedByUserId:operator.id, reviewNotes:null, reviewedAt:null });
    expect(proposal).not.toHaveProperty('routeId');
    expect((await app.inject({method:'GET',url:path,headers:auth(foreign)})).json<ProposalList>().proposals).toEqual([]);
    expect((await app.inject({method:'GET',url:path+'/'+proposal.id,headers:auth(foreign)})).statusCode).toBe(404);
    expect((await app.inject({method:'POST',url:path+'/'+proposal.id+'/withdraw',headers:auth(foreign)})).statusCode).toBe(404);
    expect((await app.inject({method:'GET',url:path+'?operatorId='+proposal.operatorId,headers:auth(foreign)})).statusCode).toBe(403);
    expect((await review(operator,proposal.id,'APPROVED')).statusCode).toBe(403);
    for (const actor of [driver,commuter]) {
      expect((await submit(actor)).statusCode).toBe(403);
      expect((await app.inject({method:'GET',url:path,headers:auth(actor)})).statusCode).toBe(403);
      expect((await app.inject({method:'GET',url:path+'/'+proposal.id,headers:auth(actor)})).statusCode).toBe(403);
      expect((await app.inject({method:'POST',url:path+'/'+proposal.id+'/withdraw',headers:auth(actor)})).statusCode).toBe(403);
      expect((await review(actor,proposal.id,'APPROVED')).statusCode).toBe(403);
    }
    expect((await app.inject({method:'GET',url:path})).statusCode).toBe(401);
    const list = await app.inject({method:'GET',url:path+'?status=PENDING&operatorId='+proposal.operatorId+'&page=1&pageSize=1',headers:auth(admin)});
    expect(list.json()).toMatchObject({proposals:[{id:proposal.id}],pagination:{page:1,pageSize:1,total:1}});
    expect((await submit(operator, body)).statusCode).toBe(409);
    const approved = await review(admin,proposal.id,'APPROVED','  Check service demand  ');
    expect(approved.statusCode).toBe(200);
    expect(approved.json<ProposalResponse>().proposal).toMatchObject({status:'APPROVED',reviewNotes:'Check service demand',reviewedByUserId:admin.id});
    expect((await app.inject({method:'GET',url:path+'/'+proposal.id,headers:auth(operator)})).json<ProposalResponse>().proposal.status).toBe('APPROVED');
    expect((await review(admin,proposal.id,'APPROVED')).statusCode).toBe(409);
    expect((await app.inject({method:'POST',url:path+'/'+proposal.id+'/withdraw',headers:auth(operator)})).statusCode).toBe(409);
    const after = await pool.query('SELECT id,status,route_code FROM transit_routes WHERE route_code=$1::citext',[body.proposedRouteCode]);
    expect(after.rows).toEqual(before.rows);
    const canonicalAssignments = await pool.query('SELECT id FROM vehicle_route_assignments WHERE assigned_by_user_id=ANY($1::uuid[])',[ids]);
    expect(canonicalAssignments.rows).toEqual([]);
    const audit = await pool.query('SELECT action,metadata FROM audit_logs WHERE entity_id=$1 ORDER BY created_at',[proposal.id]);
    expect(audit.rows).toEqual([
      {action:'TRANSIT_ROUTE_PROPOSAL_SUBMITTED',metadata:{operatorId:proposal.operatorId}},
      {action:'TRANSIT_ROUTE_PROPOSAL_APPROVED',metadata:{operatorId:proposal.operatorId}},
    ]);
  });

  it('rejects invalid proposals, enforces terminal transitions, and serializes competing decisions', async () => {
    const body = sample();
    expect((await submit(operator, {...body, reason:'   '})).statusCode).toBe(400);
    expect((await submit(operator, {...body, originName:body.destinationName.toLowerCase()})).statusCode).toBe(400);
    const existing = await pool.query<{id:string}>('INSERT INTO transit_routes (route_code,public_name,route_color_hex) VALUES($1,$2,$3) RETURNING id',[body.proposedRouteCode,'Existing official route','#ffffff']);
    official.push(existing.rows[0]!.id);
    expect((await submit(operator,body)).statusCode).toBe(409);
    const first = (await submit(operator,{...sample(),publicName:'Rejected route'})).json<ProposalResponse>().proposal;
    expect((await review(admin,first.id,'REJECTED','   ')).statusCode).toBe(400);
    const results = await Promise.all([review(admin,first.id,'REJECTED','No service demand'),review(admin,first.id,'REJECTED','No service demand')]);
    expect(results.map(r=>r.statusCode).sort()).toEqual([200,409]);
    expect((await app.inject({method:'GET',url:path+'/'+first.id,headers:auth(operator)})).json<ProposalResponse>().proposal).toMatchObject({status:'REJECTED',reviewNotes:'No service demand'});
    const second = (await submit(operator,{...sample(),publicName:'Withdrawn route'})).json<ProposalResponse>().proposal;
    const withdrawn = await app.inject({method:'POST',url:path+'/'+second.id+'/withdraw',headers:auth(operator)});
    expect(withdrawn.statusCode).toBe(200);
    expect(withdrawn.json<ProposalResponse>().proposal).toMatchObject({status:'WITHDRAWN',reviewNotes:null,reviewedByUserId:null,reviewedAt:null});
    expect((await review(admin,second.id,'APPROVED')).statusCode).toBe(409);
  });

  it('denies inactive operator profiles', async () => {
    await pool.query("UPDATE operators SET status='DISABLED' WHERE owner_user_id=$1",[foreign.id]);
    expect((await submit(foreign)).statusCode).toBe(403);
    expect((await app.inject({method:'GET',url:path,headers:auth(foreign)})).statusCode).toBe(403);
  });
});
