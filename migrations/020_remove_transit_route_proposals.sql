-- Remove the operator-originated new official route proposal feature. Preserve existing route assignments and their approvals.
DROP TABLE transit_route_proposals RESTRICT;
DROP TYPE transit_route_proposal_status RESTRICT;
DELETE FROM audit_logs WHERE entity_type = 'TRANSIT_ROUTE_PROPOSAL';
