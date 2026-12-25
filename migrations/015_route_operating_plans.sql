-- Immutable plan snapshots and one materialized live projection. Existing route and
-- direction primary keys, assignments, history, statuses and geometries are preserved.
SET LOCAL lock_timeout = '5s';

CREATE TABLE route_operating_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  route_id uuid NOT NULL REFERENCES transit_routes(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  kind text NOT NULL CHECK (kind IN ('NORMAL','EVENT')),
  service_type text NOT NULL CHECK (service_type IN ('TWO_WAY','ONE_WAY','CIRCULAR')),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','IN_REVIEW','APPROVED','ARCHIVED','LEGACY')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  effective_start timestamptz,
  effective_end timestamptz,
  schedule_status text NOT NULL DEFAULT 'NONE' CHECK (schedule_status IN ('NONE','SCHEDULED','APPLIED','COMPLETED','CANCELLED')),
  last_reconcile_at timestamptz,
  last_reconcile_error text,
  review_validation jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (route_id,id),
  CHECK ((effective_start IS NULL) = (effective_end IS NULL)),
  CHECK (effective_start IS NULL OR effective_start < effective_end),
  CHECK (kind = 'EVENT' OR (effective_start IS NULL AND schedule_status = 'NONE')),
  CHECK (schedule_status NOT IN ('SCHEDULED','APPLIED') OR (effective_start IS NOT NULL AND status = 'APPROVED'))
);
CREATE INDEX route_operating_plans_route_idx ON route_operating_plans(route_id,created_at,id);
CREATE INDEX route_operating_plans_due_idx ON route_operating_plans(schedule_status,effective_start,effective_end)
  WHERE schedule_status IN ('SCHEDULED','APPLIED');

CREATE TABLE route_operating_direction_slots (
  id uuid PRIMARY KEY,
  route_id uuid NOT NULL REFERENCES transit_routes(id) ON DELETE CASCADE,
  UNIQUE (route_id,id)
);

CREATE TABLE route_operating_plan_directions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id uuid NOT NULL,
  route_id uuid NOT NULL,
  direction_id uuid NOT NULL,
  direction_label text NOT NULL,
  origin_name text NOT NULL,
  destination_name text NOT NULL,
  geometry geometry(LineString,4326) NOT NULL,
  corridor_m integer NOT NULL CHECK (corridor_m BETWEEN 1 AND 5000),
  status record_status NOT NULL DEFAULT 'ACTIVE',
  FOREIGN KEY (route_id,plan_id) REFERENCES route_operating_plans(route_id,id) ON DELETE CASCADE,
  FOREIGN KEY (route_id,direction_id) REFERENCES route_operating_direction_slots(route_id,id) ON DELETE CASCADE,
  UNIQUE (plan_id,direction_id),
  UNIQUE (plan_id,direction_label)
);
CREATE INDEX route_operating_plan_directions_plan_idx ON route_operating_plan_directions(plan_id);

