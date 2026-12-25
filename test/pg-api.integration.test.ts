import { randomUUID } from 'node:crypto';

import pg from 'pg';
import argon2 from 'argon2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import type {
  AuthNotification,
  NotificationService,
} from '../src/services/notification-service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const databaseSchema = process.env.TEST_DATABASE_SCHEMA ?? 'dbo';
const describeDatabase = databaseUrl === undefined ? describe.skip : describe;

class CaptureNotifications implements NotificationService {
  readonly sent: AuthNotification[] = [];

  async sendAuthChallenge(notification: AuthNotification): Promise<void> {
    this.sent.push(notification);
  }
}

describeDatabase('Fastify API with PostgreSQL', () => {
  const cleanupPool = new pg.Pool({
    connectionString: databaseUrl,
    options: `-c search_path=${databaseSchema},public`,
  });
  const createdUserIds: string[] = [];
  const notifications = new CaptureNotifications();
  const config: AppConfig = {
    environment: 'test',
    host: '127.0.0.1',
    port: 3000,
    logLevel: 'silent',
    corsOrigins: [],
    databaseUrl: databaseUrl ?? 'postgresql://unused',
    databaseSsl: false,
    databaseSchema,
    jwtSecret: 'database-integration-secret-at-least-32-characters',
    jwtIssuer: 'valryde-api-test',
    jwtAudience: 'valryde-test-clients',
    accessTokenTtlSeconds: 900,
    refreshTokenTtlDays: 30,
    authChallengeTtlMinutes: 30,
    authResendCooldownSeconds: 60,
    googleClientIds: [],
    email: { deliveryMode: 'disabled' },
  };
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    app = await buildApp({ config, notificationService: notifications, logger: false });
  });

  afterAll(async () => {
    await app.close();
    if (createdUserIds.length > 0) {
      await cleanupPool.query('DELETE FROM audit_logs WHERE actor_user_id = ANY($1::uuid[])', [
        createdUserIds,
      ]);
      await cleanupPool.query('DELETE FROM drivers WHERE user_id = ANY($1::uuid[])', [createdUserIds]);
      await cleanupPool.query('DELETE FROM operators WHERE owner_user_id = ANY($1::uuid[])', [
        createdUserIds,
      ]);
      await cleanupPool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
    }
    await cleanupPool.end();
  });

  it('enforces Admin email proof in PostgreSQL and revokes existing access and refresh sessions', async () => {
    const email = `admin-email-${randomUUID()}@example.test`;
    const freshEmail = `admin-new-${randomUUID()}@example.test`;
    const created = await cleanupPool.query<{id:string}>(
      'INSERT INTO users(email,password_hash,display_name,email_verified_at) VALUES ($1,$2,$3,now()) RETURNING id',
      [email,await argon2.hash('Demo!123'),'Admin Email Fixture']);
    const id = created.rows[0]!.id;
    createdUserIds.push(id);
    await cleanupPool.query("INSERT INTO user_roles(user_id,role) VALUES ($1,'ADMIN')",[id]);
    const capture = new CaptureNotifications();
    const smtpApp = await buildApp({config:{...config,email:{
      deliveryMode:'smtp',from:'fixture@example.test',verificationOrigin:'https://fixture.example.test/verify',
      passwordResetOrigin:'https://fixture.example.test/reset',emailChangeOrigin:'https://fixture.example.test/confirm',
      smtp:{host:'unused.invalid',port:465,secure:true,requireTLS:false}
    }},notificationService:capture,logger:false});
    try {
      const login = await smtpApp.inject({method:'POST',url:'/api/auth/login',payload:{email,password:'Demo!123'}});
      expect(login.statusCode).toBe(200);
      const tokens = login.json<{accessToken:string;refreshToken:string}>();
      const headers = {authorization:`Bearer ${tokens.accessToken}`};
      const change = (currentPassword:string) => smtpApp.inject({method:'POST',url:'/api/auth/me/change-email',headers,
        payload:{email:freshEmail,currentPassword}});
      expect((await app.inject({method:'POST',url:'/api/auth/me/change-email',headers,payload:{email:freshEmail,currentPassword:'Demo!123'}})).statusCode).toBe(503);
      expect((await change('wrong-password')).statusCode).toBe(401);
      const count = await cleanupPool.query<{count:string}>("SELECT count(*)::text AS count FROM auth_challenges WHERE user_id=$1",[id]);
      expect(count.rows[0]?.count).toBe('0');
      expect((await change('Demo!123')).statusCode).toBe(202);
      const token = capture.sent.at(-1)!.token;
      const confirm = () => smtpApp.inject({method:'POST',url:'/api/auth/confirm-email-change',payload:{token}});
      expect((await confirm()).statusCode).toBe(200);
      expect((await confirm()).statusCode).toBe(400);
      expect((await smtpApp.inject({method:'GET',url:'/api/auth/me',headers})).statusCode).toBe(401);
      expect((await smtpApp.inject({method:'POST',url:'/api/auth/refresh',payload:{refreshToken:tokens.refreshToken}})).statusCode).toBe(401);
      expect((await smtpApp.inject({method:'POST',url:'/api/auth/login',payload:{email:freshEmail,password:'Demo!123'}})).statusCode).toBe(200);
    } finally {await smtpApp.close();}
  });

  it('runs registration, verification, login, profile, and RBAC through dbo', async () => {
    const email = `api-driver-${randomUUID()}@example.com`;
    expect((await app.inject({
      method: 'POST', url: '/api/auth/register',
      payload: { email, password: '1234567', displayName: 'PostgreSQL Driver', role: 'DRIVER' },
    })).statusCode).toBe(400);
    const registration = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email,
        password: '12345678',
        displayName: 'PostgreSQL Driver',
        role: 'DRIVER',
      },
    });
    expect(registration.statusCode).toBe(201);
    const registeredUser = registration.json<{ user: { id: string } }>().user;
    createdUserIds.push(registeredUser.id);

    const verification = notifications.sent.find(
      (item) => item.type === 'VERIFY_EMAIL' && item.email === email,
    );
    expect(verification).toBeDefined();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/verify-email',
          payload: { token: verification?.token },
        })
      ).statusCode,
    ).toBe(200);

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: '12345678' },
    });
    expect(login.statusCode).toBe(200);
    const accessToken = login.json<{ accessToken: string }>().accessToken;

    const profile = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(profile.statusCode).toBe(200);
    expect(profile.json<{ user: { email: string; roles: string[] } }>().user).toMatchObject({
      email,
      roles: ['DRIVER'],
    });

    const adminUsers = await app.inject({
      method: 'GET',
      url: '/api/admin/users',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(adminUsers.statusCode).toBe(403);
  });
});
