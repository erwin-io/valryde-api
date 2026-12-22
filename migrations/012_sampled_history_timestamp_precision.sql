-- Bridge serializes PostgreSQL timestamps through JS Date (millisecond precision).
-- Accept exact or the authoritative truncated instant, never a symmetric tolerance.
-- Enforce exact DB mapping/context cutoffs and store the authoritative mapping timestamp.
SET LOCAL lock_timeout = '5s';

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
    fix_time, device_time, server_time, latitude, longitude, speed_kph, heading
  )
  SELECT NEW.jeepney_id, NEW.mapping_id, m.mapped_at, NEW.context_version,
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
