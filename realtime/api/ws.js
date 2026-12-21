import pg from 'pg';
import { createAuthorizer } from '../auth.mjs';
import { createGateway } from '../gateway.mjs';

import { createScopeReader } from '../mobile-scope.mjs';

const authOrigin = new URL(process.env.VALRYDE_AUTH_ORIGIN);
if (authOrigin.protocol !== 'https:' || authOrigin.origin !== process.env.VALRYDE_AUTH_ORIGIN) {
  throw new Error('VALRYDE_AUTH_ORIGIN must be an exact HTTPS origin');
}
const origins = new Set((process.env.VALRYDE_GATEWAY_ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean));
if (!origins.size || [...origins].some(s => new URL(s).origin !== s || !s.startsWith('https://'))) {
  throw new Error('Configure exact HTTPS browser origins');
}
const db = new URL(process.env.VALRYDE_GATEWAY_DATABASE_URL);
if (!['postgresql:', 'postgres:'].includes(db.protocol) || db.search) throw new Error('Use a query-free PostgreSQL gateway URL');
const pool = new pg.Pool({ connectionString: db.href, ssl: { rejectUnauthorized: true }, max: 2,
  connectionTimeoutMillis: 2000, statement_timeout: 2500, idleTimeoutMillis: 5000 });
export default createGateway({
  origins,
  authorize: createAuthorizer(authOrigin),
  readScope: createScopeReader(authOrigin),
  async readRevision() {
    return (await pool.query('SELECT revision::text FROM dbo.admin_tracking_ws_revision WHERE stream_id')).rows[0]?.revision;
  },
});
