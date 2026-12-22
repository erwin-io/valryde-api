# Admin upstream acceptance

This is a development readiness lane, not a production deployment or physical tracker certification. Existing Web Admin can be tested unchanged. No mobile app is started. VALRYDE uses its application database; Traccar owns its raw telemetry database.

## Contracts

| Admin scope | Development contract |
|---|---|
| Operator lifecycle | POST /api/admin/operators/invitations provisions a new, unverified Operator without a password. Confirm the email and use the existing password setup/reset flow. A failed submission is reported as NOT_SUBMITTED; don't retry creation for that address (use the existing resend verification flow). PATCH /api/admin/operators/accounts/:userId edits the display name for non-Admin Operator accounts. Existing account-status API enables/disables an Operator user. Operator self-registration remains intact. Creating an account does not grant approved vehicle operation. |
| Fleet and route assignments | Existing Admin fleet/membership/read APIs and driver-assignment operations remain authoritative. Route-direction assignment changes remain Operator-scoped; Admin can inspect assignments and change official route geometry. |
| Geofences and geometry | Admin geofence CRUD with audit trails supports circles and validated single-ring polygons. DELETE archives, without removing history. Official direction geometry remains non-null; retire the direction using ARCHIVED, not destructive SQL. Corridors remain authoritative for vehicle compliance. |
| Current state and deviations | GET /api/admin/tracking/vehicles and /vehicles/:jeepneyId are Admin-only, no-store snapshots. CURRENT requires the active context and durable writer lease; stale data is explicitly LAST_KNOWN or absent. List is bounded to 1,000 vehicles per filter. GET /api/admin/tracking/compliance-events returns paged deviation/re-entry history; operator filter means current operator assignment. |
| Sampled position history | GET /api/admin/tracking/jeepneys/:jeepneyId/history reads retained genuine Bridge-created 60-second GPS checkpoints from the application database with a 24-hour interval, bounded result, current mapping cutoff, and distinct empty/unavailable behavior. See ADMIN_POSITION_HISTORY.md. |
| Health | GET /api/admin/system/component-health reports separate API, application DB, writer lease, and Bridge-observed Traccar connection readiness from the fresh lease heartbeat. A stale or missing lease gives unknown Traccar status. Direct Traccar REST is not probed; a ready database never means Traccar or the hardware tracker is ready. |
| Native realtime | Use the isolated Node WebSocket in realtime/. Admin gets non-sensitive invalidation; authenticated mobile roles get polling-only readiness, no platform timing. Latest data, ownership, stale masking and reconnect reconciliation always use authorized REST. |

For MVP history and component health, use existing Bridge-created observations in the application database; no direct Traccar provider credentials or new network connection are required. Full raw Traccar telemetry and direct provider diagnostics are deferred. See [the native WebSocket gateway](../../realtime/README.md) for private preview setup and release gates.

For Admin route rendering, the baseline names OpenFreeMap Liberty. Apply the provider's agreed attribution, request/privacy and deployment policy when adding the external style to Web Admin. Route geometry can be validated without switching tiles on. The existing Transit snapshot supports browser print/Save as PDF; a server-generated PDF is not part of the current upstream report contract.

## Verification order

1. Use a throwaway loopback PostGIS DB and never an existing user, production, or Traccar DB. Run the API build, lint, typecheck, and DB-enabled test suite.
2. Use a newly migrated empty loopback valryde_test database for scripts/admin-tracking-paired-smoke.ts with CONFIRM_VALRYDE_PAIRED_SMOKE=yes and VALRYDE_BRIDGE_CHECKOUT set. It starts its own modeled Traccar provider and tests a simulated fix over a real WebSocket, actual Bridge/PostGIS writes using the restricted role, and authorized Fastify reads and expiry. The script refuses a non-test or already-populated database; discard the database afterward.
3. In a separate fixture-only app DB, seed using the existing development fixtures, start Fastify and the unchanged Angular console, then run scripts/admin-browser-smoke.mjs against the local server. Generated test credentials remain local and email transport is disabled. The GitHub workflow pins dependent repository checkouts for reproducibility; update the Bridge pin when promoting a verified Bridge revision.

These checks prove the upstream development contract and existing Admin browser paths. They do not claim the new Admin live map is implemented, a real vehicle tracker sent the fix, an external provider is live, or a production release has been accepted.
