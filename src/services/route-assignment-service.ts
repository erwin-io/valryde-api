import type pg from 'pg';
import type { User } from '../domain/identity.js';
import type { VehicleRouteAssignment } from '../domain/transit.js';
import {
  runContextMutation,
  lockTrackingAnchors,
  type QueryExecutor,
} from '../db/tracking-context.js';
import { ApiError } from '../lib/api-error.js';
import { effectiveRouteDecisions } from './effective-route-decisions.js';

export interface AssignmentRow {
  id: string;
  jeepney_id: string | null;
  group_id: string | null;
  route_id: string;
  route_direction_id: string | null;
  assigned_by_user_id: string;
  active_from: Date;
  active_to: Date | null;
}
export interface AssignmentInput {
  routeId: string;
  jeepneyId?: string;
  groupId?: string;
}
export type RequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN';
interface RequestRow {
  id: string;
  operator_id: string;
  submitted_by_user_id: string;
  jeepney_id: string | null;
  group_id: string | null;
  current_assignment_id: string;
  current_route_id: string;
  route_id: string;
  reason: string | null;
  status: RequestStatus;
  review_notes: string | null;
  reviewed_by_user_id: string | null;
  reviewed_at: Date | null;
  approved_assignment_id: string | null;
  created_at: Date;
  updated_at: Date;
}
interface DisplayRow extends RequestRow {
  current_route_code: string;
  route_code: string;
  jeepney_plate_no: string | null;
  group_name: string | null;
  operator_name: string;
  submitted_by_name: string;
}
interface Target {
  jeepneyId: string | null;
  groupId: string | null;
  routeId: string;
}
interface RequestFilters {
  status?: RequestStatus;
  routeId?: string;
  jeepneyId?: string;
  groupId?: string;
  operatorId?: string;
  page: number;
  pageSize: number;
}
const displayJoins = `FROM route_change_requests r JOIN operators o ON o.id=r.operator_id
  JOIN users owner ON owner.id=o.owner_user_id JOIN users submitter ON submitter.id=r.submitted_by_user_id
  JOIN transit_routes original ON original.id=r.current_route_id JOIN transit_routes requested ON requested.id=r.route_id
  LEFT JOIN jeepneys j ON j.id=r.jeepney_id LEFT JOIN fleet_groups g ON g.id=r.group_id`;
const displayFields = `r.*,original.route_code AS current_route_code,requested.route_code AS route_code,
  j.plate_no AS jeepney_plate_no,g.name AS group_name,owner.display_name AS operator_name,submitter.display_name AS submitted_by_name`;

export class RouteAssignmentService {
  constructor(private readonly pool: pg.Pool) {}

  async assignInitial(actor: User, input: AssignmentInput): Promise<VehicleRouteAssignment> {
    if (!actor.roles.includes('OPERATOR'))
      throw new ApiError(403, 'FORBIDDEN', 'An Operator account is required');
    const target = normalizeTarget(input);
    await this.requireActiveRoute(this.pool, target.routeId);
    await this.requireOwned(
      this.pool,
      target,
      await this.operator(this.pool, actor.id),
      false,
      false,
    );
    try {
      const result = await runContextMutation<{
        assignment: VehicleRouteAssignment;
        changed: boolean;
      }>(this.pool, {
        affected: (db) => affected(db, target),
        lockAnchors: (db) => anchors(db, target),
        shouldBump: (value) => value.changed,
        apply: async (db) => {
          const operatorId = await this.operator(db, actor.id, true);
          await this.requireOwned(db, target, operatorId);
          await this.requireActiveRoute(db, target.routeId);
          const current = await this.current(db, target);
          if (current) {
            if (current.route_id !== target.routeId)
              throw new ApiError(
                409,
                'ROUTE_CHANGE_REQUEST_REQUIRED',
                'Submit a route-change request to change the current assignment',
              );
            return { assignment: mapAssignment(current), changed: false };
          }
          await this.assertGroupConflict(db, target);
          return { assignment: await this.applyAssignment(db, actor.id, target), changed: true };
        },
      });
      return result.assignment;
    } catch (error) {
      throw assignmentError(error);
    }
  }

