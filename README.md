# Valryde API

Fastify and PostgreSQL/PostGIS business API for Valryde, the public jeepney route live-tracking and fleet-monitoring platform.

This repository owns application identity, RBAC, business entities, official transit routes, approval workflows, API contracts, and audit records. Traccar remains authoritative for raw GPS positions, events, and history.

**API only:** This repository builds and starts the Fastify HTTP server, not a GPS worker. The always-on worker has its own [VALRYDE Tracking Bridge repository](https://github.com/erwin-io/valryde-tracking-bridge). VALRYDE's application database migrations, tracking context, device mapping and route-assignment safeguards remain owned here.

## Start from GitHub `main` (Windows)

The full project workspace has six sibling checkouts; this API can be installed and run on its own. All source needed for the accepted
baseline is tracked on their GitHub `main` branches. You do not need to copy an old
worktree, recovery folder, or test snapshot into the workspace.

From an existing VALRYDE workspace, fast-forward each clean `main` checkout:

```powershell
$root = 'C:\Development\valryde'
$repos = @('valryde-api', 'valryde-tracking-bridge', 'valryde-infra', 'valryde-mobile-commuter', 'valryde-mobile-driver-operator', 'valryde-web-admin')
foreach ($name in $repos) {
  $repo = Join-Path $root $name
  $branch = git -C $repo branch --show-current
  if ($LASTEXITCODE -ne 0 -or $branch -ne 'main') { throw "Expected a main checkout: $name" }
  $changes = @(git -C $repo status --porcelain)
  if ($LASTEXITCODE -ne 0 -or $changes.Count) { throw "Review local changes first: $name" }
  git -C $repo pull --ff-only origin main
  if ($LASTEXITCODE -ne 0) { throw "Could not fast-forward $name" }
}
```

If a checkout is missing, clone `main` from its corresponding `erwin-io/<repo>`
repository. Pulling code does not create a database or copy local credentials.
Use the API setup below and the tracked `.env.example` to create a Git-ignored
`.env` only if one is missing. Never commit a real `.env`, SMTP credentials, signing
secrets, database dumps, or deployment settings. Keep the normal local development
database separate from disposable UI tests. Recreate those test records using the
[development fixtures guide](docs/development/DEVELOPMENT_FIXTURES.md), not a
historical test `.env` or a restored database snapshot.

## Current implementation

The Agent A local backend now covers the foundation and API contracts for MVP checklist IDs 1-11:

- TypeScript, Fastify 5, TypeBox request/response schemas, and generated OpenAPI documentation
- direct `pg` database access with explicit SQL migrations
- PostgreSQL identity schema plus the initial PostGIS route-direction schema
- email/password registration, email verification, login, logout, password recovery, and password change
- short-lived access JWTs with credentials-version checks
- opaque, hashed, rotating refresh tokens with family revocation on replay
- Google ID-token verification and local identity linking
- server-authoritative RBAC for `COMMUTER`, `DRIVER`, `OPERATOR`, and `ADMIN`
- own-profile reads/updates, verified email changes, and Admin account enable/disable
- audit records for security-sensitive account mutations
- operator-scoped jeepneys, fleet groups, group membership, and transactional driver assignments
- Admin-owned transit routes and directions using validated GeoJSON `LineString` geometry in SRID 4326
- public active-route reads and operator-scoped jeepney/group route-direction assignments
- individual vehicle applications and Admin approval/rejection
- GPS request approval, scheduling, installation, unique IMEI/serial/Traccar mapping, and verification
- a hard activation gate: a jeepney becomes `ACTIVE` only after mapping plus power, SIM, server, and GPS-fix checks all pass

Email delivery uses a provider-neutral application interface with an SMTP adapter. Local development uses Mailpit; production provider settings remain environment-only. The API stores only hashed verification/recovery challenges and never logs the raw token.

## Requirements

- Node.js 22.12 or newer
- PostgreSQL 16 or newer
- PostGIS installed in the target PostgreSQL server
- a dedicated Valryde application database; do not point this API at the Traccar database

Valryde-owned tables are stored in the `dbo` schema. PostgreSQL extensions remain in `public`, and application connections use the search path `dbo,public`.

## Vercel setup

Select the Fastify framework preset for the API repository and use the Node.js version declared in the Vercel project (22 or newer, with Node 22.12+ for local development). The server entry point is `src/server.ts`. Set API-only environment values from `.env.example`; keep all real values in Vercel secrets. Apply database migrations as an explicit, separately controlled step before promoting a release. Do not configure a background worker or Traccar ingest port on Vercel. The [Vercel Fastify guide](https://vercel.com/docs/frameworks/backend/fastify) describes native entry-point detection.

## Local setup

1. Copy `.env.example` to `.env` and replace the placeholder database URL, JWT secret, and SMTP settings. Interactive development uses a real authenticated SMTP provider; keep credentials only in the ignored `.env`.
2. Create an empty PostgreSQL database for Valryde.
3. Install dependencies and apply migrations:

   ```powershell
   npm install
   npm run db:migrate
   ```

4. Start the development server:

   ```powershell
   npm run dev
   ```

The health endpoint is `GET /api/health`. Interactive OpenAPI documentation is available at `/documentation`.

### Email delivery

Local development, preview/staging, and production all use the same provider-neutral SMTP implementation. Configure an authorized sender, provider host/port (TLS inferred), credentials, and reachable application links through environment variables. See [Unified email delivery environments](docs/integration/AGENT_A_UNIFIED_EMAIL_DELIVERY.md) for the environment matrix, Gmail development example, frontend callback decision, seed exception, and validation gates.

Do not commit `.env`, provider credentials, App Passwords, or challenge tokens. Preview and production must use separate secrets, databases, sender configuration, and public HTTPS callback URLs.

### Optional Mailpit integration-test override

Mailpit remains available for automated/integration testing. It is not the default interactive development transport.

Start the local-only mail catcher:

```powershell
docker compose -f compose.mailpit.yaml up -d
```

On Windows without Docker, install the official package with `winget install --id axllent.mailpit --exact`, open a new terminal, and run `mailpit --listen 127.0.0.1:8025 --smtp 127.0.0.1:1025`.

Temporarily override the SMTP host with `127.0.0.1`, port `1025`; remove `SMTP_USER` and `SMTP_PASS` unless the test server requires authentication. Captured messages are visible at `http://127.0.0.1:8025`. Restore the real SMTP profile before interactive development resumes.

Real SMTP credentials must be supplied only through the local ignored environment or deployment secret store. Never place credentials or authentication challenge tokens in source files, logs, documentation, Postman assets, screenshots, or command arguments.

## Create the first Admin

After migrations have been applied, use `scripts/Initialize-Valryde.ps1 -Target Local` (or `-Target Neon`) with the Admin settings in your ignored local `.env`. The following direct CLI is also supported. Never commit credentials or put the password in a command argument:

```powershell
$env:ADMIN_BOOTSTRAP_EMAIL = 'admin@example.com'
$env:ADMIN_BOOTSTRAP_DISPLAY_NAME = 'Valryde Administrator'
$env:ADMIN_BOOTSTRAP_PASSWORD = Read-Host 'Temporary Admin password' -MaskInput
$env:ADMIN_BOOTSTRAP_CONFIRM = 'CREATE_FIRST_ADMIN'

try {
  npm run admin:bootstrap
} finally {
  Remove-Item Env:ADMIN_BOOTSTRAP_EMAIL -ErrorAction SilentlyContinue
  Remove-Item Env:ADMIN_BOOTSTRAP_DISPLAY_NAME -ErrorAction SilentlyContinue
  Remove-Item Env:ADMIN_BOOTSTRAP_PASSWORD -ErrorAction SilentlyContinue
  Remove-Item Env:ADMIN_BOOTSTRAP_CONFIRM -ErrorAction SilentlyContinue
}
```

The exact `ADMIN_BOOTSTRAP_CONFIRM` value is an authorization guard. The password must contain 8 to 128 characters. The command creates a verified, active `ADMIN` account with an Argon2id password hash and an `ADMIN_BOOTSTRAPPED` audit record. It does not use public registration and does not dispatch an email. Rerunning with the same active, verified Admin and the current password makes no changes. Rerunning with a different password replaces that Admin password with a new Argon2id hash, increments its credential version, revokes existing refresh sessions, and records an `ADMIN_BOOTSTRAP_PASSWORD_UPDATED` audit event. It refuses to promote an existing non-Admin account or create a second initial Admin; additional Admin access must use a separately reviewed internal process. Never use a predictable default password, especially in preview or production.

## Development business fixtures

Agent C, D, and E integration can use the deterministic, development-only fixture tooling documented in [Development fixtures](docs/development/DEVELOPMENT_FIXTURES.md). It creates verified accounts with a caller-supplied Argon2id password, linked fleet/route/application/GPS scenarios, and no verification email. The command refuses production mode, non-loopback PostgreSQL, a database-name mismatch, a non-`dbo` schema, missing Valryde migrations, Traccar table markers, any non-fixture user, or a cross-boundary business/audit relationship.

The seed is idempotent, while cleanup targets only the stable IDs in the fixture manifest after all ownership checks pass. Never point either command at a shared, production, or Traccar database.

## Verification

```powershell
npm run lint
npm run typecheck
npm test
npm run build
```

Database integration tests run when `TEST_DATABASE_URL` is set. The target database must already have the migrations applied. CI uses a temporary PostGIS database and runs migrations before tests.

The automated suite removes all generated test entities, including audit records and device mappings. Physical tracker installation, connectivity, and the live Traccar bridge remain operator-gated checks outside this repository's automated tests.

## Security boundaries

- Public registration permits only Commuter, Driver, and Operator roles. Admin creation is an internal operational process.
- Client-supplied role or ownership identifiers never replace server-side authorization checks.
- Access tokens are rejected when a user is disabled, unverified, missing, or has a newer credentials version.
- New human-account passwords use the same 8–128-character length-only policy for all four roles; prior passwords remain valid for login and current-password proof. Password reset, password change, verified email change, and account disablement revoke refresh sessions.
- Google sign-in uses Google's verified `sub` as the provider identifier and validates the configured audience.
- Logs redact authorization headers, cookies, passwords, refresh tokens, Google tokens, and challenge tokens.
- The API never returns raw Traccar credentials, SIM credentials, password hashes, or challenge hashes.

## Repository workflow

Agent work remains local and on focused branches until it is ready for Tech Lead review. Developer agents do not merge their own pull requests. Database migrations are versioned and must be reviewed before deployment.
