-- Official transit proposals are separate from assignment changes and canonical route geometry.
CREATE TYPE transit_route_proposal_status AS ENUM ('PENDING','APPROVED','REJECTED','WITHDRAWN');

CREATE TABLE transit_route_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operator_id uuid NOT NULL REFERENCES operators(id) ON DELETE RESTRICT,
  submitted_by_user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  proposed_route_code text CHECK (proposed_route_code IS NULL OR (char_length(proposed_route_code) BETWEEN 1 AND 32 AND proposed_route_code=btrim(proposed_route_code))),
  public_name text NOT NULL CHECK (char_length(public_name) BETWEEN 1 AND 160 AND public_name=btrim(public_name)),
  origin_name text NOT NULL CHECK (char_length(origin_name) BETWEEN 1 AND 160 AND origin_name=btrim(origin_name)),
  destination_name text NOT NULL CHECK (char_length(destination_name) BETWEEN 1 AND 160 AND destination_name=btrim(destination_name)),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 2000 AND reason=btrim(reason)),
  status transit_route_proposal_status NOT NULL DEFAULT 'PENDING',
  review_notes text CHECK (review_notes IS NULL OR (char_length(review_notes) BETWEEN 1 AND 2000 AND review_notes=btrim(review_notes))),
  reviewed_by_user_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (lower(origin_name) <> lower(destination_name)),
  CHECK ((status IN ('PENDING','WITHDRAWN') AND reviewed_by_user_id IS NULL AND reviewed_at IS NULL AND review_notes IS NULL)
      OR (status IN ('APPROVED','REJECTED') AND reviewed_by_user_id IS NOT NULL AND reviewed_at IS NOT NULL)),
  CHECK (status <> 'REJECTED' OR review_notes IS NOT NULL)
);
CREATE INDEX transit_route_proposals_operator_idx ON transit_route_proposals(operator_id, created_at DESC, id);
CREATE INDEX transit_route_proposals_status_idx ON transit_route_proposals(status, created_at DESC, id);
