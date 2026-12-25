import type pg from 'pg';
import type { ExplorerCity } from '../data/metro-cebu-boundaries.js';

interface Coordinates {
  lat: number;
  lng: number;
}

export type ExplorerScope =
  | { mode: 'all' }
  | ({ mode: 'nearby'; radiusM: number } & Coordinates)
  | { mode: 'city'; city: ExplorerCity }
  | { mode: 'viewport'; west: number; south: number; east: number; north: number };

export interface ExplorerRoute {
  id: string;
  routeCode: string;
  publicName: string;
  description: string | null;
  routeColorHex: string;
  directions: Array<{
    id: string;
    directionLabel: string;
    originName: string;
    destinationName: string;
  }>;
  /** Straight-line distance to the nearest active route geometry, not to a jeepney. */
  distanceM: number | null;
}

export interface ExplorerInput {
  scope: ExplorerScope;
  q?: string;
  page: number;
  pageSize: number;
}

/** Public route catalogue only. No live vehicle records, assignments, user identity or tracking data. */
export class TransitExplorerService {
  constructor(private readonly pool: pg.Pool) {}

  async explore(input: ExplorerInput): Promise<{
    routes: ExplorerRoute[];
    total: number;
  }> {
    const { scope } = input;
    // Parameters 1–3 are shared across every mode. Mode-specific SQL fragments are
    // fixed by the discriminated union; caller-supplied values are never interpolated.
    const values: Array<string | number | null> = [
      input.q?.trim().toLowerCase() || null,
      input.pageSize,
      (input.page - 1) * input.pageSize,
    ];
    let geometry: string;
    let predicate: string;
    let distance: string;
    switch (scope.mode) {
      case 'nearby':
        values.push(scope.lng, scope.lat, scope.radiusM);
        geometry = 'ST_SetSRID(ST_MakePoint($4, $5), 4326)';
        // Conservative degree prefilter uses the existing GiST geometry index.
        // At Philippine latitudes one degree is over 100 km along either axis.
        predicate = 'ST_DWithin(rd.geometry, area.geom, $6::float8 / 100000) AND ST_DWithin(rd.geometry::geography, area.geom::geography, $6::float8)';
        distance = 'round(min(ST_Distance(rd.geometry::geography, area.geom::geography)))::int';
        break;
      case 'city':
        values.push(scope.city.boundaryGeoJson);
        geometry = 'ST_SetSRID(ST_GeomFromGeoJSON($4::text), 4326)';
        predicate = 'ST_Intersects(rd.geometry, area.geom)';
        distance = 'NULL::int';
        break;
      case 'viewport':
        values.push(scope.west, scope.south, scope.east, scope.north);
        geometry = 'ST_MakeEnvelope($4, $5, $6, $7, 4326)';
        predicate = 'ST_Intersects(rd.geometry, area.geom)';
        distance = 'NULL::int';
        break;
      case 'all':
        // All registered active routes are discoverable, even if no direction or
        // online vehicle is present. Skip spatial comparisons in this mode.
        geometry = 'NULL::geometry';
        predicate = 'false';
        distance = 'NULL::int';
        break;
    }
    const result = await this.pool.query<{ routes: ExplorerRoute[]; total: string }>(
      `WITH area AS (SELECT ${geometry} AS geom),
           spatial_matches AS (
             SELECT rd.route_id, ${distance} AS distance_m
             FROM route_directions rd CROSS JOIN area
             WHERE rd.status = 'ACTIVE' AND (${predicate})
             GROUP BY rd.route_id
           ),
           eligible AS (
             SELECT tr.id, tr.route_code, tr.public_name, tr.description, tr.route_color_hex,
                    spatial_matches.distance_m,
                    CASE WHEN lower(tr.route_code::text) = $1::text THEN 0 ELSE 1 END AS search_rank
             FROM transit_routes tr
             LEFT JOIN spatial_matches ON spatial_matches.route_id = tr.id
             WHERE tr.status = 'ACTIVE'
               ${scope.mode === 'all' ? '' : 'AND spatial_matches.route_id IS NOT NULL'}
               AND ($1::text IS NULL
                 OR strpos(lower(tr.route_code::text), $1) > 0
                 OR strpos(lower(tr.public_name), $1) > 0
                 OR strpos(lower(COALESCE(tr.description, '')), $1) > 0
                 OR EXISTS (
                   SELECT 1 FROM route_directions rd
                   WHERE rd.route_id = tr.id AND rd.status = 'ACTIVE'
                     AND (strpos(lower(rd.direction_label), $1) > 0
                       OR strpos(lower(rd.origin_name), $1) > 0
                       OR strpos(lower(rd.destination_name), $1) > 0)
                 ))
           ),
           page_routes AS (
             SELECT * FROM eligible
             ORDER BY search_rank, distance_m NULLS LAST, route_code, id
             LIMIT $2 OFFSET $3
           )
       SELECT (SELECT count(*)::text FROM eligible) AS total,
              COALESCE(jsonb_agg(
                jsonb_build_object(
                  'id', page_routes.id,
                  'routeCode', page_routes.route_code,
                  'publicName', page_routes.public_name,
                  'description', page_routes.description,
                  'routeColorHex', page_routes.route_color_hex,
                  'distanceM', page_routes.distance_m,
                  'directions', COALESCE((
                    SELECT jsonb_agg(jsonb_build_object(
                      'id', rd.id, 'directionLabel', rd.direction_label,
                      'originName', rd.origin_name, 'destinationName', rd.destination_name
                    ) ORDER BY rd.direction_label, rd.id)
                    FROM route_directions rd
                    WHERE rd.route_id = page_routes.id AND rd.status = 'ACTIVE'
                  ), '[]'::jsonb)
                ) ORDER BY search_rank, distance_m NULLS LAST, route_code, id
              ), '[]'::jsonb) AS routes
       FROM page_routes`,
      values,
    );
    const row = result.rows[0];
    return { routes: row?.routes ?? [], total: Number(row?.total ?? 0) };
  }
}
