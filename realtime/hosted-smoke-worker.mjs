import pg from 'pg';
import { createAuthorizer } from './auth.mjs';
import { createGateway } from './gateway.mjs';

import { createScopeReader } from './mobile-scope.mjs';

const authOrigin = new URL(process.env.VALRYDE_WS_TEST_AUTH_ORIGIN);
const database = new URL(process.env.DATABASE_URL);
if (authOrigin.protocol !== 'http:' || authOrigin.hostname !== '127.0.0.1' ||
    database.hostname !== '127.0.0.1' || database.pathname !== '/valryde_ws_smoke') {
  throw new Error('This worker runs only on the isolated hosted fixture environment');
}
const pool = new pg.Pool({ connectionString: database.href, max: 1,
  options: '-c default_transaction_read_only=on', statement_timeout: 2000 });
const gateway = createGateway({
  origins: new Set(['https://valryde-acceptance.example.test']),
  authorize: createAuthorizer(authOrigin),
  readScope: createScopeReader(authOrigin),
  async readRevision() {
    return (await pool.query('SELECT revision::text FROM dbo.admin_tracking_ws_revision WHERE stream_id')).rows[0]?.revision;
  },
  pollMs: 45, scopePollMs: 220, sessionMs: 25000,
});
gateway.listen(0, '127.0.0.1', () => process.send?.(gateway.address().port));
process.once('disconnect', () => process.exit(0));
