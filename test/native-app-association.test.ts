import type { EmailMessage } from '../src/services/email-service.js';
import { describe, expect, it } from 'vitest';
import { buildApp, requestLogSerializer } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MemoryIdentityRepository } from './support/memory-identity-repository.js';

const base = {
  JWT_SECRET: 'fixture-only-secret-with-at-least-32-characters',
  DATABASE_URL: 'postgresql://unused',
  LOG_LEVEL: 'silent',
};
// Synthetic fingerprint; actual approved debug/release fingerprints are runtime allowlist entries.
const hex = 'ab'.repeat(32);
const colon = Array(32).fill('AB').join(':');
const endpoint = '/.well-known/assetlinks.json';

describe('native Android association metadata', () => {
  it('defaults to absent and rejects unsafe signers and wildcard configuration', () => {
    expect(loadConfig(base).commuterAndroidSigningSha256).toEqual([]);
    for (const invalid of ['*', 'a'.repeat(40), 'g'.repeat(64), hex + ',', hex + ':', 'com.other.app']) {
      expect(() => loadConfig({ ...base, COMMUTER_ANDROID_SIGNING_SHA256: invalid })).toThrow('COMMUTER_ANDROID_SIGNING_SHA256');
    }
  });
  it('normalizes and deduplicates exact SHA256 fingerprints', () => {
    expect(loadConfig({ ...base, COMMUTER_ANDROID_SIGNING_SHA256: hex + ',' + colon }).commuterAndroidSigningSha256).toEqual([colon]);
  });
  it('returns generic uncacheable 404 by default', async () => {
    const app = await buildApp({ config: loadConfig(base), repository: new MemoryIdentityRepository() });
    try {
      const response = await app.inject(endpoint);
      expect(response.statusCode).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).not.toContain('com.valryde.commuter');
    } finally { await app.close(); }
  });
  it('returns exact unauthed JSON for explicitly allowed signer, no redirect and no cache', async () => {
    const app = await buildApp({ config: loadConfig({...base, COMMUTER_ANDROID_SIGNING_SHA256: hex}), repository: new MemoryIdentityRepository() });
    try {
      const response = await app.inject(endpoint);
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toMatch(/^application\/json/);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers.location).toBeUndefined();
      expect(response.json()).toEqual([{
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {namespace:'android_app',package_name:'com.valryde.commuter',sha256_cert_fingerprints:[colon]},
      }]);
      expect((await app.inject({method:'HEAD',url:endpoint})).statusCode).toBe(200);
      expect((await app.inject('/api/health')).statusCode).toBe(200);
    } finally { await app.close(); }
  });
  it.each(['/auth/verify-email', '/auth/reset-password', '/account/confirm-email-change'])(
    'never echoes query secret in app logs or fallback response for %s', async (path) => {
      const url = path + '?token=fixture-challenge-do-not-log';
      expect(requestLogSerializer({method:'GET',url,hostname:'example.test',ip:'127.0.0.1'}).url).toBe(path);
      const app = await buildApp({ config: loadConfig(base), repository: new MemoryIdentityRepository() });
      try {
        const response = await app.inject(url);
        expect(response.statusCode).toBe(200);
        expect(response.headers['content-type']).toMatch(/^text\/html/);
        expect(response.body).not.toContain('fixture-challenge');
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.headers['referrer-policy']).toBe('no-referrer');
      } finally { await app.close(); }
    },
  );
});

