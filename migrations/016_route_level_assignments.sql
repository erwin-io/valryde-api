-- Route-level assignment: historical IDs and intervals remain untouched.
SET LOCAL lock_timeout = '5s';

ALTER TABLE route_directions ADD CONSTRAINT route_directions_route_id_id_unique UNIQUE(route_id,id);
ALTER TABLE vehicle_route_assignments ADD COLUMN route_id uuid REFERENCES transit_routes(id) ON DELETE RESTRICT;
UPDATE vehicle_route_assignments a SET route_id=d.route_id FROM route_directions d WHERE d.id=a.route_direction_id;
ALTER TABLE vehicle_route_assignments ALTER COLUMN route_id SET NOT NULL, ALTER COLUMN route_direction_id DROP NOT NULL;
ALTER TABLE vehicle_route_assignments ADD CONSTRAINT vehicle_route_assignments_legacy_direction_route_fk
  FOREIGN KEY(route_id,route_direction_id) REFERENCES route_directions(route_id,id) ON DELETE RESTRICT;
CREATE INDEX vehicle_route_assignments_route_idx ON vehicle_route_assignments(route_id, active_from DESC);

-- Route identity is immutable for an assignment record. Reassignment closes
-- the old interval and inserts a new route-only row; preserve legacy direction
-- IDs verbatim on previously existing historical records.
CREATE FUNCTION enforce_route_assignment_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' AND NEW.route_direction_id IS NOT NULL THEN
    RAISE EXCEPTION 'New assignments must use route identity only' USING ERRCODE='23514';
  ELSIF TG_OP='UPDATE' AND (NEW.route_id IS DISTINCT FROM OLD.route_id OR
    NEW.route_direction_id IS DISTINCT FROM OLD.route_direction_id) THEN
    RAISE EXCEPTION 'Assignment route identity is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER route_assignment_identity_guard BEFORE INSERT OR UPDATE OF route_id,route_direction_id
  ON vehicle_route_assignments FOR EACH ROW EXECUTE FUNCTION enforce_route_assignment_identity();

-- Latest state is derived, not canonical assignment. Keep the route independently
-- of the observed direction; old direction-based snapshots are fenced below.
ALTER TABLE vehicle_latest_states ADD COLUMN route_id uuid REFERENCES transit_routes(id) ON DELETE RESTRICT;
UPDATE vehicle_latest_states s SET route_id=d.route_id FROM route_directions d WHERE d.id=s.route_direction_id;
ALTER TABLE vehicle_latest_states DROP CONSTRAINT vehicle_latest_states_route_resolution_check;
ALTER TABLE vehicle_latest_states ADD CONSTRAINT vehicle_latest_states_route_resolution_check
  CHECK (route_resolution IN ('UNASSIGNED','RESOLVED','CONFLICT','INACTIVE','AMBIGUOUS'));
ALTER TABLE vehicle_latest_states ADD CONSTRAINT vehicle_latest_states_route_direction_route_fk
  FOREIGN KEY(route_id,route_direction_id) REFERENCES route_directions(route_id,id) ON DELETE RESTRICT;
ALTER TABLE vehicle_latest_states ADD CONSTRAINT vehicle_latest_states_route_observation_check
  CHECK ((route_direction_id IS NULL OR route_id IS NOT NULL)
         AND (route_resolution <> 'AMBIGUOUS' OR (route_id IS NOT NULL AND route_direction_id IS NULL AND route_compliance IN ('UNKNOWN','OFF_ROUTE')))
         AND (route_resolution <> 'RESOLVED' OR route_id IS NOT NULL));
-- The former compliance constraint assumed every route had one assigned direction.
-- An unambiguous route-wide deviation may have no observed direction.
DO $$
DECLARE name_of_check text;
BEGIN
  SELECT conname INTO STRICT name_of_check FROM pg_constraint
  WHERE conrelid='vehicle_latest_states'::regclass AND contype='c' AND conname<>'vehicle_latest_states_route_observation_check'
    AND pg_get_constraintdef(oid) LIKE '%route_compliance%UNKNOWN%route_resolution%RESOLVED%';
  EXECUTE format('ALTER TABLE vehicle_latest_states DROP CONSTRAINT %I',name_of_check);
