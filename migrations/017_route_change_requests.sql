-- Request workflow for existing route-level assignments; no historical rows rewritten.
CREATE TYPE route_change_request_status AS ENUM ('PENDING','APPROVED','REJECTED','WITHDRAWN');
CREATE TABLE route_change_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operator_id uuid NOT NULL REFERENCES operators(id) ON DELETE RESTRICT,
  submitted_by_user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  jeepney_id uuid REFERENCES jeepneys(id) ON DELETE RESTRICT,
  group_id uuid REFERENCES fleet_groups(id) ON DELETE RESTRICT,
  current_assignment_id uuid NOT NULL REFERENCES vehicle_route_assignments(id) ON DELETE RESTRICT,
  current_route_id uuid NOT NULL REFERENCES transit_routes(id) ON DELETE RESTRICT,
  route_id uuid NOT NULL REFERENCES transit_routes(id) ON DELETE RESTRICT,
  reason text CHECK (reason IS NULL OR (char_length(reason) BETWEEN 1 AND 2000 AND reason=btrim(reason))),
  status route_change_request_status NOT NULL DEFAULT 'PENDING',
  review_notes text CHECK (review_notes IS NULL OR (char_length(review_notes) BETWEEN 1 AND 2000 AND review_notes=btrim(review_notes))),
  reviewed_by_user_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  reviewed_at timestamptz,
  approved_assignment_id uuid UNIQUE REFERENCES vehicle_route_assignments(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((jeepney_id IS NOT NULL)::int + (group_id IS NOT NULL)::int = 1),
  CHECK (route_id <> current_route_id),
  CHECK ((status IN ('PENDING','WITHDRAWN') AND reviewed_by_user_id IS NULL AND reviewed_at IS NULL AND review_notes IS NULL)
      OR (status IN ('APPROVED','REJECTED') AND reviewed_by_user_id IS NOT NULL AND reviewed_at IS NOT NULL)),
  CHECK ((status='APPROVED')=(approved_assignment_id IS NOT NULL)),
  CHECK (status <> 'REJECTED' OR review_notes IS NOT NULL)
);
CREATE UNIQUE INDEX route_change_requests_pending_jeepney_idx ON route_change_requests(jeepney_id)
  WHERE status='PENDING' AND jeepney_id IS NOT NULL;
CREATE UNIQUE INDEX route_change_requests_pending_group_idx ON route_change_requests(group_id)
  WHERE status='PENDING' AND group_id IS NOT NULL;
CREATE INDEX route_change_requests_operator_idx ON route_change_requests(operator_id, created_at DESC, id);
CREATE INDEX route_change_requests_status_idx ON route_change_requests(status, created_at DESC, id);
CREATE INDEX route_change_requests_jeepney_idx ON route_change_requests(jeepney_id, created_at DESC, id);
CREATE INDEX route_change_requests_group_idx ON route_change_requests(group_id, created_at DESC, id);