  /**
   * Called only while FleetService holds the jeepney advisory key and group/vehicle row locks.
   * A membership removal is not authorization to switch a permanent route. Preserve the
   * sole effective inherited assignment as direct before deleting the membership.
   * The route's affected jeepney set does not grow, so this needs no new route anchor.
   */
  async preserveInheritedRouteOnRemoval(
    db: QueryExecutor,
    actor: User,
    jeepneyId: string,
    groupId: string,
  ): Promise<void> {
    const row = (
      await db.query<{ route_id: string; assignment_id: string }>(
        `WITH ${effectiveRouteDecisions('jeepney.id=$1')}
      SELECT route_id,assignment_id FROM effective_route_decisions WHERE source='GROUP' AND group_id=$2`,
        [jeepneyId, groupId],
      )
    ).rows[0];
    if (!row) return;
    if (!actor.roles.includes('ADMIN')) {
      // Scope is rechecked in the removal transaction, not trusted from its preflight.
      const operatorId = await this.operator(db, actor.id, true);
      const target = await db.query(
        `SELECT 1 FROM jeepneys j JOIN fleet_groups g ON g.id=$2
        WHERE j.id=$1 AND j.operator_id=$3 AND g.operator_id=$3`,
        [jeepneyId, groupId, operatorId],
      );
      if (target.rowCount !== 1)
        throw new ApiError(403, 'FORBIDDEN', 'Assignment target is outside operator scope');
    }
    await this.applyAssignment(
      db,
      actor.id,
      { jeepneyId, groupId: null, routeId: row.route_id },
      { groupId, sourceAssignmentId: row.assignment_id },
    );
  }

