-- Prototype only: transactionally publish a coordinate-free, monotonic invalidation.
CREATE TABLE dbo.admin_tracking_ws_revision (
  stream_id boolean PRIMARY KEY DEFAULT true CHECK (stream_id),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0)
);
INSERT INTO dbo.admin_tracking_ws_revision DEFAULT VALUES;

CREATE FUNCTION dbo.bump_admin_tracking_ws_revision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  UPDATE dbo.admin_tracking_ws_revision SET revision = revision + 1 WHERE stream_id;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION dbo.bump_admin_tracking_ws_revision() FROM PUBLIC;
CREATE TRIGGER admin_tracking_ws_after_state
AFTER INSERT OR UPDATE OR DELETE ON dbo.vehicle_latest_states
FOR EACH STATEMENT EXECUTE FUNCTION dbo.bump_admin_tracking_ws_revision();
-- Provision separately: a least-privilege gateway role needs only schema USAGE
-- and SELECT on dbo.admin_tracking_ws_revision. Do not grant writer permissions.
