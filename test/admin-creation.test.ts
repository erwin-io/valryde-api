import argon2 from 'argon2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import { MemoryIdentityRepository } from './support/memory-identity-repository.js';

const config: AppConfig = {
  environment: 'test', host: '127.0.0.1', port: 3000, logLevel: 'silent', corsOrigins: [],
  databaseUrl: 'postgresql://unused', databaseSsl: false, databaseSchema: 'dbo',
  jwtSecret: 'test-only-secret-with-at-least-32-characters', jwtIssuer: 'admin-create-test',
  jwtAudience: 'test-clients', accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30,
  authChallengeTtlMinutes: 30, authResendCooldownSeconds: 60, googleClientIds: [],
  email: { deliveryMode: 'disabled' },
};
describe('administrator provisioning', () => {
  let repository: MemoryIdentityRepository;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let adminHeaders: { authorization: string };
  let actorId: string;
  beforeEach(async () => {
    repository = new MemoryIdentityRepository();
    app = await buildApp({ config, repository, logger: false });
    const actor = await repository.createUser({ email: 'existing-admin@example.test', passwordHash: await argon2.hash('87654321'), displayName: 'Existing', role: 'COMMUTER', emailVerifiedAt: new Date() });
    actorId = actor.id;
    await repository.addRole(actor.id, 'ADMIN');
    const login = await app.inject({method:'POST',url:'/api/auth/login',payload:{email:actor.email,password:'87654321'}});
    expect(login.statusCode).toBe(200);
    adminHeaders = { authorization: `Bearer ${login.json<{accessToken:string}>().accessToken}` };
  });
  afterEach(async () => app.close());
  const payload = () => ({ email:'NEW-ADMIN@example.test', displayName:' New Admin ', password:'12345678', currentPassword:'87654321' });
  const create = (headers:Record<string,string>, data:object = payload()) => app.inject({method:'POST',url:'/api/admin/users/administrators',headers,payload:data});

  it('requires an authorized admin and never permits public self-registration as admin', async () => {
    expect((await create({})).statusCode).toBe(401);
    const commuter = await repository.createUser({email:'rider@example.test',displayName:'Rider',passwordHash:await argon2.hash('long-password'),role:'COMMUTER',emailVerifiedAt:new Date()});
    const login = await app.inject({method:'POST',url:'/api/auth/login',payload:{email:commuter.email,password:'long-password'}});
    expect((await create({authorization:`Bearer ${login.json<{accessToken:string}>().accessToken}`})).statusCode).toBe(403);
    expect((await app.inject({method:'POST',url:'/api/auth/register',payload:{email:'x@example.test',password:'long-password',displayName:'X',role:'ADMIN'}})).statusCode).toBe(400);
    expect(await repository.findUserByEmail(payload().email)).toBeNull();
  });

  it('requires proof, enforces password boundaries and disallows role input', async () => {
    expect((await create(adminHeaders,{...payload(),currentPassword:'wrong-password'})).statusCode).toBe(401);
    expect((await create(adminHeaders,{...payload(),password:'1234567'})).statusCode).toBe(400);
    expect((await create(adminHeaders,{...payload(),password:'x'.repeat(129)})).statusCode).toBe(400);
    expect((await create(adminHeaders,{...payload(),role:'COMMUTER'})).statusCode).toBe(400);
    expect(await repository.findUserByEmail(payload().email)).toBeNull();
  });

  it('creates only ADMIN, verified immediately, audited and login-ready without email', async () => {
    const response = await create(adminHeaders);
    expect(response.statusCode).toBe(201);
    const stored = await repository.findUserByEmail('new-admin@example.test');
    expect(stored).toMatchObject({displayName:'New Admin', roles:['ADMIN'], status:'ACTIVE'});
    expect(stored?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(stored?.passwordHash).not.toBe('12345678');
    expect(await argon2.verify(stored!.passwordHash!, '12345678')).toBe(true);
    expect(response.json()).toMatchObject({user:{email:'new-admin@example.test',emailVerified:true,roles:['ADMIN']}});
    expect(response.body).not.toContain('passwordHash');
    expect(response.body).not.toContain('12345678');
    expect(repository.audits).toContainEqual({actorUserId:actorId,action:'ADMIN_ACCOUNT_CREATED',entityType:'USER',entityId:stored!.id,metadata:{role:'ADMIN',emailVerified:true,verificationMethod:'ADMIN_PROVISIONED'}});
    const login = await app.inject({method:'POST',url:'/api/auth/login',payload:{email:'new-admin@example.test',password:'12345678'}});
    expect(login.statusCode).toBe(200);
    expect(login.json()).toMatchObject({user:{roles:['ADMIN'],emailVerified:true}});
  });

  it('rejects duplicate normalized email without changing existing account, password or roles', async () => {
    const existing = await repository.createUser({email:'new-admin@example.test',displayName:'Rider',role:'COMMUTER',passwordHash:'old-hash'});
    expect((await create(adminHeaders)).statusCode).toBe(409);
    expect(await repository.findUserById(existing.id)).toEqual(existing);
    expect(repository.audits.some(entry=>entry.action==='ADMIN_ACCOUNT_CREATED')).toBe(false);
  });
});