END $$;
ALTER TABLE vehicle_latest_states ADD CONSTRAINT vehicle_latest_states_route_compliance_resolution_check
  CHECK (route_compliance='UNKNOWN' OR route_resolution='RESOLVED' OR
    (route_resolution='AMBIGUOUS' AND route_id IS NOT NULL AND route_direction_id IS NULL AND route_compliance='OFF_ROUTE'));
CREATE INDEX vehicle_latest_states_route_idx ON vehicle_latest_states(route_id, jeepney_id);

ALTER TABLE route_compliance_events ADD COLUMN route_id uuid REFERENCES transit_routes(id) ON DELETE RESTRICT;
UPDATE route_compliance_events e SET route_id=d.route_id FROM route_directions d WHERE d.id=e.route_direction_id;
ALTER TABLE route_compliance_events ALTER COLUMN route_id SET NOT NULL, ALTER COLUMN route_direction_id DROP NOT NULL;
ALTER TABLE route_compliance_events ADD CONSTRAINT route_compliance_events_route_direction_route_fk
  FOREIGN KEY(route_id,route_direction_id) REFERENCES route_directions(route_id,id) ON DELETE RESTRICT;
CREATE INDEX route_compliance_events_route_idx ON route_compliance_events(route_id,fix_time DESC,id);

-- The existing minute-sample table never recorded route identity. Preserve
-- all old samples as unknown provenance; new measured samples capture the
-- assigned route and actual observed direction without copying current geometry
-- onto older records. Historical IDs remain meaningful even after retirement.
ALTER TABLE dbo.vehicle_tracking_history_samples
  ADD COLUMN route_id uuid,
  ADD COLUMN route_direction_id uuid,
  ADD CONSTRAINT sampled_history_direction_requires_route CHECK (route_direction_id IS NULL OR route_id IS NOT NULL);

