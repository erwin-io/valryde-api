import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { PgIdentityRepository } from '../src/repositories/pg-identity-repository.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDatabase = databaseUrl ? describe : describe.skip;
describeDatabase('PostgreSQL verified Admin creation', () => {
  const pool = new pg.Pool({ connectionString:databaseUrl, options:`-c search_path=${process.env.TEST_DATABASE_SCHEMA ?? 'dbo'},public` });
  const repository = new PgIdentityRepository(pool);
  afterAll(async () => pool.end());
  it('commits administrator, sole role and audit atomically; rejects duplicate and stale actor', async () => {
    const unique = randomUUID(), actorEmail = `actor-${unique}@example.test`, targetEmail = `target-${unique}@example.test`;
    const actor = await repository.createUser({email:actorEmail,displayName:'Actor',role:'COMMUTER',passwordHash:'test-hash',emailVerifiedAt:new Date()});
    await repository.addRole(actor.id,'ADMIN');
    try {
      const input = {actorId:actor.id, actorCredentialVersion:actor.credentialsVersion, email:targetEmail, displayName:'New Admin',passwordHash:'hashed-password'};
      const target = await repository.createAdministrator(input);
      expect(target).toMatchObject({roles:['ADMIN'],status:'ACTIVE',email:targetEmail,passwordHash:'hashed-password'});
      expect(target.emailVerifiedAt).toBeInstanceOf(Date);
      const audit = await pool.query('SELECT actor_user_id,action,metadata FROM audit_logs WHERE entity_id=$1 AND action=$2',[target.id,'ADMIN_ACCOUNT_CREATED']);
      expect(audit.rows).toEqual([{actor_user_id:actor.id,action:'ADMIN_ACCOUNT_CREATED',metadata:{role:'ADMIN',emailVerified:true,verificationMethod:'ADMIN_PROVISIONED'}}]);
      await expect(repository.createAdministrator({...input,email:actorEmail})).rejects.toMatchObject({statusCode:409});
      expect((await repository.findUserById(actor.id))?.roles).toContain('COMMUTER');
      await expect(repository.createAdministrator({...input,actorCredentialVersion:actor.credentialsVersion+1,email:`stale-${unique}@example.test`})).rejects.toMatchObject({statusCode:401});
      expect(await repository.findUserByEmail(`stale-${unique}@example.test`)).toBeNull();
    } finally {
      await pool.query('DELETE FROM audit_logs WHERE actor_user_id=$1',[actor.id]);
      await pool.query('DELETE FROM users WHERE email IN ($1,$2)',[actorEmail,targetEmail]);
    }
  });
});
