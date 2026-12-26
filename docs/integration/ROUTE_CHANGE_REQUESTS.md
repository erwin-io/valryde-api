# Route-level assignment change requests

Migration 017 adds a request record for a currently assigned permanent route. It does not alter route identity, direction geometry, existing assignment history, or existing tracking state.

| Method and path (relative to /api) | Role | Result |
|---|---|---|
| POST /route-assignments | Operator | Initial assignment, or same-route idempotent return (201). Different effective route: 409 ROUTE_CHANGE_REQUEST_REQUIRED. |
| POST /route-change-requests | Operator | 201 {request}; body {routeId, jeepneyId or groupId, reason?}. |
| GET /route-change-requests | Operator/Admin | 200 {requests,pagination}; status, routeId, jeepneyId, groupId, operatorId (Admin only), page, pageSize (1–100). Sorted createdAt DESC, id ASC. |
| GET /route-change-requests/:requestId | Operator/Admin | 200 {request}; foreign Operator request is not found. |
| POST /route-change-requests/:requestId/withdraw | Submitting Operator | 200 {request}; pending only. |
| PATCH /admin/route-change-requests/:requestId/review | Admin | 200 {request}; {decision: APPROVED or REJECTED, reviewNotes?}; rejection notes required. |

All request responses include id, operatorId, submittedByUserId, submittedByName, operatorName, jeepneyId/groupId (exactly one), jeepneyPlateNo/groupName, currentAssignmentId/currentRouteId/currentRouteCode, routeId/routeCode, reason, status, reviewNotes, reviewedByUserId/reviewedAt, approvedAssignmentId, createdAt/updatedAt. Names are joined display names (not invented business names). Reason and notes are optional trimmed text at most 2000 Unicode code points. Review notes are required for rejection. Dates are ISO timestamps. Optional notes, target-specific identifiers/labels, and review metadata use null.

One pending request per target is enforced in PostgreSQL. Pending requests do not reserve or alter the route, and submitting, rejecting or withdrawing does not bump tracking context. Approval revalidates the current active operator, submitter, ownership, actual current assignment ID/route and destination eligibility under the existing group/route/jeepney lock protocol. Approval atomically closes the target's previous direct/group interval, inserts the new assignment, records the decision and audit, and bumps tracking context. Inherited vehicle requests produce a direct override without changing the group's assignment. Group approval changes the group assignment, preserving every direct override and existing multi-group conflict checks.

A stale request cannot silently overwrite a more recent assignment. Review returns 409 ROUTE_CHANGE_REQUEST_STALE if assignment/ownership changed, ROUTE_NOT_APPROVED if the destination is no longer active with an available direction, or ROUTE_CHANGE_REQUEST_NOT_PENDING on a double decision. Pending duplication is ROUTE_CHANGE_REQUEST_PENDING. No current assignment, or same-route change request, is ROUTE_CHANGE_NOT_REQUIRED. Removing the sole effective inherited group membership atomically preserves the same route as a direct assignment and audits the conversion; adding a different group later cannot change it because direct assignment wins. Unassigned or already-direct vehicles remove normally. Public route/direction geometry is managed independently by Admin operating plans.
