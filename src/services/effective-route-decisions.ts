export function effectiveRouteDecisions(jeepneyScope: string): string {
  return `scoped_jeepneys AS (
    SELECT jeepney.id, jeepney.plate_no FROM jeepneys jeepney WHERE ${jeepneyScope}
  ),
  direct_active AS (
    SELECT assignment.id, assignment.jeepney_id, assignment.route_id
    FROM vehicle_route_assignments assignment
    JOIN scoped_jeepneys scoped ON scoped.id = assignment.jeepney_id
    WHERE assignment.active_to IS NULL
  ),
  group_active AS (
    SELECT membership.jeepney_id,
      (array_agg(assignment.id ORDER BY assignment.active_from DESC, assignment.id))[1] AS assignment_id,
      (array_agg(assignment.group_id ORDER BY assignment.active_from DESC, assignment.id))[1] AS group_id,
      (array_agg(assignment.route_id ORDER BY assignment.active_from DESC, assignment.id))[1]
        AS route_id,
      array_agg(assignment.route_id) AS route_ids,
      count(*) AS assignment_count
    FROM scoped_jeepneys scoped
    JOIN fleet_group_jeepneys membership ON membership.jeepney_id = scoped.id
    JOIN vehicle_route_assignments assignment
      ON assignment.group_id = membership.group_id AND assignment.active_to IS NULL
    GROUP BY membership.jeepney_id
  ),
  effective_route_decisions AS (
    SELECT scoped.id AS jeepney_id, scoped.plate_no,
      CASE
        WHEN direct.id IS NOT NULL THEN 'DIRECT'
        WHEN inherited.assignment_count = 1 THEN 'GROUP'
        WHEN inherited.assignment_count > 1 THEN 'CONFLICT'
      END AS source,
      CASE
        WHEN direct.id IS NOT NULL THEN direct.id
        WHEN inherited.assignment_count = 1 THEN inherited.assignment_id
      END AS assignment_id,
      CASE WHEN direct.id IS NULL AND inherited.assignment_count = 1 THEN inherited.group_id END AS group_id,
      CASE
        WHEN direct.id IS NOT NULL THEN direct.route_id
        WHEN inherited.assignment_count = 1 THEN inherited.route_id
      END AS route_id,
      CASE WHEN direct.id IS NULL THEN inherited.route_ids END AS inherited_route_ids
    FROM scoped_jeepneys scoped
    LEFT JOIN direct_active direct ON direct.jeepney_id = scoped.id
    LEFT JOIN group_active inherited ON inherited.jeepney_id = scoped.id
  )`;
}
