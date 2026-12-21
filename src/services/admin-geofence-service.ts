import type pg from 'pg';

import { ApiError } from '../lib/api-error.js';

type Coordinate = [number, number];
export type GeofenceShape =
  | { type: 'Circle'; center: Coordinate; radiusMeters: number }
  | { type: 'Polygon'; coordinates: [Coordinate[]] };

interface GeofenceRow {
  id: string;
  name: string;
  shape: { type: 'Point'; coordinates: Coordinate } | Extract<GeofenceShape, { type: 'Polygon' }>;
  radius_meters: number | null;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
}

const projection = `id, name, ST_AsGeoJSON(shape, 15)::json AS shape, radius_meters,
  created_at, updated_at, archived_at`;

function serialize(row: GeofenceRow) {
  const shape: GeofenceShape = row.shape.type === 'Polygon'
    ? row.shape
    : { type: 'Circle', center: row.shape.coordinates, radiusMeters: row.radius_meters! };
  return {
    id: row.id, name: row.name, shape, createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(), archivedAt: row.archived_at?.toISOString() ?? null,
  };
}

function requireRow(row: GeofenceRow | undefined): GeofenceRow {
  if (row === undefined) throw new ApiError(404, 'NOT_FOUND', 'Geofence not found');
  return row;
}

function validateName(name: string | undefined): string | undefined {
  const trimmed = name?.trim();
  if (trimmed === '') throw new ApiError(400, 'VALIDATION_ERROR', 'Geofence name is required');
  return trimmed;
}

function shapeParameters(shape: GeofenceShape | undefined): [string | null, number | null] {
  if (shape === undefined) return [null, null];
  const fields = shape.type === 'Circle' ? ['type', 'center', 'radiusMeters'] : ['type', 'coordinates'];
  if (Object.keys(shape).some((key) => !fields.includes(key))) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Unexpected geofence shape field');
  }
  if (shape.type === 'Circle') {
    return [JSON.stringify({ type: 'Point', coordinates: shape.center }), shape.radiusMeters];
  }

  const ring = shape.coordinates[0];
  const first = ring[0], last = ring.at(-1);
  if (first === undefined || last === undefined || first[0] !== last[0] || first[1] !== last[1]) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Polygon’s outer ring must be closed');
  }
  // GeoJSON geometry is planar. Avoid silently treating an antimeridian-crossing edge as almost the
  // whole globe; these are small local overlays. The DB separately checks geometry validity.
  if (ring.some((point, index) => index > 0 && Math.abs(point[0] - ring[index - 1]![0]) > 180)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Polygon edges cannot cross the antimeridian');
  }
  return [JSON.stringify(shape), null];
}

function handleShapeConstraint(error: unknown): never {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23514') {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Geofence name or geometry does not meet the constraints');
  }
  throw error;
}

export class AdminGeofenceService {
  constructor(private readonly db: Pick<pg.Pool, 'query'>) {}

  async list(includeArchived: boolean, limit: number, offset: number) {
    const result = await this.db.query<GeofenceRow>(
      `SELECT ${projection} FROM admin_geofences
       WHERE ($1::boolean OR archived_at IS NULL)
       ORDER BY name, id LIMIT $2 OFFSET $3`, [includeArchived, limit + 1, offset],
    );
    return { geofences: result.rows.slice(0, limit).map(serialize), hasMore: result.rows.length > limit };
  }

  async get(id: string) {
    const result = await this.db.query<GeofenceRow>(`SELECT ${projection} FROM admin_geofences WHERE id = $1`, [id]);
    return serialize(requireRow(result.rows[0]));
  }

  async create(actor: string, input: { name: string; shape: GeofenceShape }) {
    try {
      const result = await this.db.query<GeofenceRow>(
        `WITH change AS (
           INSERT INTO admin_geofences (name, shape, radius_meters)
           VALUES ($2, ST_GeomFromGeoJSON($3::text), $4) RETURNING *
         ), audit AS (
           INSERT INTO audit_logs(actor_user_id, action, entity_type, entity_id)
           SELECT $1, 'GEOFENCE_CREATED', 'ADMIN_GEOFENCE', id::text FROM change
         ) SELECT ${projection} FROM change`, [actor, validateName(input.name), ...shapeParameters(input.shape)],
      );
      return serialize(requireRow(result.rows[0]));
    } catch (error) {
      handleShapeConstraint(error);
    }
  }

  async update(actor: string, id: string, input: { name?: string; shape?: GeofenceShape }) {
    try {
      const result = await this.db.query<GeofenceRow>(
        `WITH change AS (
           UPDATE admin_geofences SET
             name = COALESCE($3, name),
             shape = COALESCE(ST_GeomFromGeoJSON($4::text), shape),
             radius_meters = CASE WHEN $4::text IS NULL THEN radius_meters ELSE $5::integer END,
             updated_at = clock_timestamp()
           WHERE id = $2 AND archived_at IS NULL RETURNING *
         ), audit AS (
           INSERT INTO audit_logs(actor_user_id, action, entity_type, entity_id)
           SELECT $1, 'GEOFENCE_UPDATED', 'ADMIN_GEOFENCE', id::text FROM change
         ) SELECT ${projection} FROM change`, [actor, id, validateName(input.name), ...shapeParameters(input.shape)],
      );
      if (result.rows[0] !== undefined) return serialize(result.rows[0]);
      await this.get(id);
      throw new ApiError(409, 'CONFLICT', 'Archived geofences cannot be edited');
    } catch (error) {
      handleShapeConstraint(error);
    }
  }

  async archive(actor: string, id: string): Promise<void> {
    const result = await this.db.query<{ id: string }>(
      `WITH change AS (
         UPDATE admin_geofences SET archived_at = statement_timestamp(), updated_at = statement_timestamp()
         WHERE id = $2 AND archived_at IS NULL RETURNING id
       ), audit AS (
         INSERT INTO audit_logs(actor_user_id, action, entity_type, entity_id)
         SELECT $1, 'GEOFENCE_ARCHIVED', 'ADMIN_GEOFENCE', id::text FROM change
       ) SELECT id FROM change`, [actor, id],
    );
    if (result.rowCount === 0) await this.get(id);
  }
}