CREATE OR REPLACE FUNCTION dbo.retain_vehicle_tracking_history_sample() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.location_status <> 'FRESH' OR NEW.location_reason <> 'VALID_FIX'
    OR NEW.fix_time IS NULL OR NEW.fix_time < NEW.mapping_mapped_at
    OR NEW.server_time < NEW.mapping_mapped_at
    OR NEW.context_version IS NULL OR NEW.context_cutover_at IS NULL
    OR NEW.fix_time < NEW.context_cutover_at OR NEW.server_time < NEW.context_cutover_at
  THEN RETURN NULL; END IF;

  -- Ignore mere timing/status/revision changes and repeat observations.
  IF TG_OP = 'UPDATE' THEN
    IF NEW.mapping_id IS NOT DISTINCT FROM OLD.mapping_id
      AND NEW.fix_time IS NOT DISTINCT FROM OLD.fix_time
      AND NEW.traccar_position_id IS NOT DISTINCT FROM OLD.traccar_position_id
    THEN RETURN NULL; END IF;
  END IF;

  INSERT INTO dbo.vehicle_tracking_history_samples (
    jeepney_id, mapping_id, mapping_mapped_at, context_version, sample_minute,
    fix_time, device_time, server_time, latitude, longitude, speed_kph, heading, route_id, route_direction_id
  )
  SELECT NEW.jeepney_id, NEW.mapping_id, m.mapped_at, NEW.context_version,
    date_trunc('minute', NEW.fix_time, 'UTC'),
    NEW.fix_time, NEW.device_time, NEW.server_time, NEW.latitude, NEW.longitude, NEW.speed_kph, NEW.heading, NEW.route_id,
    CASE WHEN NEW.route_resolution='RESOLVED' THEN NEW.route_direction_id END
  FROM dbo.traccar_device_mappings m
  JOIN dbo.gps_devices d ON d.id = m.gps_device_id AND d.status = 'ACTIVE'
  JOIN dbo.jeepneys j ON j.id = m.jeepney_id AND j.status = 'ACTIVE'
  JOIN dbo.gps_setup_requests s ON s.id = m.gps_setup_request_id
    AND s.jeepney_id = m.jeepney_id AND s.status = 'INSTALLED' AND s.verification_status = 'VERIFIED'
  JOIN dbo.vehicle_applications a ON a.id = s.vehicle_application_id AND a.jeepney_id = m.jeepney_id
    AND a.status = 'APPROVED'
  JOIN dbo.tracking_bridge_leases lease ON lease.deployment_key = 'primary'
    AND lease.fence = NEW.writer_fence AND lease.owner_id IS NOT NULL
    AND lease.expires_at > clock_timestamp()
    AND lease.phase IN ('RECONCILING', 'RUNNING')
  WHERE m.id = NEW.mapping_id AND m.jeepney_id = NEW.jeepney_id
    AND m.gps_device_id = NEW.gps_device_id
    AND (m.mapped_at = NEW.mapping_mapped_at
      OR date_trunc('milliseconds', m.mapped_at, 'UTC') = NEW.mapping_mapped_at)
    AND NEW.fix_time >= m.mapped_at AND NEW.server_time >= m.mapped_at
    AND j.tracking_context_version = NEW.context_version
    AND (j.tracking_context_changed_at = NEW.context_cutover_at
      OR date_trunc('milliseconds', j.tracking_context_changed_at, 'UTC') = NEW.context_cutover_at)
    AND NEW.fix_time >= j.tracking_context_changed_at AND NEW.server_time >= j.tracking_context_changed_at
  ON CONFLICT (jeepney_id, mapping_id, sample_minute) DO NOTHING;

  RETURN NULL;
END
$$;

-- Existing observations were based on direction assignment, not measured
-- direction. Bump every assigned vehicle context once; no historical telemetry
-- or assignment row is deleted or altered beyond derived route identifiers.
UPDATE jeepneys j SET tracking_context_version=tracking_context_version+1,
  tracking_context_changed_at=clock_timestamp()
WHERE EXISTS (
  SELECT 1 FROM vehicle_route_assignments a WHERE a.active_to IS NULL AND a.jeepney_id=j.id
  UNION ALL
  SELECT 1 FROM vehicle_route_assignments a JOIN fleet_group_jeepneys m ON m.group_id=a.group_id
    WHERE a.active_to IS NULL AND m.jeepney_id=j.id
);

CREATE OR REPLACE FUNCTION operating_plan_affected_jeepneys(p_route_id uuid) RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT assignment.jeepney_id FROM vehicle_route_assignments assignment
  WHERE assignment.active_to IS NULL AND assignment.jeepney_id IS NOT NULL AND assignment.route_id=p_route_id
  UNION
  SELECT membership.jeepney_id FROM vehicle_route_assignments assignment
  JOIN fleet_group_jeepneys membership ON membership.group_id=assignment.group_id
  WHERE assignment.active_to IS NULL AND assignment.route_id=p_route_id
$$;

-- Called by both Admin API and scheduled Bridge reconciler. Invoker privileges,
-- route -> direction -> jeepney advisory lock order and same version/cutover.
CREATE OR REPLACE FUNCTION activate_route_operating_plan(p_route_id uuid,p_plan_id uuid,p_actor uuid,p_action text)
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

  -- A permanent assignment names the route, not a particular direction.
  -- Any valid approved plan may replace its geometry/direction set.
  IF NOT EXISTS (
    SELECT 1 FROM route_operating_plan_directions d WHERE d.plan_id=p_plan_id AND d.status='ACTIVE'
  ) THEN RAISE EXCEPTION 'PLAN_NO_ACTIVE_DIRECTIONS'; END IF;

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

