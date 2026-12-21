-- Independent Admin map overlays. Route-direction geometry and compliance remain unchanged.
CREATE TABLE admin_geofences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 120),
  shape geometry(Geometry, 4326) NOT NULL,
  radius_meters integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  CHECK (
    (GeometryType(shape) = 'POINT' AND radius_meters IS NOT NULL
      AND radius_meters BETWEEN 1 AND 100000)
    OR (GeometryType(shape) = 'POLYGON' AND radius_meters IS NULL
      AND ST_NPoints(shape) BETWEEN 4 AND 500
      AND ST_NumInteriorRings(shape) = 0)
  ),
  CHECK (NOT ST_IsEmpty(shape) AND ST_IsValid(shape)),
  CHECK (ST_XMin(shape) >= -180 AND ST_XMax(shape) <= 180
    AND ST_YMin(shape) >= -90 AND ST_YMax(shape) <= 90)
);

CREATE INDEX admin_geofences_active_name_idx ON admin_geofences (name, id)
  WHERE archived_at IS NULL;
