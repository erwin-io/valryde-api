import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { LineStringGeometry, RecordStatus } from '../domain/transit.js';
import type { User } from '../domain/identity.js';
import { lockTrackingAnchors, type QueryExecutor } from '../db/tracking-context.js';
import { ApiError } from '../lib/api-error.js';
import { validateLineString } from './transit-service.js';
import { evaluateOperatingPlanSimilarity, type SimilarityMatch } from './operating-plan-similarity.js';

export type PlanKind = 'NORMAL' | 'EVENT';
export type ServiceType = 'TWO_WAY' | 'ONE_WAY' | 'CIRCULAR';
export type PlanStatus = 'DRAFT' | 'IN_REVIEW' | 'APPROVED' | 'ARCHIVED' | 'LEGACY';
type ScheduleStatus = 'NONE' | 'SCHEDULED' | 'APPLIED' | 'COMPLETED' | 'CANCELLED';
type PlanAction =
  | 'submit'
  | 'approve'
  | 'return-to-draft'
  | 'activate'
  | 'schedule'
  | 'cancel-schedule'
  | 'archive';

interface PlanValidation {
  canSubmit: boolean;
  requiredDirectionCount: number;
  errors: string[];
  warnings: string[];
  matches: SimilarityMatch[];
}
interface PlanRow {
  id: string;
  route_id: string;
  name: string;
  kind: PlanKind;
  service_type: ServiceType;
  status: PlanStatus;
  revision: number;
  effective_start: Date | null;
  effective_end: Date | null;
  schedule_status: ScheduleStatus;
  last_reconcile_error: string | null;
  created_at: Date;
  updated_at: Date;
  overdue: boolean;
  review_validation: PlanValidation | null;
}
interface StateRow {
  live_plan_id: string | null;
  default_plan_id: string | null;
}
interface DirectionRow {
  id: string;
  plan_id: string;
  direction_id: string;
  direction_label: string;
  origin_name: string;
  destination_name: string;
  geometry: LineStringGeometry;
  corridor_m: number;
  status: RecordStatus;
}
export interface PlanCreate {
  name: string;
  kind: PlanKind;
  serviceType: ServiceType;
  copyFromPlanId?: string;
}
export interface PlanPatch {
  expectedRevision: number;
  name?: string;
  serviceType?: ServiceType;
  effectiveStart?: string | null;
  effectiveEnd?: string | null;
}
export interface PlanDirectionCreate {
  expectedRevision: number;
  directionId?: string;
  directionLabel: string;
  originName: string;
  destinationName: string;
  geometry: LineStringGeometry;
  corridorM?: number;
}
export interface PlanDirectionPatch {
  expectedRevision: number;
  directionLabel?: string;
  originName?: string;
  destinationName?: string;
  geometry?: LineStringGeometry;
  corridorM?: number;
  status?: RecordStatus;
}
export interface ActionInput {
  expectedRevision: number;
  reason?: string;
  effectiveStart?: string;
  effectiveEnd?: string;
}

const planProjection = `p.*,
  ((p.schedule_status='SCHEDULED' AND p.effective_start<=clock_timestamp()) OR
   (p.schedule_status='APPLIED' AND p.effective_end<=clock_timestamp())) AS overdue`;
const directionProjection = `id,plan_id,direction_id,direction_label,origin_name,destination_name,
  ST_AsGeoJSON(geometry)::json AS geometry,corridor_m,status`;
const requiredCount = (type: ServiceType) => (type === 'TWO_WAY' ? 2 : 1);

