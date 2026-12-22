import { randomUUID } from 'node:crypto';

import argon2 from 'argon2';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { bootstrapFirstAdmin } from '../src/services/admin-bootstrap-service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDatabase = databaseUrl === undefined ? describe.skip : describe;

describeDatabase('first Admin bootstrap with PostgreSQL', () => {
  const testSchema = process.env.TEST_DATABASE_SCHEMA ?? 'dbo';
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    options: `-c search_path=${testSchema},public`,
  });
  const email = `bootstrap-${randomUUID()}@example.invalid`;
  let createdUserId: string | null = null;

  beforeAll(async () => {
    await pool.query('SELECT 1');
  });

  afterAll(async () => {
    await pool.end();
  });

  afterEach(async () => {
    const result = await pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
    const userId = result.rows[0]?.id ?? createdUserId;
    if (userId === null) return;
    await pool.query(
      `DELETE FROM audit_logs
       WHERE entity_type = 'USER' AND entity_id = $1`,
      [userId],
    );
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    createdUserId = null;
  });

  it('persists one verified, audited Argon2id Admin and treats a rerun as a no-op', async (context) => {
    const existing = await pool.query<{ count: number }>(
      `SELECT count(*)::integer AS count
       FROM user_roles
       WHERE role = 'ADMIN'`,
    );
    if ((existing.rows[0]?.count ?? 0) > 0) {
      context.skip('The target database already has its real initial Admin');
      return;
    }

    const password = `${randomUUID()}-${randomUUID()}`;
    const input = {
      email,
      displayName: 'PostgreSQL Bootstrap Test',
      password,
      confirmation: 'CREATE_FIRST_ADMIN',
    };
    const created = await bootstrapFirstAdmin(pool, input);
    createdUserId = created.userId;
    expect(created.status).toBe('created');

    const persisted = await pool.query<{
      status: 'ACTIVE' | 'DISABLED';
      email_verified_at: Date | null;
      password_hash: string;
      role: string;
      audit_count: number;
      challenge_count: number;
    }>(
      `SELECT u.status, u.email_verified_at, u.password_hash, ur.role::text,
         (SELECT count(*)::integer FROM audit_logs a
          WHERE a.action = 'ADMIN_BOOTSTRAPPED' AND a.entity_id = u.id::text) AS audit_count,
         (SELECT count(*)::integer FROM auth_challenges c
          WHERE c.user_id = u.id) AS challenge_count
       FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
       WHERE u.id = $1`,
      [created.userId],
    );
    const row = persisted.rows[0];
    expect(row).toBeDefined();
    expect(row?.status).toBe('ACTIVE');
    expect(row?.email_verified_at).not.toBeNull();
    expect(row?.role).toBe('ADMIN');
    expect(row?.password_hash.startsWith('$argon2id$')).toBe(true);
    expect(await argon2.verify(row?.password_hash ?? '', password)).toBe(true);
    expect(row?.audit_count).toBe(1);
    expect(row?.challenge_count).toBe(0);

    await expect(bootstrapFirstAdmin(pool, input)).resolves.toEqual({
      status: 'already_exists',
      userId: created.userId,
    });
    const auditCount = await pool.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM audit_logs
       WHERE action = 'ADMIN_BOOTSTRAPPED' AND entity_id = $1`,
      [created.userId],
    );
    expect(auditCount.rows[0]?.count).toBe(1);

    const app = await buildApp({
      config: loadConfig({
        NODE_ENV: 'test', DATABASE_URL: databaseUrl, DATABASE_SCHEMA: testSchema,
        DATABASE_SSL: 'false', JWT_SECRET: randomUUID() + randomUUID(),
        EMAIL_DELIVERY_MODE: 'disabled',
      }), logger: false,
    });
    try {
      const login = (candidate: string) => app.inject({
        method: 'POST', url: '/api/auth/login', payload: { email, password: candidate },
      });
      const session = await login(password);
      expect(session.statusCode).toBe(200);
      const { accessToken, refreshToken } = session.json<{ accessToken: string; refreshToken: string }>();
      const replacement = '81726354';
      await expect(bootstrapFirstAdmin(pool, { ...input, password: replacement })).resolves.toEqual({
        status: 'updated', userId: created.userId,
      });
      const updated = await pool.query<{ password_hash: string; credentials_version: number; active_sessions: number; updates: number }>(
        `SELECT password_hash, credentials_version,
          (SELECT count(*)::int FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL) AS active_sessions,
          (SELECT count(*)::int FROM audit_logs WHERE action = 'ADMIN_BOOTSTRAP_PASSWORD_UPDATED' AND entity_id = $1::text) AS updates
         FROM users WHERE id = $1`, [created.userId],
      );
      expect(updated.rows[0]?.credentials_version).toBe(2);
      expect(updated.rows[0]?.active_sessions).toBe(0);
      expect(updated.rows[0]?.updates).toBe(1);
      expect(await argon2.verify(updated.rows[0]?.password_hash ?? '', replacement)).toBe(true);
      expect((await login(password)).statusCode).toBe(401);
      expect((await app.inject({
        method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${accessToken}` },
      })).statusCode).toBe(401);
      expect((await app.inject({
        method: 'POST', url: '/api/auth/refresh', payload: { refreshToken },
      })).statusCode).toBe(401);
      expect((await login(replacement)).statusCode).toBe(200);
      await expect(bootstrapFirstAdmin(pool, { ...input, password: replacement })).resolves.toEqual({
        status: 'already_exists', userId: created.userId,
      });
      const final = await pool.query<{ credentials_version: number; active_sessions: number; updates: number }>(
        `SELECT credentials_version,
          (SELECT count(*)::int FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL) AS active_sessions,
          (SELECT count(*)::int FROM audit_logs WHERE action = 'ADMIN_BOOTSTRAP_PASSWORD_UPDATED' AND entity_id = $1::text) AS updates
         FROM users WHERE id=$1`, [created.userId],
      );
      expect(final.rows[0]?.credentials_version).toBe(2);
      expect(final.rows[0]?.active_sessions).toBe(1);
      expect(final.rows[0]?.updates).toBe(1);
    } finally {
      await app.close();
    }
  });
});
