import argon2 from 'argon2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import type { PublicUser } from '../src/domain/identity.js';
import { randomToken, tokenHash } from '../src/lib/crypto.js';
import type { GoogleIdentityService } from '../src/services/google-identity-service.js';
import type {
  AuthNotification,
  NotificationService,
} from '../src/services/notification-service.js';
import { MemoryIdentityRepository } from './support/memory-identity-repository.js';

const config: AppConfig = {
  environment: 'test',
  host: '127.0.0.1',
  port: 3000,
  logLevel: 'silent',
  corsOrigins: [],
  databaseUrl: 'postgresql://unused',
  databaseSsl: false,
  databaseSchema: 'dbo',
  jwtSecret: 'test-only-secret-with-at-least-32-characters',
  jwtIssuer: 'valryde-api-test',
  jwtAudience: 'valryde-test-clients',
  accessTokenTtlSeconds: 900,
  refreshTokenTtlDays: 30,
  authChallengeTtlMinutes: 30,
  authResendCooldownSeconds: 60,
  googleClientIds: ['test-client'],
  email: { deliveryMode: 'disabled' },
};

class CaptureNotifications implements NotificationService {
  readonly sent: AuthNotification[] = [];
  fail = false;
  async sendAuthChallenge(notification: AuthNotification): Promise<void> {
    if (this.fail) throw new Error('temporary provider outage');
    this.sent.push(notification);
  }
}

const googleIdentity: GoogleIdentityService = {
  async verifyIdToken(idToken) {
    if (idToken !== 'valid-google-token-for-test') throw new Error('invalid');
    return { subject: 'google-subject-1', email: 'google@example.com', displayName: 'Google User' };
  },
};