CREATE TABLE route_operating_plan_state (
  route_id uuid PRIMARY KEY REFERENCES transit_routes(id) ON DELETE CASCADE,
  default_plan_id uuid,
  live_plan_id uuid,
  FOREIGN KEY (route_id,default_plan_id) REFERENCES route_operating_plans(route_id,id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (route_id,live_plan_id) REFERENCES route_operating_plans(route_id,id) DEFERRABLE INITIALLY DEFERRED
);

-- Backfill based on the existing route's real lifecycle, never publish a draft.
INSERT INTO route_operating_plans(route_id,name,kind,service_type,status)
SELECT tr.id,'Normal','NORMAL',
  CASE WHEN (SELECT count(*) FROM route_directions rd WHERE rd.route_id=tr.id AND rd.status='ACTIVE')=1 THEN
    CASE WHEN EXISTS (SELECT 1 FROM route_directions rd
      WHERE rd.route_id=tr.id AND rd.status='ACTIVE'
        AND ST_Length(rd.geometry::geography)>=100
        AND ST_DWithin(ST_StartPoint(rd.geometry)::geography,ST_EndPoint(rd.geometry)::geography,25))
      THEN 'CIRCULAR' ELSE 'ONE_WAY' END
    ELSE 'TWO_WAY' END,
  CASE WHEN tr.status='ACTIVE' THEN
    CASE WHEN (SELECT count(*) FROM route_directions rd WHERE rd.route_id=tr.id AND rd.status='ACTIVE')=1
      OR ((SELECT count(*) FROM route_directions rd WHERE rd.route_id=tr.id AND rd.status='ACTIVE')=2 AND EXISTS (
        SELECT 1 FROM route_directions a JOIN route_directions b ON a.route_id=b.route_id AND a.id<b.id
        WHERE a.route_id=tr.id AND a.status='ACTIVE' AND b.status='ACTIVE'
          AND ST_DWithin(ST_StartPoint(a.geometry)::geography,ST_EndPoint(b.geometry)::geography,1000)
          AND ST_DWithin(ST_EndPoint(a.geometry)::geography,ST_StartPoint(b.geometry)::geography,1000)
          AND ST_Distance(ST_StartPoint(a.geometry)::geography,ST_EndPoint(b.geometry)::geography)
            + ST_Distance(ST_EndPoint(a.geometry)::geography,ST_StartPoint(b.geometry)::geography)
            < ST_Distance(ST_StartPoint(a.geometry)::geography,ST_StartPoint(b.geometry)::geography)
            + ST_Distance(ST_EndPoint(a.geometry)::geography,ST_EndPoint(b.geometry)::geography)
      )) THEN 'APPROVED' ELSE 'LEGACY' END
    ELSE 'DRAFT' END
FROM transit_routes tr;

INSERT INTO route_operating_direction_slots(id,route_id)
SELECT id,route_id FROM route_directions;

INSERT INTO route_operating_plan_directions(plan_id,route_id,direction_id,direction_label,origin_name,destination_name,geometry,corridor_m,status)
SELECT p.id,rd.route_id,rd.id,rd.direction_label,rd.origin_name,rd.destination_name,rd.geometry,rd.corridor_m,rd.status
FROM route_directions rd JOIN route_operating_plans p ON p.route_id=rd.route_id;

INSERT INTO route_operating_plan_state(route_id,default_plan_id,live_plan_id)
SELECT route_id,CASE WHEN status='APPROVED' THEN id END,CASE WHEN status IN ('APPROVED','LEGACY') THEN id END
FROM route_operating_plans;

-- New route identities start with one empty Normal draft, atomically.
CREATE FUNCTION initialize_route_operating_plan() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO route_operating_plans(route_id,name,kind,service_type)
  VALUES (NEW.id,'Normal','NORMAL','TWO_WAY');
  INSERT INTO route_operating_plan_state(route_id) VALUES (NEW.id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER initialize_route_operating_plan_after_insert AFTER INSERT ON transit_routes
FOR EACH ROW EXECUTE FUNCTION initialize_route_operating_plan();

-- Shared exact affected set (same superset as the existing API context mutation).
CREATE FUNCTION operating_plan_affected_jeepneys(p_route_id uuid) RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT assignment.jeepney_id FROM vehicle_route_assignments assignment
  JOIN route_directions rd ON rd.id=assignment.route_direction_id
  WHERE assignment.active_to IS NULL AND assignment.jeepney_id IS NOT NULL AND rd.route_id=p_route_id
  UNION
  SELECT membership.jeepney_id FROM vehicle_route_assignments assignment
  JOIN route_directions rd ON rd.id=assignment.route_direction_id
  JOIN fleet_group_jeepneys membership ON membership.group_id=assignment.group_id
  WHERE assignment.active_to IS NULL AND rd.route_id=p_route_id
$$;

-- Called by both Admin API and scheduled Bridge reconciler. Invoker privileges,
-- route -> direction -> jeepney advisory lock order and same version/cutover.
CREATE FUNCTION activate_route_operating_plan(p_route_id uuid,p_plan_id uuid,p_actor uuid,p_action text)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  p route_operating_plans%ROWTYPE;
  s route_operating_plan_state%ROWTYPE;
  affected uuid[];
  previous uuid;
  key_value bigint;
  direction_key integer;
  affected_count integer;
BEGIN
  IF p_action NOT IN ('MANUAL','AUTO_START','AUTO_RESTORE','CANCEL_RESTORE') THEN
    RAISE EXCEPTION 'PLAN_INVALID_ACTION';
  END IF;
  PERFORM pg_advisory_xact_lock(2,hashtext(p_route_id::text));
  SELECT * INTO s FROM route_operating_plan_state WHERE route_id=p_route_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PLAN_NOT_FOUND'; END IF;
  SELECT * INTO p FROM route_operating_plans WHERE route_id=p_route_id AND id=p_plan_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PLAN_NOT_FOUND'; END IF;
  IF p.status <> 'APPROVED' THEN RAISE EXCEPTION 'PLAN_NOT_APPROVED'; END IF;
  previous := s.live_plan_id;
  IF previous=p_plan_id THEN RETURN 0; END IF;
  IF p.kind='EVENT' AND s.default_plan_id IS NULL THEN RAISE EXCEPTION 'PLAN_DEFAULT_REQUIRED'; END IF;
  IF p_action IN ('MANUAL','AUTO_START') AND EXISTS (
    SELECT 1 FROM route_operating_plans old WHERE old.id=previous AND old.schedule_status='APPLIED'
  ) THEN RAISE EXCEPTION 'PLAN_SCHEDULE_ACTIVE'; END IF;
  IF p_action='MANUAL' AND p.kind='EVENT' AND p.schedule_status IN ('SCHEDULED','APPLIED') THEN
    RAISE EXCEPTION 'PLAN_SCHEDULE_ACTIVE';
  END IF;
  IF p_action='AUTO_START' AND (p.kind<>'EVENT' OR p.schedule_status<>'SCHEDULED'
    OR p.effective_start>clock_timestamp() OR p.effective_end<=clock_timestamp()) THEN
    RAISE EXCEPTION 'PLAN_SCHEDULE_NOT_DUE';
  END IF;
  IF p_action IN ('AUTO_RESTORE','CANCEL_RESTORE') AND p_plan_id IS DISTINCT FROM s.default_plan_id THEN
    RAISE EXCEPTION 'PLAN_DEFAULT_REQUIRED';
  END IF;

  -- Existing slot labels cannot belong to different canonical IDs. Refuse an
  -- ambiguous rename instead of silently changing old direction identity.
  IF EXISTS (
    SELECT 1 FROM route_operating_plan_directions d
    JOIN route_directions rd ON rd.route_id=p_route_id AND rd.direction_label=d.direction_label
    WHERE d.plan_id=p_plan_id AND rd.id<>d.direction_id
  ) THEN RAISE EXCEPTION 'PLAN_DIRECTION_LABEL_CONFLICT'; END IF;

  FOR direction_key IN
    SELECT DISTINCT hashtext(id::text) FROM route_operating_direction_slots WHERE route_id=p_route_id ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(3,direction_key);
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM vehicle_route_assignments a JOIN route_directions rd ON rd.id=a.route_direction_id
    WHERE a.active_to IS NULL AND rd.route_id=p_route_id AND NOT EXISTS (
      SELECT 1 FROM route_operating_plan_directions d
      WHERE d.plan_id=p_plan_id AND d.direction_id=a.route_direction_id AND d.status='ACTIVE'
    )
  ) THEN RAISE EXCEPTION 'PLAN_ASSIGNMENT_CONFLICT'; END IF;

  SELECT COALESCE(array_agg(id),'{}'::uuid[]) INTO affected FROM operating_plan_affected_jeepneys(p_route_id) AS id;
  affected_count := cardinality(affected);
  IF affected_count>250 THEN RAISE EXCEPTION 'PLAN_TOO_MANY_AFFECTED'; END IF;
  FOR key_value IN
    SELECT DISTINCT hashtextextended('valryde:tracking-context:'||id::text,0)
    FROM unnest(affected) AS id ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(key_value);
  END LOOP;

  -- No assignment target can change while route anchor is held. Never delete slots,
  -- and never rewrite historical GPS samples or compliance event records.
  UPDATE route_directions SET status='INACTIVE',updated_at=clock_timestamp()
  WHERE route_id=p_route_id AND status<>'ARCHIVED' AND NOT EXISTS (
    SELECT 1 FROM route_operating_plan_directions d WHERE d.plan_id=p_plan_id AND d.direction_id=route_directions.id
  );
  INSERT INTO route_directions(id,route_id,direction_label,origin_name,destination_name,geometry,corridor_m,status)
  SELECT direction_id,route_id,direction_label,origin_name,destination_name,geometry,corridor_m,status
  FROM route_operating_plan_directions WHERE plan_id=p_plan_id
  ON CONFLICT(id) DO UPDATE SET direction_label=EXCLUDED.direction_label,origin_name=EXCLUDED.origin_name,
    destination_name=EXCLUDED.destination_name,geometry=EXCLUDED.geometry,corridor_m=EXCLUDED.corridor_m,
    status=EXCLUDED.status,updated_at=clock_timestamp()
  WHERE route_directions.route_id=p_route_id;

  UPDATE route_operating_plan_state SET live_plan_id=p_plan_id,
    default_plan_id=CASE WHEN p.kind='NORMAL' THEN p_plan_id ELSE default_plan_id END
  WHERE route_id=p_route_id;
  UPDATE jeepneys SET tracking_context_version=tracking_context_version+1,
    tracking_context_changed_at=clock_timestamp() WHERE id=ANY(affected);
  UPDATE route_operating_plans SET revision=revision+1,updated_at=clock_timestamp(),
    schedule_status=CASE WHEN p_action='AUTO_START' THEN 'APPLIED' ELSE schedule_status END,
    last_reconcile_error=NULL,last_reconcile_at=clock_timestamp()
  WHERE id=p_plan_id;
  IF p_action IN ('AUTO_RESTORE','CANCEL_RESTORE') THEN
    UPDATE route_operating_plans SET revision=revision+1,updated_at=clock_timestamp(),
      schedule_status=CASE WHEN p_action='AUTO_RESTORE' THEN 'COMPLETED' ELSE 'CANCELLED' END,
      last_reconcile_at=clock_timestamp(),last_reconcile_error=NULL
    WHERE id=previous AND schedule_status='APPLIED';
  END IF;
  INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,metadata)
  VALUES (p_actor,'ROUTE_OPERATING_PLAN_ACTIVATED','TRANSIT_ROUTE',p_route_id::text,
    jsonb_build_object('previousPlanId',previous,'planId',p_plan_id,'source',p_action,'affectedJeepneyCount',affected_count));
  RETURN affected_count;
