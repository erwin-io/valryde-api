# Tracking Bridge moved to a separate repository

Runbooks, worker environment settings, and worker tests now live in
[valryde-tracking-bridge](https://github.com/erwin-io/valryde-tracking-bridge).
This Fastify API does not start, supervise, or deploy the bridge.

The API remains the single schema migration owner. Keep migrations 006–008,
tracker mapping, route-context locks, and the least-privilege database grant
contract; the standalone worker writes into the VALRYDE application schema.
Do not expose Traccar credentials to clients or enable a second writer.

The earlier Windows Stage 13a procedure and evidence are historical. See the
[frozen pre-split version](https://github.com/erwin-io/valryde-api/blob/7f05978af2d8593e205ef1cf12e3f9bc65b1417e/docs/TRACKING_BRIDGE_OPERATIONS.md).
