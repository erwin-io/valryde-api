import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';

const base = {
  JWT_SECRET: 'test-only-secret-with-at-least-32-characters',
  DATABASE_URL: 'postgresql://unused',
};

describe('CORS_ORIGINS', () => {
  it('accepts exact origins including the Capacitor https://localhost origin', () => {
    const config = loadConfig({
      ...base,
      CORS_ORIGINS: 'http://localhost:4200, http://localhost:8100,https://localhost,capacitor://localhost',
    });

    expect(config.corsOrigins).toEqual([
      'http://localhost:4200',
      'http://localhost:8100',
      'https://localhost',
      'capacitor://localhost',
    ]);
  });

  it.each(['*', 'https://localhost/', 'https://localhost/app', 'localhost:4200', 'null', 'capacitor://evil.example', 'capacitor://localhost/', 'capacitor://localhost:1234'])(
    'rejects %s',
    (origin) => {
      expect(() => loadConfig({ ...base, CORS_ORIGINS: origin })).toThrow(
        'CORS_ORIGINS entry is not an exact origin',
      );
    },
  );
});

const emailBase = {
  ...base,
  SMTP_FROM: 'VALRYDE <sender@example.com>',
  APP_VERIFICATION_URL: 'https://app.example.com/auth/verify-email',
  APP_PASSWORD_RESET_URL: 'https://app.example.com/auth/reset-password',
  APP_EMAIL_CHANGE_URL: 'https://app.example.com/account/confirm-email-change',
};

describe('SMTP configuration profiles', () => {
  it('loads an authenticated implicit-TLS provider profile', () => {
    const config = loadConfig({
      ...emailBase,
      SMTP_HOST: 'smtp.example.com',
      SMTP_PORT: '465',
      SMTP_USER: 'sender@example.com',
      SMTP_PASS: 'runtime-secret-not-used-by-this-test',
    });

    expect(config.email).toEqual({
      deliveryMode: 'smtp',
      from: 'VALRYDE <sender@example.com>',
      verificationOrigin: 'https://app.example.com/auth/verify-email',
      passwordResetOrigin: 'https://app.example.com/auth/reset-password',
      emailChangeOrigin: 'https://app.example.com/account/confirm-email-change',
      smtp: {
        host: 'smtp.example.com',
        port: 465,
        secure: true,
        requireTLS: false,
        user: 'sender@example.com',
        password: 'runtime-secret-not-used-by-this-test',
      },
    });
  });

  it('infers required STARTTLS on the default Gmail port without an explicit delivery mode', () => {
    expect(loadConfig({
      ...emailBase, SMTP_HOST: 'smtp.gmail.com', SMTP_USER: 'sender@example.com',
      SMTP_PASS: 'fixture-only', NODE_ENV: 'production',
    }).email).toMatchObject({
      deliveryMode: 'smtp', smtp: { host: 'smtp.gmail.com', port: 587, secure: false, requireTLS: true },
    });
  });

  it('keeps the explicit disabled override and an empty configuration inactive', () => {
    expect(loadConfig(base).email).toEqual({ deliveryMode: 'disabled' });
    expect(loadConfig({ ...emailBase, SMTP_HOST: 'smtp.gmail.com', EMAIL_DELIVERY_MODE: 'disabled' }).email)
      .toEqual({ deliveryMode: 'disabled' });
  });

  it('rejects a remote SMTP host without credentials and partial provider configuration', () => {
    expect(() => loadConfig({ ...emailBase, SMTP_HOST: 'smtp.gmail.com' }))
      .toThrow('SMTP_USER and SMTP_PASS are required for authenticated SMTP');
    expect(() => loadConfig({ ...base, SMTP_USER: 'sender@example.com' }))
      .toThrow('SMTP_HOST is required');
  });

  it('does not allow production to use the unauthenticated local Mailpit exception', () => {
    expect(() => loadConfig({ ...emailBase, NODE_ENV: 'production', SMTP_HOST: '127.0.0.1', SMTP_PORT: '1025' }))
      .toThrow('SMTP_USER and SMTP_PASS are required for authenticated SMTP');
  });

  it('rejects ports outside the TCP range', () => {
    expect(() => loadConfig({ ...emailBase, SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: '65536' }))
      .toThrow('SMTP_PORT must be at most 65535');
  });

  it('keeps an unauthenticated Mailpit profile available for integration tests', () => {
    const config = loadConfig({
      ...emailBase,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '1025',
    });

    expect(config.email).toMatchObject({
      deliveryMode: 'smtp',
      smtp: { host: '127.0.0.1', port: 1025, secure: false, requireTLS: false },
    });
  });

  it.each([
    { SMTP_USER: 'sender@example.com' },
    { SMTP_PASS: 'runtime-secret-not-used-by-this-test' },
  ])('rejects incomplete SMTP authentication configuration', (partialAuth) => {
    expect(() =>
      loadConfig({
        ...emailBase,
        SMTP_HOST: 'smtp.example.com',
        ...partialAuth,
      }),
    ).toThrow('SMTP_USER and SMTP_PASS must either both be set or both be omitted');
  });
});

describe('Email callback URLs', () => {
  const smtp = { ...emailBase, SMTP_HOST: 'smtp.gmail.com', SMTP_USER: 'sender@example.com', SMTP_PASS: 'fixture-only' };

  it('rejects plain http callbacks in production', () => {
    expect(() =>
      loadConfig({ ...smtp, NODE_ENV: 'production', APP_PASSWORD_RESET_URL: 'http://app.example.com/auth/reset-password' }),
    ).toThrow('APP_PASSWORD_RESET_URL must use https in production');
  });

  it('accepts https callbacks in production and http callbacks in development', () => {
    expect(loadConfig({ ...smtp, NODE_ENV: 'production' }).email.deliveryMode).toBe('smtp');
    expect(
      loadConfig({ ...smtp, NODE_ENV: 'development', APP_VERIFICATION_URL: 'http://localhost:4200/auth/verify-email' }).email,
    ).toMatchObject({ verificationOrigin: 'http://localhost:4200/auth/verify-email' });
  });

  it.each(['https://user:pass@app.example.com/auth/verify-email', 'https://user@app.example.com/auth/verify-email'])(
    'rejects callbacks with embedded credentials (%s)',
    (url) => {
      expect(() => loadConfig({ ...smtp, APP_VERIFICATION_URL: url })).toThrow(
        'APP_VERIFICATION_URL must not contain credentials',
      );
    },
  );

  it.each(['javascript:alert(1)', 'valryde://auth/verify-email'])('rejects non-web scheme %s', (url) => {
    expect(() => loadConfig({ ...smtp, APP_EMAIL_CHANGE_URL: url })).toThrow('APP_EMAIL_CHANGE_URL must use http or https');
  });
});