describe('explicit native email client activation', () => {
  const smtp = {
    ...base, EMAIL_DELIVERY_MODE:'smtp', SMTP_FROM:'fixture@example.test',
    APP_VERIFICATION_URL:'https://legacy.example.test/auth/verify-email',
    APP_PASSWORD_RESET_URL:'https://legacy.example.test/auth/reset-password',
    APP_EMAIL_CHANGE_URL:'https://legacy.example.test/account/confirm-email-change',
    SMTP_HOST:'unused.example.test', SMTP_USER:'fixture@example.test', SMTP_PASS:'fixture-not-a-secret',
  };
  const enabled = {...smtp, COMMUTER_ANDROID_SIGNING_SHA256:hex, COMMUTER_NATIVE_EMAIL_LINKS:'true'};
  it('requires independently enabled SMTP and certificate gate, not just metadata', async () => {
    expect(() => loadConfig({...base, COMMUTER_NATIVE_EMAIL_LINKS:'true', COMMUTER_ANDROID_SIGNING_SHA256:hex})).toThrow('requires');
    expect(() => loadConfig({...smtp, COMMUTER_NATIVE_EMAIL_LINKS:'true'})).toThrow('requires');
    expect(() => loadConfig({...smtp, COMMUTER_NATIVE_EMAIL_LINKS:'yes'})).toThrow('must be true or false');
    const repository = new MemoryIdentityRepository();
    const app = await buildApp({config:loadConfig({...smtp,COMMUTER_ANDROID_SIGNING_SHA256:hex}),repository});
    try {
      for (const path of ['/forgot-password','/resend-verification']) {
        const response = await app.inject({method:'POST',url:'/api/auth'+path,payload:{email:'nobody@example.test',client:'COMMUTER_NATIVE'}});
        expect(response.statusCode).toBe(503);
      }
      const rejected = await app.inject({method:'POST',url:'/api/auth/register',payload:{email:'new@example.test',password:'fixture-password-123',displayName:'Test',role:'COMMUTER',client:'COMMUTER_NATIVE'}});
      expect(rejected.statusCode).toBe(503);
      expect(await repository.findUserByEmail('new@example.test')).toBeNull();
    } finally {await app.close();}
  });
  it('sends only server-selected fragment URLs for native challenges; keeps legacy flow unchanged', async () => {
    const {EmailNotificationService} = await import('../src/services/notification-service.js');
    const config = loadConfig(enabled);
    if (config.email.deliveryMode !== 'smtp') throw new Error('fixture required');
    const messages: EmailMessage[] = [];
    const notifications = new EmailNotificationService({send: async message => {messages.push(message);}},config.email);
    const repository = new MemoryIdentityRepository();
    const app = await buildApp({config,repository,notificationService:notifications,
      googleIdentityService: {verifyIdToken: async () => ({subject:'fixture-google-subject',email:'google-fixture@example.test',displayName:'Google Fixture'})},
    });
    const body = {email:'native@example.test',password:'fixture-password-123',displayName:'Native Commuter',role:'COMMUTER'};
    const native = {client:'COMMUTER_NATIVE'};
    const link = () => new URL(messages.at(-1)!.text.split('\n').find(line => line.startsWith('https://'))!);
    const post = (path:string,payload:object,headers?:Record<string,string>) => app.inject({method:'POST',url:'/api/auth'+path,payload,...(headers ? {headers} : {})});
    try {
      expect((await post('/register',{...body,client:'DRIVER_NATIVE'})).statusCode).toBe(400);
      expect((await post('/register',{...body,...native,role:'DRIVER'})).statusCode).toBe(400);
      expect((await post('/register',{...body,...native})).statusCode).toBe(201);
      const verify = link();
      expect(verify.origin+verify.pathname).toBe('https://valryde-api.vercel.app/auth/verify-email');
      expect(verify.search).toBe('');
      const token = new URLSearchParams(verify.hash.slice(1)).get('token');
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      // The HTTP path cannot include the fragment; bare GET renders a safe page without consuming.
      expect((await app.inject(verify.pathname + verify.search)).statusCode).toBe(200);
      expect((await post('/verify-email',{token})).statusCode).toBe(200);
      const login = await post('/login',{email:body.email,password:body.password});
      expect(login.statusCode).toBe(200);
      const headers={authorization:'Bearer '+login.json<{accessToken:string}>().accessToken};
      expect((await post('/forgot-password',{email:body.email,...native})).statusCode).toBe(202);
      expect(link().origin+link().pathname).toBe('https://valryde-api.vercel.app/auth/reset-password');
      expect(link().search).toBe('');
      expect(link().hash).toMatch(/^#token=/);
      expect((await post('/me/change-email',{email:'new-native@example.test',...native},headers)).statusCode).toBe(202);
      expect(link().origin+link().pathname).toBe('https://valryde-api.vercel.app/account/confirm-email-change');
      expect(link().hash).toMatch(/^#token=/);
      await repository.createUser({email:'unverified@example.test',displayName:'Unverified',passwordHash:null,role:'COMMUTER'});
      expect((await post('/resend-verification',{email:'unverified@example.test',...native})).statusCode).toBe(202);
      expect(link().origin+link().pathname).toBe('https://valryde-api.vercel.app/auth/verify-email');
      await repository.createUser({email:'legacy-driver@example.test',displayName:'Legacy Driver',passwordHash:null,role:'DRIVER'});
      const before=messages.length;
      const nonCommuter = await post('/forgot-password',{email:'legacy-driver@example.test',...native});
      const missing = await post('/forgot-password',{email:'unknown@example.test',...native});
      expect(nonCommuter.statusCode).toBe(202);
      expect(missing.statusCode).toBe(202);
      expect(nonCommuter.json()).toEqual(missing.json());
      expect(messages).toHaveLength(before);
      expect((await post('/forgot-password',{email:'legacy-driver@example.test'})).statusCode).toBe(202);
      expect(link().origin+link().pathname).toBe('https://legacy.example.test/auth/reset-password');
      expect(link().searchParams.get('token')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(link().hash).toBe('');
      // A verified Google-origin account with no password and multiple roles can still select native delivery.
      const google = await post('/google',{idToken:'fixture-token-not-google',role:'COMMUTER'});
      expect(google.statusCode).toBe(200);
      const googleUser = google.json<{user:{id:string}}>().user;
      await repository.addRole(googleUser.id,'DRIVER');
      const dual = await post('/google',{idToken:'fixture-token-not-google',role:'COMMUTER'});
      expect(dual.statusCode).toBe(200);
      const dualHeaders = {authorization:'Bearer '+dual.json<{accessToken:string}>().accessToken};
      expect((await post('/me/change-email',{email:'new-google@example.test',...native},dualHeaders)).statusCode).toBe(202);
      expect(link().origin+link().pathname).toBe('https://valryde-api.vercel.app/account/confirm-email-change');
      expect(link().search).toBe('');
      expect(link().hash).toMatch(/^#token=/);
    } finally {await app.close();}
  });
});