function summary(p: PlanRow) {
  return {
    id: p.id,
    routeId: p.route_id,
    name: p.name,
    kind: p.kind,
    serviceType: p.service_type,
    status: p.status,
    revision: p.revision,
    effectiveStart: p.effective_start?.toISOString() ?? null,
    effectiveEnd: p.effective_end?.toISOString() ?? null,
    scheduleStatus: p.overdue ? ('OVERDUE' as const) : p.schedule_status,
    lastReconcileError: p.last_reconcile_error,
    createdAt: p.created_at.toISOString(),
    updatedAt: p.updated_at.toISOString(),
  };
}
function directionDto(d: DirectionRow) {
  return {
    id: d.id,
    planId: d.plan_id,
    directionId: d.direction_id,
    directionLabel: d.direction_label,
    originName: d.origin_name,
    destinationName: d.destination_name,
    geometry: d.geometry,
    corridorM: d.corridor_m,
    status: d.status,
  };
}
function stateDto(s: StateRow) {
  return { livePlanId: s.live_plan_id, defaultPlanId: s.default_plan_id };
}
function conflict(message: string, details?: unknown): never {
  throw new ApiError(409, 'CONFLICT', message, details);
}
function invalid(message: string, details?: unknown): never {
  throw new ApiError(400, 'VALIDATION_ERROR', message, details);
}
function notFound(message: string): never {
  throw new ApiError(404, 'NOT_FOUND', message);
}
function trim(value: string, label: string): string {
  const result = value.trim();
  if (!result) invalid(`${label} is required`);
  return result;
}
function interval(start: string | null, end: string | null): [string | null, string | null] {
  if ((start === null) !== (end === null)) invalid('Effective start and end must be provided together');
  if (start === null || end === null) return [null, null];
  const a = Date.parse(start),
    b = Date.parse(end);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a >= b)
    invalid('Effective start must be before effective end');
  return [new Date(a).toISOString(), new Date(b).toISOString()];
}
function mapDbError(error: unknown): never {
  if (error instanceof ApiError) throw error;
  if (typeof error === 'object' && error !== null && 'code' in error) {
    if (error.code === '23505') conflict('A direction label or stable slot is already present in this plan');
    if (error.code === '55P03' || error.code === '40P01' || error.code === '40001')
      throw new ApiError(503, 'TRACKING_CONTEXT_BUSY', 'Route operating plan is busy; retry the request');
    if (error.code === 'P0001' && 'message' in error) {
      const errors: Record<string, string> = {
        PLAN_ASSIGNMENT_CONFLICT:
          'One or more assigned directions would not be active. Resolve assignments before activation.',
        PLAN_DEFAULT_REQUIRED: 'An approved Normal fallback plan is required.',
        PLAN_DIRECTION_LABEL_CONFLICT:
          'A direction label belongs to another stable direction. Reuse that slot or select a unique label.',
        PLAN_NOT_APPROVED: 'Operating plan must be approved before activation.',
        PLAN_SCHEDULE_ACTIVE: 'Cancel the current scheduled event before manually switching plans.',
        PLAN_SCHEDULE_NOT_DUE: 'Scheduled activation is not due.',
        PLAN_TOO_MANY_AFFECTED: 'Too many vehicle tracking contexts are affected; contact the administrator.',
      };
      const key = String(error.message);
      if (errors[key] !== undefined) conflict(errors[key], { reason: key });
    }
  }
  throw error;
}

export class OperatingPlanService {
  constructor(private readonly pool: pg.Pool) {}

