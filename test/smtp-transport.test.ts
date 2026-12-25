import nodemailer from 'nodemailer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadConfig } from '../src/config.js';
import { SmtpEmailService } from '../src/services/email-service.js';

const base = {
  NODE_ENV: 'test',
  JWT_SECRET: 'test-only-secret-with-at-least-32-characters',
  DATABASE_URL: 'postgresql://unused',
  SMTP_FROM: 'VALRYDE <sender@example.test>',
  APP_VERIFICATION_URL: 'https://app.example.test/auth/verify-email',
  APP_PASSWORD_RESET_URL: 'https://app.example.test/auth/reset-password',
  APP_EMAIL_CHANGE_URL: 'https://app.example.test/account/confirm-email-change',
};

afterEach(() => vi.restoreAllMocks());

describe('SMTP transport TLS settings', () => {
  it.each([
    { port: '465', secure: true, requireTLS: false },
    { port: '587', secure: false, requireTLS: true },
  ])('uses the configured Gmail port $port with TLS enforced', ({ port, secure, requireTLS }) => {
    const createTransport = vi.spyOn(nodemailer, 'createTransport');
    const config = loadConfig({
      ...base, SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: port,
      SMTP_USER: 'sender@example.test', SMTP_PASS: 'fixture-only',
    }).email;
    if (config.deliveryMode !== 'smtp') throw new Error('SMTP fixture required');
    new SmtpEmailService(config);
    expect(createTransport).toHaveBeenCalledWith({
      host: 'smtp.gmail.com', port: Number(port), secure, requireTLS,
      auth: { user: 'sender@example.test', pass: 'fixture-only' },
    });
  });

  it('permits plain loopback Mailpit only for the test profile', () => {
    const createTransport = vi.spyOn(nodemailer, 'createTransport');
    const config = loadConfig({
      ...base, SMTP_HOST: '127.0.0.1', SMTP_PORT: '1025',
    }).email;
    if (config.deliveryMode !== 'smtp') throw new Error('SMTP fixture required');
    new SmtpEmailService(config);
    expect(createTransport).toHaveBeenCalledWith({
      host: '127.0.0.1', port: 1025, secure: false, requireTLS: false,
    });
  });
});