  async submit(actor: User, input: AssignmentInput & { reason?: string }) {
    if (!actor.roles.includes('OPERATOR'))
      throw new ApiError(403, 'FORBIDDEN', 'An Operator account is required');
    const target = normalizeTarget(input);
    const reason = normalizeNotes(input.reason);
    await this.requireOwned(
      this.pool,
      target,
      await this.operator(this.pool, actor.id),
      false,
      false,
    );
    try {
      return await runContextMutation(this.pool, {
        affected: (db) => affected(db, target),
        lockAnchors: (db) => anchors(db, target),
        shouldBump: () => false,
        apply: async (db) => {
          const operatorId = await this.operator(db, actor.id, true);
          await this.requireOwned(db, target, operatorId);
          await this.requireActiveRoute(db, target.routeId);
          const current = await this.current(db, target);
          if (!current)
            throw new ApiError(
              409,
              'ROUTE_CHANGE_NOT_REQUIRED',
              'No active route assignment; use initial assignment',
            );
          if (current.route_id === target.routeId)
            throw new ApiError(
              409,
              'ROUTE_CHANGE_NOT_REQUIRED',
              'The target already uses this route',
            );
          await this.assertGroupConflict(db, target);
          const recent = await db.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM route_change_requests
            WHERE operator_id=$1 AND created_at >= statement_timestamp()-interval '1 hour'`,
            [operatorId],
          );
          if ((recent.rows[0]?.count ?? 0) >= 10)
            throw new ApiError(429, 'RATE_LIMITED', 'Route request submission limit reached');
          const row = required(
            (
              await db.query<RequestRow>(
                `INSERT INTO route_change_requests(operator_id,submitted_by_user_id,
            jeepney_id,group_id,current_assignment_id,current_route_id,route_id,reason)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
                [
                  operatorId,
                  actor.id,
                  target.jeepneyId,
                  target.groupId,
                  current.id,
                  current.route_id,
                  target.routeId,
                  reason,
                ],
              )
            ).rows[0],
          );
          await this.auditRequest(db, actor.id, 'SUBMITTED', row);
          return this.detail(db, row.id);
        },
      });
    } catch (error) {
      if (pgCode(error) === '23505')
        throw new ApiError(
          409,
          'ROUTE_CHANGE_REQUEST_PENDING',
          'A pending request already exists for this target',
        );
      throw error;
    }
  }

  async list(actor: User, input: RequestFilters) {
    const admin = actor.roles.includes('ADMIN');
    if (!admin && input.operatorId)
      throw new ApiError(403, 'FORBIDDEN', 'Operator filtering requires Admin access');
    const operatorId = admin
      ? (input.operatorId ?? null)
      : await this.operator(this.pool, actor.id);
    const values = [
      operatorId,
      input.status ?? null,
      input.routeId ?? null,
      input.jeepneyId ?? null,
      input.groupId ?? null,
      admin ? null : actor.id,
    ];
    const results = await this.pool.query<DisplayRow & { total: number }>(
      `WITH filtered AS (
      SELECT ${displayFields} ${displayJoins} WHERE ($1::uuid IS NULL OR r.operator_id=$1)
      AND ($2::route_change_request_status IS NULL OR r.status=$2) AND ($3::uuid IS NULL OR r.route_id=$3)
      AND ($4::uuid IS NULL OR r.jeepney_id=$4) AND ($5::uuid IS NULL OR r.group_id=$5)
      AND ($6::uuid IS NULL OR (o.owner_user_id=$6 AND o.status='ACTIVE' AND owner.status='ACTIVE'))
    ), page_rows AS (SELECT * FROM filtered ORDER BY created_at DESC,id LIMIT $7 OFFSET $8)
    SELECT page_rows.*,summary.total FROM (SELECT count(*)::int AS total FROM filtered) summary
    LEFT JOIN page_rows ON true ORDER BY page_rows.created_at DESC,page_rows.id`,
      [...values, input.pageSize, (input.page - 1) * input.pageSize],
    );
    const total = results.rows[0]?.total ?? 0;
    return {
      requests: results.rows.filter((row) => row.id !== null).map(toDto),
      pagination: {
        page: input.page,
        pageSize: input.pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / input.pageSize)),
      },
    };
  }

  async get(actor: User, id: string) {
    const operatorId = actor.roles.includes('ADMIN')
      ? null
      : await this.operator(this.pool, actor.id);
    return this.detail(this.pool, id, operatorId, operatorId ? actor.id : null);
  }

  async withdraw(actor: User, id: string) {
    if (!actor.roles.includes('OPERATOR'))
      throw new ApiError(403, 'FORBIDDEN', 'An Operator account is required');
    return this.changeStatus(actor, id, 'WITHDRAWN', null);
  }

  async review(actor: User, id: string, decision: 'APPROVED' | 'REJECTED', rawNotes?: string) {
    if (!actor.roles.includes('ADMIN'))
      throw new ApiError(403, 'FORBIDDEN', 'Administrator access required');
    const notes = normalizeNotes(rawNotes);
    if (decision === 'REJECTED') {
      if (!notes) throw new ApiError(400, 'VALIDATION_ERROR', 'Rejection notes are required');
      return this.changeStatus(actor, id, decision, notes);
    }
    const snapshot = required(
      (await this.pool.query<RequestRow>('SELECT * FROM route_change_requests WHERE id=$1', [id]))
        .rows[0],
    );
    pending(snapshot);
    const target: Target = {
      jeepneyId: snapshot.jeepney_id,
      groupId: snapshot.group_id,
      routeId: snapshot.route_id,
    };
    try {
      return await runContextMutation(this.pool, {
        affected: (db) => affected(db, target),
        lockAnchors: (db) => anchors(db, target, [snapshot.current_route_id]),
        apply: async (db) => {
          // The submitter must still own the active operator business and target.
          const operator = await db.query(
            "SELECT 1 FROM operators o JOIN users u ON u.id=o.owner_user_id WHERE o.id=$1 AND o.owner_user_id=$2 AND o.status='ACTIVE' AND u.status='ACTIVE' AND EXISTS(SELECT 1 FROM user_roles ur WHERE ur.user_id=u.id AND ur.role='OPERATOR') FOR UPDATE OF o FOR SHARE OF u",
            [snapshot.operator_id, snapshot.submitted_by_user_id],
          );
          if (operator.rowCount !== 1) throw staleRequest();
          const request = required(
            (
              await db.query<RequestRow>(
                'SELECT * FROM route_change_requests WHERE id=$1 FOR UPDATE',
                [id],
              )
            ).rows[0],
          );
          pending(request);
          await this.requireOwned(db, target, request.operator_id, true);
          await this.requireActiveRoute(db, target.routeId);
          const current = await this.current(db, target);
          if (
            !current ||
            current.id !== request.current_assignment_id ||
            current.route_id !== request.current_route_id
          )
            throw staleRequest();
          await this.assertGroupConflict(db, target);
          const assignment = await this.applyAssignment(db, actor.id, target);
          const updated = required(
            (
              await db.query<RequestRow>(
                `UPDATE route_change_requests SET status='APPROVED',
            review_notes=$2,reviewed_by_user_id=$3,reviewed_at=clock_timestamp(),updated_at=clock_timestamp(),approved_assignment_id=$4
            WHERE id=$1 RETURNING *`,
                [id, notes, actor.id, assignment.id],
              )
            ).rows[0],
          );
          await this.auditRequest(db, actor.id, 'APPROVED', updated);
          return this.detail(db, id);
        },
      });
    } catch (error) {
      throw assignmentError(error);
    }
  }

  private async changeStatus(
    actor: User,
    id: string,
    status: 'WITHDRAWN' | 'REJECTED',
    notes: string | null,
  ) {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      const operatorId = status === 'WITHDRAWN' ? await this.operator(db, actor.id, true) : null;
      const row = required(
        (
          await db.query<RequestRow>(
            `SELECT * FROM route_change_requests WHERE id=$1
        AND ($2::uuid IS NULL OR (operator_id=$2 AND submitted_by_user_id=$3)) FOR UPDATE`,
            [id, operatorId, actor.id],
          )
        ).rows[0],
      );
      pending(row);
      const updated = required(
        (
          await db.query<RequestRow>(
            `UPDATE route_change_requests SET status=$2,review_notes=$3,
        reviewed_by_user_id=$4,reviewed_at=CASE WHEN $4::uuid IS NULL THEN NULL ELSE clock_timestamp() END,
        updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,
            [id, status, notes, operatorId === null ? actor.id : null],
          )
        ).rows[0],
      );
      await this.auditRequest(db, actor.id, status, updated);
      const dto = await this.detail(db, id);
      await db.query('COMMIT');
      return dto;
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }

  private async detail(
    db: QueryExecutor,
    id: string,
    operatorId: string | null = null,
    ownerId: string | null = null,
  ) {
    const row = required(
      (
        await db.query<DisplayRow>(
          `SELECT ${displayFields} ${displayJoins}
      WHERE r.id=$1 AND ($2::uuid IS NULL OR (r.operator_id=$2 AND o.status='ACTIVE'))
        AND ($3::uuid IS NULL OR (o.owner_user_id=$3 AND owner.status='ACTIVE'))`,
          [id, operatorId, ownerId],
        )
      ).rows[0],
    );
    return toDto(row);
  }

  private async operator(db: QueryExecutor, userId: string, lock = false): Promise<string> {
    const result = await db.query<{ id: string }>(
      `SELECT o.id FROM operators o JOIN users u ON u.id=o.owner_user_id
      WHERE o.owner_user_id=$1 AND o.status='ACTIVE' AND u.status='ACTIVE' AND EXISTS(SELECT 1 FROM user_roles ur WHERE ur.user_id=u.id AND ur.role='OPERATOR')` +
        (lock ? ' FOR UPDATE OF o FOR SHARE OF u' : ''),
      [userId],
    );
    const id = result.rows[0]?.id;
    if (!id) throw new ApiError(403, 'FORBIDDEN', 'Active operator profile required');
    return id;
  }
  private async requireOwned(
    db: QueryExecutor,
    target: Target,
    operatorId: string,
    review = false,
    lock = true,
  ) {
    const table = target.jeepneyId ? 'jeepneys' : 'fleet_groups';
    const result = await db.query(
      `SELECT 1 FROM ${table} WHERE id=$1 AND operator_id=$2` + (lock ? ' FOR UPDATE' : ''),
      [target.jeepneyId ?? target.groupId, operatorId],
    );
    if (result.rowCount !== 1)
      throw review
        ? staleRequest()
        : new ApiError(403, 'FORBIDDEN', 'Assignment target is outside operator scope');
    if (target.groupId && lock) {
      const members = await db.query<{ operator_id: string | null }>(
        `SELECT j.operator_id FROM fleet_group_jeepneys f
        JOIN jeepneys j ON j.id=f.jeepney_id WHERE f.group_id=$1 ORDER BY j.id FOR UPDATE OF j`,
        [target.groupId],
      );
      if (members.rows.some((row) => row.operator_id !== operatorId))
        throw review
          ? staleRequest()
          : new ApiError(403, 'FORBIDDEN', 'Group contains a jeepney outside operator scope');
    }
  }
  private async requireActiveRoute(db: QueryExecutor, id: string) {
    const result = await db.query(
      `SELECT 1 FROM transit_routes tr WHERE tr.id=$1 AND tr.status='ACTIVE'
      AND EXISTS(SELECT 1 FROM route_directions d WHERE d.route_id=tr.id AND d.status='ACTIVE')`,
      [id],
    );
    if (result.rowCount !== 1)
      throw new ApiError(
        409,
        'ROUTE_NOT_APPROVED',
        'Route must be active with an available direction before assignment',
      );
  }
  private async current(db: QueryExecutor, target: Target): Promise<AssignmentRow | null> {
    if (target.groupId)
      return (
        (
          await db.query<AssignmentRow>(
            'SELECT * FROM vehicle_route_assignments WHERE group_id=$1 AND active_to IS NULL',
            [target.groupId],
          )
        ).rows[0] ?? null
      );
    const result = await db.query<AssignmentRow & { source: string | null }>(
      `WITH ${effectiveRouteDecisions('jeepney.id=$1')}
      SELECT a.*,d.source FROM effective_route_decisions d LEFT JOIN vehicle_route_assignments a ON a.id=d.assignment_id`,
      [target.jeepneyId],
    );
    const row = result.rows[0];
    if (row?.source === 'CONFLICT')
      throw new ApiError(
        409,
        'ROUTE_ASSIGNMENT_CONFLICT',
        'Jeepney inherits more than one active fleet-group route',
      );
    return row?.id ? row : null;
  }
  private async assertGroupConflict(db: QueryExecutor, target: Target) {
    if (!target.groupId) return;
    const result = await db.query(
      `SELECT 1 FROM fleet_group_jeepneys target_membership
      JOIN fleet_group_jeepneys other_membership ON other_membership.jeepney_id=target_membership.jeepney_id
        AND other_membership.group_id<>target_membership.group_id
      JOIN vehicle_route_assignments a ON a.group_id=other_membership.group_id AND a.active_to IS NULL
      WHERE target_membership.group_id=$1 LIMIT 1`,
      [target.groupId],
    );
    if (result.rowCount !== 0)
      throw new ApiError(
        409,
        'ROUTE_ASSIGNMENT_CONFLICT',
        'Group assignment would give a jeepney more than one active group route',
      );
  }
  private async applyAssignment(
    db: QueryExecutor,
    actorId: string,
    target: Target,
    preserved?: { groupId: string; sourceAssignmentId: string },
  ): Promise<VehicleRouteAssignment> {
    const result = await db.query<AssignmentRow>(
      `WITH closed AS (
      UPDATE vehicle_route_assignments SET active_to=GREATEST(clock_timestamp(),active_from+interval '1 microsecond')
      WHERE active_to IS NULL AND (($1::uuid IS NOT NULL AND jeepney_id=$1) OR ($2::uuid IS NOT NULL AND group_id=$2))
      RETURNING active_to
    ) INSERT INTO vehicle_route_assignments(jeepney_id,group_id,route_id,assigned_by_user_id,active_from)
      VALUES($1,$2,$3,$4,COALESCE((SELECT active_to FROM closed),clock_timestamp())) RETURNING *`,
      [target.jeepneyId, target.groupId, target.routeId, actorId],
    );
    const assignment = mapAssignment(required(result.rows[0]));
    await audit(
      db,
      actorId,
      preserved ? 'VEHICLE_ROUTE_PRESERVED_ON_GROUP_REMOVAL' : 'VEHICLE_ROUTE_ASSIGNED',
      target.jeepneyId ? 'JEEPNEY' : 'FLEET_GROUP',
      target.jeepneyId ?? target.groupId!,
      { routeId: target.routeId, ...preserved },
    );
    return assignment;
  }
  private async auditRequest(db: QueryExecutor, actorId: string, action: string, row: RequestRow) {
    await audit(db, actorId, 'ROUTE_CHANGE_REQUEST_' + action, 'ROUTE_CHANGE_REQUEST', row.id, {
      operatorId: row.operator_id,
      jeepneyId: row.jeepney_id,
      groupId: row.group_id,
      currentAssignmentId: row.current_assignment_id,
      currentRouteId: row.current_route_id,
      routeId: row.route_id,
      approvedAssignmentId: row.approved_assignment_id,
    });
  }
}
function normalizeTarget(input: AssignmentInput): Target {
  if ((input.jeepneyId === undefined) === (input.groupId === undefined))
    throw new ApiError(400, 'VALIDATION_ERROR', 'Exactly one assignment target is required');
  return {
    jeepneyId: input.jeepneyId ?? null,
    groupId: input.groupId ?? null,
    routeId: input.routeId,
  };
}
function normalizeNotes(value: string | undefined) {
  const notes = value?.trim() || null;
  if (notes && Array.from(notes).length > 2000)
    throw new ApiError(400, 'VALIDATION_ERROR', 'Use at most 2000 characters');
  return notes;
}
function affected(db: QueryExecutor, target: Target): Promise<string[]> {
  if (target.jeepneyId) return Promise.resolve([target.jeepneyId]);
  return db
    .query<{ id: string }>('SELECT jeepney_id AS id FROM fleet_group_jeepneys WHERE group_id=$1', [
      target.groupId,
    ])
    .then((r) => r.rows.map((x) => x.id));
}
async function anchors(db: QueryExecutor, target: Target, otherRoutes: string[] = []) {
  if (target.groupId) await lockTrackingAnchors(db, 'group', [target.groupId]);
  await lockTrackingAnchors(db, 'route', [target.routeId, ...otherRoutes]);
}
function pending(row: RequestRow) {
  if (row.status !== 'PENDING')
    throw new ApiError(
      409,
      'ROUTE_CHANGE_REQUEST_NOT_PENDING',
      'Only pending requests may be changed',
    );
}
function staleRequest() {
  return new ApiError(
    409,
    'ROUTE_CHANGE_REQUEST_STALE',
    'Current route assignment or ownership changed; review a new request',
  );
}
function required<T>(row: T | undefined): T {
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'Route change request not found');
  return row;
}
function pgCode(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : null;
}
function assignmentError(error: unknown) {
  return pgCode(error) === '23505'
    ? new ApiError(409, 'ROUTE_ASSIGNMENT_CONFLICT', 'An active route assignment already exists')
    : error;
}
async function audit(
  db: QueryExecutor,
  actor: string,
  action: string,
  type: string,
  id: string,
  metadata: Record<string, unknown>,
) {
  await db.query(
    'INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,$2,$3,$4,$5::jsonb)',
    [actor, action, type, id, JSON.stringify(metadata)],
  );
}
export function mapAssignment(row: AssignmentRow): VehicleRouteAssignment {
  return {
    id: row.id,
    jeepneyId: row.jeepney_id,
    groupId: row.group_id,
    routeId: row.route_id,
    routeDirectionId: row.route_direction_id,
    assignedByUserId: row.assigned_by_user_id,
    activeFrom: row.active_from,
    activeTo: row.active_to,
  };
}
function toDto(row: DisplayRow) {
  return {
    id: row.id,
    operatorId: row.operator_id,
    submittedByUserId: row.submitted_by_user_id,
    submittedByName: row.submitted_by_name,
    operatorName: row.operator_name,
    jeepneyId: row.jeepney_id,
    groupId: row.group_id,
    jeepneyPlateNo: row.jeepney_plate_no,
    groupName: row.group_name,
    currentAssignmentId: row.current_assignment_id,
    currentRouteId: row.current_route_id,
    currentRouteCode: row.current_route_code,
    routeId: row.route_id,
    routeCode: row.route_code,
    reason: row.reason,
    status: row.status,
    reviewNotes: row.review_notes,
    reviewedByUserId: row.reviewed_by_user_id,
    reviewedAt: row.reviewed_at?.toISOString() ?? null,
    approvedAssignmentId: row.approved_assignment_id,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