  async list(routeId: string) {
    return this.readSnapshot(async (c) => {
      const state = await this.getState(c, routeId);
      const rows = await c.query<PlanRow>(
        `SELECT ${planProjection} FROM route_operating_plans p
        WHERE route_id=$1 ORDER BY CASE WHEN kind='NORMAL' THEN 0 ELSE 1 END,created_at,id`,
        [routeId],
      );
      return { plans: rows.rows.map(summary), ...stateDto(state) };
    });
  }
  async detail(routeId: string, planId: string) {
    return this.readSnapshot((c) => this.readDetail(c, routeId, planId));
  }
  private async readSnapshot<T>(read: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result = await read(c);
      await c.query('COMMIT');
      return result;
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }
  private async readDetail(executor: QueryExecutor, routeId: string, planId: string) {
    const p = await this.getPlan(executor, routeId, planId);
    const s = await this.getState(executor, routeId);
    const dirs = await this.directions(executor, planId);
    const validation = await this.validation(executor, p, dirs);
    return { plan: { ...summary(p), directions: dirs.map(directionDto), validation }, ...stateDto(s) };
  }
  private async getState(executor: QueryExecutor, routeId: string): Promise<StateRow> {
    const row = (
      await executor.query<StateRow>(
        'SELECT live_plan_id,default_plan_id FROM route_operating_plan_state WHERE route_id=$1',
        [routeId],
      )
    ).rows[0];
    if (row === undefined) return notFound('Transit route not found');
    return row;
  }
  private async getPlan(executor: QueryExecutor, routeId: string, planId: string): Promise<PlanRow> {
    const row = (
      await executor.query<PlanRow>(
        `SELECT ${planProjection} FROM route_operating_plans p WHERE route_id=$1 AND id=$2`,
        [routeId, planId],
      )
    ).rows[0];
    if (row === undefined) return notFound('Operating plan not found');
    return row;
  }
  private async directions(executor: QueryExecutor, planId: string): Promise<DirectionRow[]> {
    return (
      await executor.query<DirectionRow>(
        `SELECT ${directionProjection} FROM route_operating_plan_directions
      WHERE plan_id=$1 ORDER BY direction_label,id`,
        [planId],
      )
    ).rows;
  }
  private async validation(
    executor: QueryExecutor,
    p: PlanRow,
    dirs: DirectionRow[],
  ): Promise<PlanValidation> {
    if ((p.status === 'APPROVED' || p.status === 'ARCHIVED') && p.review_validation !== null)
      return p.review_validation;
    const errors: string[] = [],
      warnings: string[] = [];
    const active = dirs.filter((d) => d.status === 'ACTIVE');
    const count = requiredCount(p.service_type);
    if (p.status === 'LEGACY')
      errors.push('Imported legacy plan requires a new valid Normal draft and review.');
    if (active.length !== count)
      errors.push(`This service type requires exactly ${count} configured direction${count === 1 ? '' : 's'}.`);
    if (
      active.some((d) => d.geometry.coordinates.length < 2) ||
      (
        await executor.query(
          `SELECT 1 FROM route_operating_plan_directions
      WHERE plan_id=$1 AND status='ACTIVE' AND (NOT ST_IsValid(geometry) OR ST_Length(geometry::geography)<=0) LIMIT 1`,
          [p.id],
        )
      ).rowCount
    )
      errors.push('Each configured direction needs valid nonzero route geometry.');
    if (p.service_type === 'TWO_WAY' && active.length === 2) {
      const reciprocal = (
        await executor.query<{ reciprocal: boolean }>(
          `SELECT
        ST_DWithin(ST_StartPoint(a.geometry)::geography,ST_EndPoint(b.geometry)::geography,1000)
        AND ST_DWithin(ST_EndPoint(a.geometry)::geography,ST_StartPoint(b.geometry)::geography,1000)
        AND ST_Distance(ST_StartPoint(a.geometry)::geography,ST_EndPoint(b.geometry)::geography)
          +ST_Distance(ST_EndPoint(a.geometry)::geography,ST_StartPoint(b.geometry)::geography)
          <ST_Distance(ST_StartPoint(a.geometry)::geography,ST_StartPoint(b.geometry)::geography)
          +ST_Distance(ST_EndPoint(a.geometry)::geography,ST_EndPoint(b.geometry)::geography) AS reciprocal
        FROM route_operating_plan_directions a CROSS JOIN route_operating_plan_directions b
        WHERE a.id=$1 AND b.id=$2`,
          [active[0]!.id, active[1]!.id],
        )
      ).rows[0];
      if (reciprocal?.reciprocal !== true)
        errors.push(
          'Two-way service requires reciprocal terminal pairs (within 1 km) in opposite travel directions.',
        );
    }
    if (p.service_type !== 'TWO_WAY' && active.length === 1) {
      const closure = (
        await executor.query<{ closed: boolean }>(
          `SELECT ST_Length(geometry::geography)>=100
        AND ST_DWithin(ST_StartPoint(geometry)::geography,ST_EndPoint(geometry)::geography,25) AS closed
        FROM route_operating_plan_directions WHERE id=$1`,
          [active[0]!.id],
        )
      ).rows[0];
      if (p.service_type === 'CIRCULAR' && closure?.closed !== true)
        errors.push('Circular service requires a loop of at least 100 m with endpoints within 25 m.');
      else if (p.service_type === 'ONE_WAY' && closure?.closed === true)
        warnings.push(
          'This direction appears to close a loop. Review whether Circular service is more appropriate.',
        );
    }
    const similarity =
      p.status === 'DRAFT' || p.status === 'IN_REVIEW'
        ? await evaluateOperatingPlanSimilarity(executor, p.route_id, p.id)
        : { errors: [], warnings: [], matches: [] };
    errors.push(...similarity.errors);
    warnings.push(...similarity.warnings);
    return {
      canSubmit: errors.length === 0,
      requiredDirectionCount: count,
      errors,
      warnings,
      matches: similarity.matches,
    };
  }
  private async transaction<T>(routeId: string, action: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SET LOCAL lock_timeout='2s'");
      await lockTrackingAnchors(c, 'route', [routeId]);
      await this.getState(c, routeId);
      const result = await action(c);
      await c.query('COMMIT');
      return result;
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      return mapDbError(error);
    } finally {
      c.release();
    }
  }
  private async expected(
    c: QueryExecutor,
    routeId: string,
    planId: string,
    revision: number,
    draftOnly = false,
  ) {
    const p = await this.getPlan(c, routeId, planId);
    if (p.revision !== revision)
      conflict('Operating plan has changed. Refresh before editing.', {
        expectedRevision: revision,
        currentRevision: p.revision,
      });
    if (draftOnly && p.status !== 'DRAFT')
      conflict('Only a draft can be edited. Clone an approved plan to make changes.');
    return p;
  }
  private async assertDirectionSaveHasNoDuplicate(c: QueryExecutor, routeId: string, planId: string, directionId: string) {
    // The proposed snapshot is already present in this uncommitted transaction.
    // Check only its same-plan pairs, then roll back on a conflict before the
    // revision or audit log changes. The first saved direction is not modified.
    const evaluation = await evaluateOperatingPlanSimilarity(c, routeId, planId, directionId);
    const conflicts = evaluation.matches.filter(match => match.samePlan && match.disposition === 'error');
    if (conflicts.length) {
      const other = conflicts[0]!;
      const label = other.candidateDirectionId === directionId ? other.matchedDirectionLabel : other.candidateDirectionLabel;
      const overlap = other.kind === 'shared-origin'
        ? `its starting path overlaps the existing direction “${label}” for approximately ${other.sharedOriginM} m`
        : `its path duplicates or substantially overlaps the existing direction “${label}”`;
      invalid(`Cannot save this direction: ${overlap} in the same travel direction. Adjust the route and try again.`, {
        reason: 'DIRECTION_OVERLAP', matches: conflicts,
      });
    }
    if (evaluation.errors.length) invalid('Cannot verify direction similarity. Correct invalid route geometry before saving.', { errors: evaluation.errors });
  }

  private async bump(c: QueryExecutor, planId: string) {
    await c.query(
      'UPDATE route_operating_plans SET revision=revision+1,updated_at=clock_timestamp() WHERE id=$1',
      [planId],
    );
  }
  private async audit(
    c: QueryExecutor,
    actor: User,
    planId: string,
    action: string,
    metadata: Record<string, unknown> = {},
  ) {
    await c.query(
      `INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,metadata)
      VALUES ($1,$2,'ROUTE_OPERATING_PLAN',$3,$4::jsonb)`,
      [actor.id, action, planId, JSON.stringify(metadata)],
    );
  }

  async create(actor: User, routeId: string, input: PlanCreate) {
    const newId = await this.transaction(routeId, async (c) => {
      if (input.copyFromPlanId !== undefined) await this.getPlan(c, routeId, input.copyFromPlanId);
      const p = (
        await c.query<{ id: string }>(
          `INSERT INTO route_operating_plans(route_id,name,kind,service_type)
        VALUES($1,$2,$3,$4) RETURNING id`,
          [routeId, trim(input.name, 'Plan name'), input.kind, input.serviceType],
        )
      ).rows[0]!;
      if (input.copyFromPlanId !== undefined)
        await c.query(
          `INSERT INTO route_operating_plan_directions
        (plan_id,route_id,direction_id,direction_label,origin_name,destination_name,geometry,corridor_m,status)
        SELECT $1,route_id,direction_id,direction_label,origin_name,destination_name,geometry,corridor_m,status
        FROM route_operating_plan_directions WHERE plan_id=$2`,
          [p.id, input.copyFromPlanId],
        );
      await this.audit(c, actor, p.id, 'ROUTE_OPERATING_PLAN_CREATED', {
        routeId,
        copyFromPlanId: input.copyFromPlanId ?? null,
      });
      return p.id;
    });
    return this.detail(routeId, newId);
  }
  async patch(actor: User, routeId: string, planId: string, input: PlanPatch) {
    await this.transaction(routeId, async (c) => {
      const p = await this.expected(c, routeId, planId, input.expectedRevision, true);
      const scheduleChange = input.effectiveStart !== undefined || input.effectiveEnd !== undefined;
      let dates: [string | null, string | null] = [
        p.effective_start?.toISOString() ?? null,
        p.effective_end?.toISOString() ?? null,
      ];
      if (scheduleChange) {
        if (p.kind !== 'EVENT' && (input.effectiveStart !== null || input.effectiveEnd !== null))
          invalid('Only event plans can have effective dates');
        if (input.effectiveStart === undefined || input.effectiveEnd === undefined)
          invalid('Effective dates must be edited together');
        dates = interval(input.effectiveStart, input.effectiveEnd);
      }
      await c.query(
        `UPDATE route_operating_plans SET name=COALESCE($2,name),service_type=COALESCE($3,service_type),
        effective_start=$4,effective_end=$5,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`,
        [
          planId,
          input.name === undefined ? null : trim(input.name, 'Plan name'),
          input.serviceType ?? null,
          ...dates,
        ],
      );
      await this.audit(c, actor, planId, 'ROUTE_OPERATING_PLAN_EDITED');
    });
    return this.detail(routeId, planId);
  }
  async addDirection(actor: User, routeId: string, planId: string, input: PlanDirectionCreate) {
    validateLineString(input.geometry);
    await this.transaction(routeId, async (c) => {
      await this.expected(c, routeId, planId, input.expectedRevision, true);
      const count = (
        await c.query<{ count: string }>(
          'SELECT count(*)::text AS count FROM route_operating_plan_directions WHERE plan_id=$1',
          [planId],
        )
      ).rows[0];
      if (Number(count?.count ?? 0) >= 20) invalid('A plan can contain at most 20 direction snapshots');
      const directionId = input.directionId ?? randomUUID();
      if (input.directionId === undefined)
        await c.query('INSERT INTO route_operating_direction_slots(id,route_id) VALUES($1,$2)', [
          directionId,
          routeId,
        ]);
      else if (
        !(
          await c.query('SELECT 1 FROM route_operating_direction_slots WHERE id=$1 AND route_id=$2', [
            directionId,
            routeId,
          ])
        ).rowCount
      )
        invalid('Stable direction slot is not part of this route');
      const inserted = await c.query<{ id: string }>(
        `INSERT INTO route_operating_plan_directions(plan_id,route_id,direction_id,direction_label,origin_name,destination_name,geometry,corridor_m)
        VALUES($1,$2,$3,$4,$5,$6,ST_SetSRID(ST_GeomFromGeoJSON($7),4326),$8) RETURNING id`,
        [
          planId,
          routeId,
          directionId,
          trim(input.directionLabel, 'Direction label'),
          trim(input.originName, 'Origin'),
          trim(input.destinationName, 'Destination'),
          JSON.stringify(input.geometry),
          input.corridorM ?? 100,
        ],
      );
      await this.assertDirectionSaveHasNoDuplicate(c, routeId, planId, inserted.rows[0]!.id);
      await this.bump(c, planId);
      await this.audit(c, actor, planId, 'PLAN_DIRECTION_ADDED', { directionId });
    });
    return this.detail(routeId, planId);
  }
  async patchDirection(actor: User, routeId: string, planId: string, id: string, input: PlanDirectionPatch) {
    if (input.geometry !== undefined) validateLineString(input.geometry);
    await this.transaction(routeId, async (c) => {
      await this.expected(c, routeId, planId, input.expectedRevision, true);
      const result = await c.query(
        `UPDATE route_operating_plan_directions SET
        direction_label=COALESCE($3,direction_label),origin_name=COALESCE($4,origin_name),
        destination_name=COALESCE($5,destination_name),geometry=CASE WHEN $6::text IS NULL THEN geometry
          ELSE ST_SetSRID(ST_GeomFromGeoJSON($6),4326) END,
        corridor_m=COALESCE($7,corridor_m),status=COALESCE($8::record_status,status)
        WHERE id=$1 AND plan_id=$2`,
        [
          id,
          planId,
          input.directionLabel === undefined ? null : trim(input.directionLabel, 'Direction label'),
          input.originName === undefined ? null : trim(input.originName, 'Origin'),
          input.destinationName === undefined ? null : trim(input.destinationName, 'Destination'),
          input.geometry === undefined ? null : JSON.stringify(input.geometry),
          input.corridorM ?? null,
          input.status ?? null,
        ],
      );
      if (!result.rowCount) notFound('Plan direction not found');
      if (input.geometry !== undefined || input.status === 'DRAFT' || input.status === 'ACTIVE')
        await this.assertDirectionSaveHasNoDuplicate(c, routeId, planId, id);
      await this.bump(c, planId);
      await this.audit(c, actor, planId, 'PLAN_DIRECTION_EDITED', { planDirectionId: id });
    });
    return this.detail(routeId, planId);
  }
  async deleteDirection(actor: User, routeId: string, planId: string, id: string, expectedRevision: number) {
    await this.transaction(routeId, async (c) => {
      await this.expected(c, routeId, planId, expectedRevision, true);
      if (
        !(
          await c.query('DELETE FROM route_operating_plan_directions WHERE id=$1 AND plan_id=$2', [
            id,
            planId,
          ])
        ).rowCount
      )
        notFound('Plan direction not found');
      await this.bump(c, planId);
      await this.audit(c, actor, planId, 'PLAN_DIRECTION_REMOVED', { planDirectionId: id });
    });
    return this.detail(routeId, planId);
  }
  async action(actor: User, routeId: string, planId: string, action: PlanAction, input: ActionInput) {
    await this.transaction(routeId, async (c) => {
      const p = await this.expected(c, routeId, planId, input.expectedRevision);
      const state = await this.getState(c, routeId);
      if (action === 'submit' || action === 'approve') {
        if (p.status !== (action === 'submit' ? 'DRAFT' : 'IN_REVIEW'))
          conflict('Operating plan is not in the required review state');
        const validation = await this.validation(c, p, await this.directions(c, planId));
        if (!validation.canSubmit) invalid('Operating plan has validation errors', validation);
        if (action === 'approve' && validation.warnings.length > 0 && !input.reason?.trim())
          invalid('Review route similarity warnings and provide a reason to approve', validation);
        await c.query(
          'UPDATE route_operating_plans SET status=$2,review_validation=$3::jsonb,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1',
          [
            planId,
            action === 'submit' ? 'IN_REVIEW' : 'APPROVED',
            action === 'approve' ? JSON.stringify(validation) : null,
          ],
        );
        // Initial approved Normal is the fallback. Approval alone never projects geometry or publishes the route.
        if (action === 'approve' && p.kind === 'NORMAL' && state.default_plan_id === null)
          await c.query('UPDATE route_operating_plan_state SET default_plan_id=$2 WHERE route_id=$1', [
            routeId,
            planId,
          ]);
      } else if (action === 'return-to-draft') {
        if (p.status !== 'IN_REVIEW') conflict('Only a plan in review can return to draft');
        await c.query(
          "UPDATE route_operating_plans SET status='DRAFT',revision=revision+1,updated_at=clock_timestamp() WHERE id=$1",
          [planId],
        );
      } else if (action === 'activate') {
        if (p.status !== 'APPROVED') conflict('Approve the plan before activation');
        await c.query('SELECT activate_route_operating_plan($1,$2,$3,$4)', [
          routeId,
          planId,
          actor.id,
          'MANUAL',
        ]);
      } else if (action === 'schedule') {
        if (
          p.kind !== 'EVENT' ||
          p.status !== 'APPROVED' ||
          p.schedule_status === 'APPLIED' ||
          state.live_plan_id === planId
        )
          conflict('Only an approved, non-live event plan can be scheduled');
        if (state.default_plan_id === null) conflict('Approve a Normal fallback plan first');
        if ((input.effectiveStart === undefined) !== (input.effectiveEnd === undefined))
          invalid('Effective start and end must be provided together');
        const [start, end] = interval(
          input.effectiveStart ?? p.effective_start?.toISOString() ?? null,
          input.effectiveEnd ?? p.effective_end?.toISOString() ?? null,
        );
        if (start === null || end === null || Date.parse(start) <= Date.now())
          invalid('Schedule requires a future start and end');
        if (
          (
            await c.query(
              `SELECT 1 FROM route_operating_plans WHERE route_id=$1 AND id<>$2
          AND schedule_status IN ('SCHEDULED','APPLIED') AND effective_start<$4::timestamptz AND effective_end>$3::timestamptz LIMIT 1`,
              [routeId, planId, start, end],
            )
          ).rowCount
        )
          conflict('Event schedule overlaps another scheduled event for this route');
        if (
          (
            await c.query(
              `SELECT 1 FROM vehicle_route_assignments a JOIN route_directions rd ON rd.id=a.route_direction_id
          WHERE a.active_to IS NULL AND rd.route_id=$1 AND NOT EXISTS (SELECT 1 FROM route_operating_plan_directions d
            WHERE d.plan_id=$2 AND d.direction_id=a.route_direction_id AND d.status='ACTIVE') LIMIT 1`,
              [routeId, planId],
            )
          ).rowCount
        )
          conflict('One or more assigned directions would not be active in the scheduled plan');
        await c.query(
          `UPDATE route_operating_plans SET effective_start=$2,effective_end=$3,schedule_status='SCHEDULED',
          last_reconcile_error=NULL,last_reconcile_at=NULL,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`,
          [planId, start, end],
        );
      } else if (action === 'cancel-schedule') {
        if (p.schedule_status === 'APPLIED' && state.live_plan_id === planId) {
          if (state.default_plan_id === null) conflict('Normal fallback plan is missing');
          await c.query('SELECT activate_route_operating_plan($1,$2,$3,$4)', [
            routeId,
            state.default_plan_id,
            actor.id,
            'CANCEL_RESTORE',
          ]);
        } else if (p.schedule_status === 'SCHEDULED') {
          await c.query(
            "UPDATE route_operating_plans SET schedule_status='CANCELLED',last_reconcile_error=NULL,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1",
            [planId],
          );
        } else conflict('This plan has no active schedule to cancel');
      } else {
        if (
          state.live_plan_id === planId ||
          state.default_plan_id === planId ||
          p.schedule_status === 'SCHEDULED' ||
          p.schedule_status === 'APPLIED'
        )
          conflict('Live, default, or scheduled plan cannot be archived');
        await c.query(
          "UPDATE route_operating_plans SET status='ARCHIVED',revision=revision+1,updated_at=clock_timestamp() WHERE id=$1",
          [planId],
        );
      }
      await this.audit(c, actor, planId, `OPERATING_PLAN_${action.toUpperCase().replaceAll('-', '_')}`, {
        reason: input.reason?.trim() ?? null,
      });
    });
    return this.detail(routeId, planId);
  }
}