END;
$$;

-- One due event per call, durable retry metadata avoids a blocked route starving
-- other routes. Actual applied pointer changes only via activate above.
CREATE FUNCTION reconcile_due_route_plans()
RETURNS TABLE(route_id uuid,previous_plan_id uuid,live_plan_id uuid,affected_jeepney_count integer,status text,reason text)
LANGUAGE plpgsql AS $$
DECLARE
  candidate route_operating_plans%ROWTYPE;
  s route_operating_plan_state%ROWTYPE;
  affected integer;
  previous uuid;
  target uuid;
  operation text;
  failure text;
BEGIN
  SELECT p.* INTO candidate FROM route_operating_plans p
  WHERE p.status='APPROVED' AND (
    (p.schedule_status='SCHEDULED' AND p.effective_start<=clock_timestamp()) OR
    (p.schedule_status='APPLIED' AND p.effective_end<=clock_timestamp())
  ) AND (p.last_reconcile_error IS NULL OR p.last_reconcile_at < clock_timestamp()-interval '60 seconds')
  ORDER BY CASE WHEN p.schedule_status='APPLIED' THEN 0 ELSE 1 END,
    p.effective_start,p.id LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(2,hashtext(candidate.route_id::text));
  SELECT * INTO s FROM route_operating_plan_state s0 WHERE s0.route_id=candidate.route_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO candidate FROM route_operating_plans p WHERE p.id=candidate.id FOR UPDATE;
  previous := s.live_plan_id;
  IF candidate.schedule_status='SCHEDULED' AND candidate.effective_end<=clock_timestamp() THEN
    UPDATE route_operating_plans SET schedule_status='COMPLETED',revision=revision+1,
      last_reconcile_error='PLAN_MISSED_WINDOW',last_reconcile_at=clock_timestamp(),updated_at=clock_timestamp()
    WHERE id=candidate.id;
    RETURN QUERY SELECT candidate.route_id,previous,previous,0,'SKIPPED'::text,'PLAN_MISSED_WINDOW'::text;
    RETURN;
  ELSIF candidate.schedule_status='SCHEDULED' AND candidate.effective_start<=clock_timestamp() THEN
    target:=candidate.id; operation:='AUTO_START';
  ELSIF candidate.schedule_status='APPLIED' AND candidate.effective_end<=clock_timestamp()
    AND s.live_plan_id=candidate.id THEN
    target:=s.default_plan_id; operation:='AUTO_RESTORE';
  ELSIF candidate.schedule_status='APPLIED' AND candidate.effective_end<=clock_timestamp()
    AND s.live_plan_id IS DISTINCT FROM candidate.id THEN
    -- Defensive recovery of an inconsistent historical schedule; never claim a switch.
    UPDATE route_operating_plans SET schedule_status='COMPLETED',revision=revision+1,
      last_reconcile_error='PLAN_ORPHANED_SCHEDULE',last_reconcile_at=clock_timestamp(),updated_at=clock_timestamp()
    WHERE id=candidate.id;
    RETURN QUERY SELECT candidate.route_id,previous,previous,0,'SKIPPED'::text,'PLAN_ORPHANED_SCHEDULE'::text;
    RETURN;
  ELSE RETURN;
  END IF;
  BEGIN
    IF target IS NULL THEN RAISE EXCEPTION 'PLAN_DEFAULT_REQUIRED'; END IF;
    affected := activate_route_operating_plan(candidate.route_id,target,NULL::uuid,operation);
    RETURN QUERY SELECT candidate.route_id,previous,target,affected,'APPLIED'::text,NULL::text;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS failure=MESSAGE_TEXT;
    IF failure NOT LIKE 'PLAN_%' THEN RAISE; END IF;
    UPDATE route_operating_plans SET last_reconcile_at=clock_timestamp(),
      last_reconcile_error=failure,updated_at=clock_timestamp() WHERE id=candidate.id;
    RETURN QUERY SELECT candidate.route_id,previous,previous,0,'BLOCKED'::text,failure;
  END;
END;
$$;

-- The Bridge retains read-only authority over business tables. Its sole new
-- capability is the due-only, no-argument reconciler. Fix the trusted schema
-- at migration time; pg_temp last prevents a caller shadowing business tables.
-- Explicit owner grants must be applied to any non-owner API runtime role.
REVOKE ALL ON FUNCTION activate_route_operating_plan(uuid,uuid,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION operating_plan_affected_jeepneys(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION reconcile_due_route_plans() FROM PUBLIC;
ALTER FUNCTION reconcile_due_route_plans() SECURITY DEFINER;
DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION reconcile_due_route_plans() SET search_path TO pg_catalog, %I, public, pg_temp',current_schema());
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='valryde_tracking_bridge') THEN
    IF has_schema_privilege('valryde_tracking_bridge',current_schema(),'CREATE') OR
       has_schema_privilege('valryde_tracking_bridge','public','CREATE') THEN
      RAISE EXCEPTION 'Bridge role must not have CREATE in trusted reconciler schemas';
    END IF;
    EXECUTE format('GRANT EXECUTE ON FUNCTION %I.reconcile_due_route_plans() TO valryde_tracking_bridge',current_schema());
  END IF;
END;
$$;
