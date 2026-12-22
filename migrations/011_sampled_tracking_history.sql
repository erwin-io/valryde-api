-- MVP #18/#67: retain one actual, accepted Bridge checkpoint per UTC minute and mapping.
-- No backfill, synthetic positions, Traccar credentials, new Bridge grants or service.
-- Raw telemetry remains in Traccar. Keep measured timestamps, not rounded sample times.
SET LOCAL lock_timeout = '5s';

CREATE TABLE dbo.vehicle_tracking_history_samples (
  jeepney_id uuid NOT NULL REFERENCES dbo.jeepneys(id) ON DELETE RESTRICT,
  mapping_id uuid NOT NULL,
  mapping_mapped_at timestamptz NOT NULL,
  context_version bigint NOT NULL CHECK (context_version > 0),
  sample_minute timestamptz NOT NULL,
  fix_time timestamptz NOT NULL,
  device_time timestamptz NOT NULL,
  server_time timestamptz NOT NULL,
  latitude double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  speed_kph double precision NOT NULL CHECK (speed_kph BETWEEN 0 AND 300),
  heading double precision NOT NULL CHECK (heading >= 0 AND heading < 360),
  PRIMARY KEY (jeepney_id, mapping_id, sample_minute),
  CHECK (sample_minute = date_trunc('minute', fix_time, 'UTC')),
  CHECK (fix_time >= mapping_mapped_at AND server_time >= mapping_mapped_at)
);

CREATE INDEX vehicle_tracking_history_samples_read_idx
  ON dbo.vehicle_tracking_history_samples (jeepney_id, mapping_id, fix_time);

-- Existing restricted writer needs no access to this table. The bounded,
-- fixed SQL executes with the migration owner's rights within the original transaction.
CREATE FUNCTION dbo.retain_vehicle_tracking_history_sample() RETURNS trigger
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
    fix_time, device_time, server_time, latitude, longitude, speed_kph, heading
  )
  SELECT NEW.jeepney_id, NEW.mapping_id, NEW.mapping_mapped_at, NEW.context_version,
    date_trunc('minute', NEW.fix_time, 'UTC'),
    NEW.fix_time, NEW.device_time, NEW.server_time, NEW.latitude, NEW.longitude, NEW.speed_kph, NEW.heading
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
    AND m.gps_device_id = NEW.gps_device_id AND m.mapped_at = NEW.mapping_mapped_at
    AND j.tracking_context_version = NEW.context_version
    AND j.tracking_context_changed_at = NEW.context_cutover_at
  ON CONFLICT (jeepney_id, mapping_id, sample_minute) DO NOTHING;

  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION dbo.retain_vehicle_tracking_history_sample() FROM PUBLIC;
CREATE TRIGGER retain_vehicle_tracking_history_sample
AFTER INSERT OR UPDATE ON dbo.vehicle_latest_states
FOR EACH ROW EXECUTE FUNCTION dbo.retain_vehicle_tracking_history_sample();
