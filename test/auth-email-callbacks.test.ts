import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { AUTH_CALLBACK_ORIGIN, AUTH_CALLBACK_PATHS } from '../src/lib/auth-email-links.js';
import type { EmailMessage } from '../src/services/email-service.js';
import { EmailNotificationService } from '../src/services/notification-service.js';
import { MemoryIdentityRepository } from './support/memory-identity-repository.js';

const config = loadConfig({
  NODE_ENV: 'test', JWT_SECRET: 'fixture-only-secret-with-at-least-32-characters', DATABASE_URL: 'postgresql://unused',
  EMAIL_DELIVERY_MODE: 'smtp', SMTP_HOST: 'unused.example.test', SMTP_USER: 'fixture@example.test',
  SMTP_PASS: 'fixture-not-a-secret', SMTP_FROM: 'fixture@example.test',
  APP_VERIFICATION_URL: AUTH_CALLBACK_ORIGIN + AUTH_CALLBACK_PATHS.VERIFY_EMAIL,
  APP_PASSWORD_RESET_URL: AUTH_CALLBACK_ORIGIN + AUTH_CALLBACK_PATHS.RESET_PASSWORD,
  APP_EMAIL_CHANGE_URL: AUTH_CALLBACK_ORIGIN + AUTH_CALLBACK_PATHS.VERIFY_EMAIL_CHANGE,
});

describe('role-neutral hosted email callbacks', () => {
  it('supports all existing auth challenges through explicit token exchange without sending real mail', async () => {
    if (config.email.deliveryMode !== 'smtp') throw new Error('SMTP fixture required');
    const messages: EmailMessage[] = [];
    const repository = new MemoryIdentityRepository();
    const notificationService = new EmailNotificationService({ send: async message => { messages.push(message); } }, config.email);
    const app = await buildApp({ config, repository, notificationService, logger: false });
    const post = (path: string, payload: object, headers?: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/api/auth' + path, payload, ...(headers ? { headers } : {}) });
    const link = () => new URL(messages.at(-1)!.text.split('\n').find(line => line.startsWith('https://'))!);
    const token = async (path: string) => {
      const url = link();
      expect(url.origin).toBe(AUTH_CALLBACK_ORIGIN);
      expect(url.pathname).toBe(path);
      expect(url.search).toBe('');
      const secret = new URLSearchParams(url.hash.slice(1)).get('token');
      expect(secret).toBeTruthy();
      const get = await app.inject(path);
      expect(get.statusCode).toBe(200);
      expect(get.headers['content-type']).toMatch(/^text\/html/);
      expect(get.headers['cache-control']).toContain('no-store');
      expect(get.headers['content-security-policy']).toContain("default-src 'none'");
      expect(get.headers['content-security-policy']).toContain("form-action 'none'");
      expect(get.headers['content-security-policy']).toContain("connect-src 'self'");
      const nonce = get.headers['content-security-policy']!.toString().match(/script-src 'nonce-([^']+)'/)![1];
      expect(get.body).toContain('<script nonce="' + nonce + '">');
      expect(get.body).not.toContain(secret!);
      const head = await app.inject({ method: 'HEAD', url: path });
      expect(head.statusCode).toBe(200);
      expect(head.body).toBe('');
      return secret;
    };
    try {
      const body = { email: 'commuter@example.test', password: '12345678', displayName: 'Fixture Commuter', role: 'COMMUTER' };
      expect((await post('/register', body)).statusCode).toBe(201);
      const verifyToken = await token(AUTH_CALLBACK_PATHS.VERIFY_EMAIL);
      expect((await post('/login', { email: body.email, password: body.password })).statusCode).toBe(403);
      expect((await post('/verify-email', { token: verifyToken })).statusCode).toBe(200);
      expect((await post('/verify-email', { token: verifyToken })).statusCode).toBe(400);
      expect((await post('/forgot-password', { email: body.email })).statusCode).toBe(202);
      const resetToken = await token(AUTH_CALLBACK_PATHS.RESET_PASSWORD);
      expect((await post('/reset-password', { token: resetToken, password: '1234567' })).statusCode).toBe(400);
      expect((await post('/reset-password', { token: resetToken, password: '87654321' })).statusCode).toBe(204);
      const login = await post('/login', { email: body.email, password: '87654321' });
      expect(login.statusCode).toBe(200);
      const headers = { authorization: 'Bearer ' + login.json<{ accessToken: string }>().accessToken };
      expect((await post('/me/change-email', { email: 'changed@example.test' }, headers)).statusCode).toBe(202);
      const changeToken = await token(AUTH_CALLBACK_PATHS.VERIFY_EMAIL_CHANGE);
      expect((await post('/confirm-email-change', { token: changeToken })).statusCode).toBe(200);
      expect((await post('/login', { email: 'changed@example.test', password: '87654321' })).statusCode).toBe(200);
    } finally { await app.close(); }
  });
});
