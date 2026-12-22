# Admin GPS position history

MVP #18/#67 reads retained, genuine Bridge-created VALRYDE checkpoint samples from Neon PostgreSQL, not raw Traccar telemetry. No new service, tunnel, direct Traccar calls, credentials, or Bridge code changes are required.

- Server-only endpoint: `GET /api/admin/tracking/jeepneys/:jeepneyId/history` (active Admin session).
- Query: `from`, `to` (RFC 3339 explicit timezone; at most 24 hours), `limit` (1–250, default 100), `offset` (0–12000, default 0).
- Migration 011 captures the first accepted fresh checkpoint written per vehicle, verified mapping, and UTC minute bucket. Actual measured timestamps remain unrounded; invalid, repeated, stale, pre-mapping or pre-context observations do not create samples. Status-only changes do not add points. History capture is transactionally coupled to the original committed state and uses the existing writer lease/mapping/context; older history is not fabricated or backfilled.
- Migration 012 corrects PostgreSQL microsecond / Bridge JS Date millisecond timestamp transport: accepts the exact DB instant or exact millisecond truncation, preserves the DB instant in the sample, and enforces the original exact mapping/context cutoffs. Does not backfill gaps or alter migration 011.
- The current verified mapping bounds access to its own history, including post-mapping fix and server times. Mapping changes or revoked permissions during the read are rejected.
- Response: `{ "positions": [], "nextOffset": null }` for an empty result; points include jeepney ID, coordinates, measured timestamps, speed and heading. No raw provider identifiers, credentials, or private network addresses. No-store responses. Missing database schema/storage or database failure yields sanitized `503 TRACKING_HISTORY_UNAVAILABLE`, never misleading empty results.
- No more than 1441 samples in a 24-hour inclusive range; use fixed past windows across multiple pages. Samples begin only when migration has deployed and new genuine fixes arrive. Gaps mean no accepted persisted sample; do not interpolate missing observations.
- Raw full-resolution telemetry and advanced analytics are deferred beyond MVP. Existing latest-state, live WebSocket behavior, and compliance event history remain unchanged.