describe('authentication and RBAC', () => {
  let repository: MemoryIdentityRepository;
  let notifications: CaptureNotifications;
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    repository = new MemoryIdentityRepository();
    notifications = new CaptureNotifications();
    app = await buildApp({
      config,
      repository,
      notificationService: notifications,
      googleIdentityService: googleIdentity,
      logger: false,
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it('allows an existing verified Admin to log in with an eight-character password', async () => {
    const admin = await repository.createUser({
      email: 'bootstrap-admin@example.test',
      passwordHash: await argon2.hash('Demo!123'),
      displayName: 'Admin',
      role: 'COMMUTER',
      emailVerifiedAt: new Date(),
    });
    await repository.addRole(admin.id, 'ADMIN');
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'bootstrap-admin@example.test', password: 'Demo!123' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ user: { roles: string[] } }>().user.roles).toContain('ADMIN');
  });

  async function adminLogin() {
    const user = await repository.createUser({
      email: 'profile-admin@example.test', passwordHash: await argon2.hash('Demo!123'),
      displayName: 'Profile Admin', role: 'COMMUTER', emailVerifiedAt: new Date(),
    });
    await repository.addRole(user.id, 'ADMIN');
    const login = await app.inject({ method: 'POST', url: '/api/auth/login',
      payload: { email: user.email, password: 'Demo!123' } });
    expect(login.statusCode).toBe(200);
    const tokens = login.json<{accessToken: string; refreshToken: string}>();
    return { user, tokens, headers: { authorization: `Bearer ${tokens.accessToken}` } };
  }

  it('accepts an eight-character Admin password, rejects seven, verifies the current password and revokes sessions', async () => {
    const {user, tokens, headers} = await adminLogin();
    const change = (currentPassword: string, newPassword: string) =>
      app.inject({ method: 'POST', url: '/api/auth/me/change-password', headers, payload: { currentPassword, newPassword } });
    expect((await change('Demo!123', '1234567')).statusCode).toBe(400);
    expect((await change('Demo!123', 'x'.repeat(129))).statusCode).toBe(400);
    expect((await change('incorrect', '12345678')).statusCode).toBe(401);
    expect((await change('Demo!123', '12345678')).statusCode).toBe(204);
    expect((await app.inject({method:'GET',url:'/api/auth/me',headers})).statusCode).toBe(401);
    expect((await app.inject({method:'POST',url:'/api/auth/refresh',payload:{refreshToken:tokens.refreshToken}})).statusCode).toBe(401);
    expect((await app.inject({method:'POST',url:'/api/auth/login',payload:{email:user.email,password:'12345678'}})).statusCode).toBe(200);
  });

  it.each(['COMMUTER', 'DRIVER', 'OPERATOR'] as const)(
    '%s accepts eight-character registration, change and recovery, rejects seven or 129',
    async (role) => {
      const email = `${role.toLowerCase()}-password-policy@example.test`;
      const data = { email, displayName: 'Password fixture', role };
      const register = (password: string) => app.inject({
        method: 'POST', url: '/api/auth/register', payload: { ...data, password },
      });
      expect((await register('1234567')).statusCode).toBe(400);
      expect((await register('x'.repeat(129))).statusCode).toBe(400);
      expect(await repository.findUserByEmail(email)).toBeNull();
      expect((await register('12345678')).statusCode).toBe(201);
      const verification = notifications.sent.find(item => item.type === 'VERIFY_EMAIL');
      expect(verification).toBeDefined();
      expect((await app.inject({
        method: 'POST', url: '/api/auth/verify-email', payload: { token: verification!.token },
      })).statusCode).toBe(200);
      const login = (password: string) => app.inject({
        method: 'POST', url: '/api/auth/login', payload: { email, password },
      });
      const signedIn = await login('12345678');
      expect(signedIn.statusCode).toBe(200);
      const tokens = signedIn.json<{ accessToken: string; refreshToken: string }>();
      const headers = { authorization: `Bearer ${tokens.accessToken}` };
      const change = (currentPassword: string, newPassword: string) => app.inject({
        method: 'POST', url: '/api/auth/me/change-password', headers, payload: { currentPassword, newPassword },
      });
      expect((await change('12345678', '1234567')).statusCode).toBe(400);
      expect((await change('12345678', 'x'.repeat(129))).statusCode).toBe(400);
      expect((await change('wrong', 'abcdefgh')).statusCode).toBe(401);
      expect((await change('12345678', 'abcdefgh')).statusCode).toBe(204);
      expect((await app.inject({ method: 'POST', url: '/api/auth/refresh', payload: { refreshToken: tokens.refreshToken } })).statusCode).toBe(401);
      expect((await login('abcdefgh')).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/api/auth/forgot-password', payload: { email } })).statusCode).toBe(202);
      const reset = notifications.sent.find(item => item.type === 'RESET_PASSWORD');
      expect(reset).toBeDefined();
      const resetPassword = (password: string) => app.inject({
        method: 'POST', url: '/api/auth/reset-password', payload: { token: reset!.token, password },
      });
      expect((await resetPassword('1234567')).statusCode).toBe(400);
      expect((await resetPassword('x'.repeat(129))).statusCode).toBe(400);
      expect((await resetPassword('87654321')).statusCode).toBe(204);
      expect((await resetPassword('23456789')).statusCode).toBe(400);
      expect((await login('87654321')).statusCode).toBe(200);
    },
  );

  it('allows Admin recovery with eight characters; short attempts do not consume the challenge', async () => {
    const { user, tokens } = await adminLogin();
    expect((await app.inject({ method: 'POST', url: '/api/auth/forgot-password', payload: { email: user.email } })).statusCode).toBe(202);
    const reset = notifications.sent.find(item => item.type === 'RESET_PASSWORD');
    expect(reset).toBeDefined();
    const recover = (password: string) => app.inject({
      method: 'POST', url: '/api/auth/reset-password', payload: { token: reset!.token, password },
    });
    expect((await recover('1234567')).statusCode).toBe(400);
    expect((await recover('x'.repeat(129))).statusCode).toBe(400);
    expect((await recover('87654321')).statusCode).toBe(204);
    expect((await recover('23456789')).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/auth/refresh', payload: { refreshToken: tokens.refreshToken } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: user.email, password: '87654321' } })).statusCode).toBe(200);
  });

  it('does not lock out existing short credentials or impose the new minimum on current-password proof', async () => {
    const user = await repository.createUser({
      email: 'legacy-credential@example.test', passwordHash: await argon2.hash('old1234'),
      displayName: 'Legacy', role: 'COMMUTER', emailVerifiedAt: new Date(),
    });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: user.email, password: 'old1234' } });
    expect(login.statusCode).toBe(200);
    const headers = { authorization: `Bearer ${login.json<{ accessToken: string }>().accessToken}` };
    expect((await app.inject({ method: 'POST', url: '/api/auth/me/change-password', headers, payload: { currentPassword: 'old1234', newPassword: '12345678' } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: user.email, password: '12345678' } })).statusCode).toBe(200);
  });

  async function enableCapturedEmail() {
    await app.close();
    app = await buildApp({ config: { ...config, email: {
      deliveryMode: 'smtp', from: 'fixture@example.test', verificationOrigin: 'https://fixture.example.test/verify',
      passwordResetOrigin: 'https://fixture.example.test/reset', emailChangeOrigin: 'https://fixture.example.test/confirm',
      smtp: { host: 'unused.invalid', port: 465, secure: true, requireTLS: false },
    } }, repository, notificationService: notifications, googleIdentityService: googleIdentity, logger: false });
  }

  it('denies Admin email change while delivery is disabled without creating a challenge or sending', async () => {
    const {user, headers} = await adminLogin();
    const response = await app.inject({ method: 'POST', url: '/api/auth/me/change-email', headers,
      payload: { email: 'new@example.test', currentPassword: 'Demo!123' } });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({error: {code: 'EMAIL_DELIVERY_UNAVAILABLE'}});
    expect(await repository.findActiveChallenge(user.id, 'VERIFY_EMAIL_CHANGE')).toBeNull();
    expect(notifications.sent).toHaveLength(0);
  });

  it('requires current Admin password, confirms only the new mailbox and invalidates all old sessions', async () => {
    await enableCapturedEmail();
    const {user, tokens, headers} = await adminLogin();
    const second = await app.inject({method:'POST', url:'/api/auth/login', payload:{email:user.email,password:'Demo!123'}});
    const other = second.json<{accessToken:string;refreshToken:string}>();
    const change = (payload:object) => app.inject({method:'POST',url:'/api/auth/me/change-email',headers,payload});
    expect((await change({email:'new@example.test'})).statusCode).toBe(400);
    const wrong = await change({email:'new@example.test',currentPassword:'wrong-password'});
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toMatchObject({error:{code:'INVALID_CREDENTIALS'}});
    expect(notifications.sent).toHaveLength(0);
    expect(await repository.findActiveChallenge(user.id,'VERIFY_EMAIL_CHANGE')).toBeNull();
    expect((await change({email:'new@example.test',currentPassword:'Demo!123',client:'COMMUTER_NATIVE'})).statusCode).toBe(403);
    expect((await change({email:'NEW@example.test',currentPassword:'Demo!123'})).statusCode).toBe(202);
    expect((await repository.findUserById(user.id))?.email).toBe(user.email);
    expect((await change({email:'other@example.test',currentPassword:'Demo!123'})).statusCode).toBe(429);
    expect(notifications.sent).toHaveLength(1);
    expect(notifications.sent[0]).toMatchObject({type:'VERIFY_EMAIL_CHANGE',email:'new@example.test'});
    const token = notifications.sent[0]!.token;
    expect(token).toMatch(/^admin-email-v1\.\d+\.[A-Za-z0-9_-]{43}$/);
    const confirm = (value:string) => app.inject({method:'POST',url:'/api/auth/confirm-email-change',payload:{token:value}});
    expect((await confirm(token.replace('admin-email-v1.', 'admin-email-v1.999'))).statusCode).toBe(400);
    expect((await confirm(token)).statusCode).toBe(200);
    expect((await confirm(token)).statusCode).toBe(400);
    for (const old of [tokens,other]) {
      expect((await app.inject({method:'GET',url:'/api/auth/me',headers:{authorization:`Bearer ${old.accessToken}`}})).statusCode).toBe(401);
      expect((await app.inject({method:'POST',url:'/api/auth/refresh',payload:{refreshToken:old.refreshToken}})).statusCode).toBe(401);
    }
    expect((await app.inject({method:'POST',url:'/api/auth/login',payload:{email:'new@example.test',password:'Demo!123'}})).statusCode).toBe(200);
  });

  it('rejects legacy unproved Admin tokens and proof following password change without affecting mobile contracts', async () => {
    await enableCapturedEmail();
    const {user,headers} = await adminLogin();
    const legacy = randomToken();
    await repository.createChallenge({userId:user.id,email:'legacy@example.test',pendingEmail:'legacy@example.test',
      type:'VERIFY_EMAIL_CHANGE',tokenHash:tokenHash(legacy),expiresAt:new Date(Date.now()+60000)});
    const confirm = (token:string) => app.inject({method:'POST',url:'/api/auth/confirm-email-change',payload:{token}});
    expect((await confirm(legacy)).statusCode).toBe(400);
    expect((await app.inject({method:'POST',url:'/api/auth/me/change-email',headers,
      payload:{email:'new@example.test',currentPassword:'Demo!123'}})).statusCode).toBe(202);
    const proof = notifications.sent.at(-1)!.token;
    expect((await app.inject({method:'POST',url:'/api/auth/me/change-password',headers,
      payload:{currentPassword:'Demo!123',newPassword:'new-strong-password'}})).statusCode).toBe(204);
    expect((await confirm(proof)).statusCode).toBe(400);
    expect((await repository.findUserById(user.id))?.email).toBe(user.email);
    const mobile = await registeredLogin();
    expect((await app.inject({method:'POST',url:'/api/auth/me/change-email',headers:{authorization:`Bearer ${mobile.accessToken}`},
      payload:{email:'mobile-new@example.test'}})).statusCode).toBe(202);
    expect((await confirm(notifications.sent.at(-1)!.token)).statusCode).toBe(200);
  });

  it('invalidates an undelivered Admin confirmation and rate-limits repeated password proofs', async () => {
    await enableCapturedEmail();
    const {user,headers} = await adminLogin();
    notifications.fail = true;
    const change = (currentPassword:string) => app.inject({method:'POST',url:'/api/auth/me/change-email',headers,
      payload:{email:'new@example.test',currentPassword}});
    expect((await change('Demo!123')).statusCode).toBe(503);
    expect(await repository.findActiveChallenge(user.id,'VERIFY_EMAIL_CHANGE')).toBeNull();
    for (let attempt=0;attempt<4;attempt++) expect((await change('wrong-password')).statusCode).toBe(401);
    expect((await change('Demo!123')).statusCode).toBe(429);
  });

  it('registers, verifies, logs in, and returns the own profile', async () => {
    const registration = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'commuter@example.com',
        password: 'correct-horse-battery-staple',
        displayName: 'Test Commuter',
        role: 'COMMUTER',
      },
    });
    expect(registration.statusCode).toBe(201);

    const verification = notifications.sent.find((item) => item.type === 'VERIFY_EMAIL');
    expect(verification).toBeDefined();
    const verify = await app.inject({
      method: 'POST',
      url: '/api/auth/verify-email',
      payload: { token: verification?.token },
    });
    expect(verify.statusCode).toBe(200);

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'commuter@example.com', password: 'correct-horse-battery-staple' },
    });
    expect(login.statusCode).toBe(200);
    const tokens = login.json<{ accessToken: string; refreshToken: string }>();

    const profile = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${tokens.accessToken}` },
    });
    expect(profile.statusCode).toBe(200);
    expect(profile.json<{ user: { email: string } }>().user.email).toBe('commuter@example.com');
  });

  it('allows only Admins to invite and edit Operator accounts without setting a password', async () => {
    const url = '/api/admin/operators/invitations';
    const payload = { email: 'invited@example.com', displayName: ' Invited Operator ' };
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
    const normal = await registeredLogin();
    expect((await app.inject({ method: 'POST', url, payload, headers: {
      authorization: `Bearer ${normal.accessToken}`,
    } })).statusCode).toBe(403);

    const admin = await repository.createUser({
      email: 'operator-admin@example.com', passwordHash: null, displayName: 'Administrator',
      role: 'COMMUTER', emailVerifiedAt: new Date(),
    });
    const elevated = await repository.addRole(admin.id, 'ADMIN');
    const headers = { authorization: `Bearer ${app.jwt.sign({
      sub: admin.id, type: 'access', ver: elevated.credentialsVersion, roles: elevated.roles,
    })}` };
    const attemptedRole = await app.inject({ method: 'POST', url, headers,
      payload: { email: 'fixed-role@example.com', displayName: 'Fixed Role', role: 'ADMIN' },
    });
    expect(attemptedRole.statusCode).toBe(201);
    expect(attemptedRole.json()).toMatchObject({ user: { roles: ['OPERATOR'] } });
    expect((await app.inject({ method: 'POST', url, headers, payload: { ...payload, displayName: '  ' } })).statusCode).toBe(400);
    const invitation = await app.inject({ method: 'POST', url, headers, payload });
    expect(invitation.statusCode).toBe(201);
    const response = invitation.json<{ user: { id: string; displayName: string; roles: string[]; emailVerified: boolean }; verificationEmail: string }>();
    expect(response).toMatchObject({
      user: { displayName: 'Invited Operator', roles: ['OPERATOR'], emailVerified: false },
      verificationEmail: 'SUBMITTED',
    });
    expect((await repository.findUserById(response.user.id))?.passwordHash).toBeNull();
    expect((await app.inject({ method: 'POST', url, headers, payload })).statusCode).toBe(409);

    const verification = notifications.sent.find((item) => item.email === payload.email);
    expect(verification?.type).toBe('VERIFY_EMAIL');
    expect((await app.inject({ method: 'POST', url: '/api/auth/verify-email',
      payload: { token: verification?.token },
    })).statusCode).toBe(200);
    await app.inject({ method: 'POST', url: '/api/auth/forgot-password', payload: { email: payload.email } });
    const reset = notifications.sent.find((item) => item.email === payload.email && item.type === 'RESET_PASSWORD');
    expect((await app.inject({ method: 'POST', url: '/api/auth/reset-password',
      payload: { token: reset?.token, password: 'invited-operator-strong-password' },
    })).statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url: '/api/auth/login',
      payload: { email: payload.email, password: 'invited-operator-strong-password' },
    })).statusCode).toBe(200);

    const edit = await app.inject({ method: 'PATCH', url: `/api/admin/operators/accounts/${response.user.id}`,
      headers, payload: { displayName: 'Updated Operator' },
    });
    expect(edit.statusCode).toBe(200);
    expect(edit.json()).toMatchObject({ user: { displayName: 'Updated Operator', emailVerified: true } });
    expect((await app.inject({ method: 'PATCH', url: `/api/admin/operators/accounts/${admin.id}`,
      headers, payload: { displayName: 'Must not update' },
    })).statusCode).toBe(404);

    notifications.fail = true;
    const unavailable = await app.inject({ method: 'POST', url, headers,
      payload: { email: 'outage@example.com', displayName: 'Waiting Operator' },
    });
    expect(unavailable.statusCode).toBe(201);
    expect(unavailable.json()).toMatchObject({ verificationEmail: 'NOT_SUBMITTED', user: { emailVerified: false } });
  });

  it('rotates refresh tokens and revokes the family when an old token is replayed', async () => {
    const tokens = await registeredLogin();
    const firstRefresh = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: tokens.refreshToken },
    });
    expect(firstRefresh.statusCode).toBe(200);
    const replacement = firstRefresh.json<{ refreshToken: string }>();

    const replay = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: tokens.refreshToken },
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json<{ error: { code: string } }>().error.code).toBe('SESSION_REVOKED');

    const revokedReplacement = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: replacement.refreshToken },
    });
    expect(revokedReplacement.statusCode).toBe(401);
  });

  it('denies a commuter access to Admin user management', async () => {
    const tokens = await registeredLogin();
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/users',
      headers: { authorization: `Bearer ${tokens.accessToken}` },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('FORBIDDEN');
    const detail = await app.inject({ method: 'GET', url: '/api/admin/users/00000000-0000-4000-8000-000000000000', headers: { authorization: `Bearer ${tokens.accessToken}` } });
    expect(detail.statusCode).toBe(403);
  });

  it('bounds Admin directory reads, combines role/status/search and preserves all roles', async () => {
    type Page = { users: PublicUser[]; pagination: { page: number; pageSize: number; total: number; totalPages: number } };
    const admin = await repository.createUser({ email: 'fixture-admin@example.test', passwordHash: 'test-only', displayName: 'Admin', role: 'COMMUTER', emailVerifiedAt: new Date() });
    const actor = await repository.addRole(admin.id, 'ADMIN');
    const headers = { authorization: `Bearer ${app.jwt.sign({ sub: actor.id, roles: actor.roles, ver: actor.credentialsVersion, type: 'access' })}` };
    const dual = await repository.createUser({ email: 'dual@example.test', passwordHash: 'test-only', displayName: 'Dual Rider', role: 'COMMUTER' });
    await repository.addRole(dual.id, 'DRIVER');
    await repository.updateStatus(dual.id, 'DISABLED');
    for (let i = 0; i < 30; i++) await repository.createUser({ email: `fixture-${i}@example.test`, passwordHash: 'test-only', displayName: `Rider ${i}`, role: 'COMMUTER' });
    const first = await app.inject({ method: 'GET', url: '/api/admin/users', headers });
    expect(first.statusCode).toBe(200);
    expect(first.json<Page>().users).toHaveLength(25);
    expect(first.json<Page>().pagination).toEqual({ page: 1, pageSize: 25, total: 32, totalPages: 2 });
    const second = await app.inject({ method: 'GET', url: '/api/admin/users?page=2&pageSize=25', headers });
    expect(second.json<Page>().users).toHaveLength(7);
    expect(new Set([...first.json<Page>().users, ...second.json<Page>().users].map((u: { id: string }) => u.id)).size).toBe(32);
    const filtered = await app.inject({ method: 'GET', url: '/api/admin/users?role=COMMUTER&status=DISABLED&q=DUAL', headers });
    expect(filtered.json<Page>().pagination.total).toBe(1);
    expect(filtered.json<Page>().users[0]?.roles).toEqual(expect.arrayContaining(['COMMUTER', 'DRIVER']));
    expect(filtered.json<Page>().users[0]).not.toHaveProperty('passwordHash');
    const admins = await app.inject({ method: 'GET', url: '/api/admin/users?role=ADMIN', headers });
    expect(admins.json<Page>().users).toHaveLength(1);
    const detail = await app.inject({ method: 'GET', url: `/api/admin/users/${dual.id}`, headers });
    expect(detail.statusCode).toBe(200);
    expect(detail.json<{ user: PublicUser }>().user.id).toBe(dual.id);
    expect(detail.json<{ user: PublicUser }>().user).not.toHaveProperty('passwordHash');
    expect((await app.inject({ method: 'GET', url: '/api/admin/users/00000000-0000-4000-8000-000000000000', headers })).statusCode).toBe(404);
    for (const query of ['page=0', 'page=1000001', 'pageSize=101', 'role=UNKNOWN', 'status=UNKNOWN', 'q=' + 'x'.repeat(255)]) {
      expect((await app.inject({ method: 'GET', url: '/api/admin/users?' + query, headers })).statusCode).toBe(400);
    }
    const noAccess = await app.inject({ method: 'GET', url: `/api/admin/users/${dual.id}` });
    expect(noAccess.statusCode).toBe(401);
  });

  it('lets an Admin disable a user and invalidates that user access token', async () => {
    const tokens = await registeredLogin();
    const target = await repository.findUserByEmail('user@example.com');
    expect(target).not.toBeNull();

    const admin = await repository.createUser({
      email: 'admin@example.com',
      passwordHash: await argon2.hash('admin-password-for-tests'),
      displayName: 'Admin',
      role: 'COMMUTER',
      emailVerifiedAt: new Date(),
    });
    await repository.addRole(admin.id, 'ADMIN');
    const currentAdmin = await repository.findUserById(admin.id);
    expect(currentAdmin).not.toBeNull();
    const adminToken = app.jwt.sign({
      sub: admin.id,
      roles: currentAdmin?.roles ?? [],
      ver: currentAdmin?.credentialsVersion ?? 1,
      type: 'access',
    });

    const disable = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${target?.id}/status`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { status: 'DISABLED' },
    });
    expect(disable.statusCode).toBe(200);

    const profile = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${tokens.accessToken}` },
    });
    expect(profile.statusCode).toBe(401);
    expect(profile.json<{ error: { code: string } }>().error.code).toBe('SESSION_REVOKED');
  });

  it('creates a local verified user from a valid Google identity', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/google',
      payload: { idToken: 'valid-google-token-for-test', role: 'DRIVER' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ user: unknown }>().user).toMatchObject({
      email: 'google@example.com',
      emailVerified: true,
      roles: ['DRIVER'],
    });
  });

  it('resends verification generically, enforces cooldown, and supersedes the old token', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'pending@example.com',
        password: 'correct-horse-battery-staple',
        displayName: 'Pending User',
        role: 'DRIVER',
      },
    });
    const first = notifications.sent.at(-1);
    expect(first).toBeDefined();

    const cooldown = await app.inject({
      method: 'POST',
      url: '/api/auth/resend-verification',
      payload: { email: 'pending@example.com' },
    });
    expect(cooldown.statusCode).toBe(202);
    expect(notifications.sent).toHaveLength(1);

    const user = await repository.findUserByEmail('pending@example.com');
    repository.ageActiveChallenge(user!.id, 'VERIFY_EMAIL', 61_000);
    const resent = await app.inject({
      method: 'POST',
      url: '/api/auth/resend-verification',
      payload: { email: 'pending@example.com' },
    });
    expect(resent.statusCode).toBe(202);
    expect(notifications.sent).toHaveLength(2);

    const superseded = await app.inject({
      method: 'POST',
      url: '/api/auth/verify-email',
      payload: { token: first!.token },
    });
    expect(superseded.statusCode).toBe(400);
    const current = await app.inject({
      method: 'POST',
      url: '/api/auth/verify-email',
      payload: { token: notifications.sent.at(-1)!.token },
    });
    expect(current.statusCode).toBe(200);
  });

  it('rejects invalid, expired, and consumed verification tokens', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'challenge@example.com',
        password: 'correct-horse-battery-staple',
        displayName: 'Challenge User',
        role: 'COMMUTER',
      },
    });
    const token = notifications.sent.at(-1)!.token;
    const invalid = await app.inject({
      method: 'POST', url: '/api/auth/verify-email', payload: { token: 'not-a-valid-token-value' },
    });
    expect(invalid.statusCode).toBe(400);

    repository.expireChallenge(tokenHash(token));
    const expired = await app.inject({
      method: 'POST', url: '/api/auth/verify-email', payload: { token },
    });
    expect(expired.statusCode).toBe(400);

    repository.ageActiveChallenge((await repository.findUserByEmail('challenge@example.com'))!.id, 'VERIFY_EMAIL', 61_000);
    await app.inject({
      method: 'POST', url: '/api/auth/resend-verification', payload: { email: 'challenge@example.com' },
    });
    const replacement = notifications.sent.at(-1)!.token;
    expect((await app.inject({ method: 'POST', url: '/api/auth/verify-email', payload: { token: replacement } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/auth/verify-email', payload: { token: replacement } })).statusCode).toBe(400);
  });

  it('keeps registration and generic recovery retry-safe during provider failure', async () => {
    notifications.fail = true;
    const registration = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'outage@example.com',
        password: 'correct-horse-battery-staple',
        displayName: 'Outage User',
        role: 'OPERATOR',
      },
    });
    expect(registration.statusCode).toBe(201);
    expect(await repository.findUserByEmail('outage@example.com')).not.toBeNull();
    expect(repository.audits.some((entry) => entry.action === 'AUTH_EMAIL_DELIVERY_FAILED')).toBe(true);

    const recovery = await app.inject({
      method: 'POST', url: '/api/auth/forgot-password', payload: { email: 'outage@example.com' },
    });
    const unknown = await app.inject({
      method: 'POST', url: '/api/auth/forgot-password', payload: { email: 'unknown@example.com' },
    });
    expect(recovery.statusCode).toBe(202);
    expect(unknown.statusCode).toBe(202);
    expect(recovery.json()).toEqual(unknown.json());

    notifications.fail = false;
    const retry = await app.inject({
      method: 'POST', url: '/api/auth/resend-verification', payload: { email: 'outage@example.com' },
    });
    expect(retry.statusCode).toBe(202);
    expect(notifications.sent.at(-1)?.type).toBe('VERIFY_EMAIL');
  });

  it('delivers retry-safe password recovery and rejects expired or consumed reset tokens', async () => {
    const originalPassword = 'correct-horse-battery-staple';
    await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'recovery@example.com',
        password: originalPassword,
        displayName: 'Recovery User',
        role: 'COMMUTER',
      },
    });
    const verification = notifications.sent.at(-1)!;
    await app.inject({
      method: 'POST', url: '/api/auth/verify-email', payload: { token: verification.token },
    });

    await app.inject({
      method: 'POST', url: '/api/auth/forgot-password', payload: { email: 'recovery@example.com' },
    });
    const firstReset = notifications.sent.at(-1)!;
    expect(firstReset.type).toBe('RESET_PASSWORD');
    await app.inject({
      method: 'POST', url: '/api/auth/forgot-password', payload: { email: 'recovery@example.com' },
    });
    expect(notifications.sent.filter((item) => item.type === 'RESET_PASSWORD')).toHaveLength(1);

    repository.expireChallenge(tokenHash(firstReset.token));
    expect((await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      payload: { token: firstReset.token, password: 'replacement-password-one' },
    })).statusCode).toBe(400);

    await app.inject({
      method: 'POST', url: '/api/auth/forgot-password', payload: { email: 'recovery@example.com' },
    });
    const replacement = notifications.sent.at(-1)!;
    expect((await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      payload: { token: replacement.token, password: 'replacement-password-two' },
    })).statusCode).toBe(204);
    expect((await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      payload: { token: replacement.token, password: 'replacement-password-three' },
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'recovery@example.com', password: 'replacement-password-two' },
    })).statusCode).toBe(200);
  });

  async function registeredLogin(): Promise<{ accessToken: string; refreshToken: string }> {
    await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'user@example.com',
        password: 'correct-horse-battery-staple',
        displayName: 'Test User',
        role: 'COMMUTER',
      },
    });
    const verification = notifications.sent.find((item) => item.type === 'VERIFY_EMAIL');
    await app.inject({
      method: 'POST',
      url: '/api/auth/verify-email',
      payload: { token: verification?.token },
    });
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'user@example.com', password: 'correct-horse-battery-staple' },
    });
    return login.json();
  }
});
