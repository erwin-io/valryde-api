import type pg from 'pg';
import type { User } from '../domain/identity.js';
import type { QueryExecutor } from '../db/tracking-context.js';
import { ApiError } from '../lib/api-error.js';

export type ProposalStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN';
export interface ProposalInput {
  proposedRouteCode?: string;
  publicName: string;
  originName: string;
  destinationName: string;
  reason: string;
}
export interface ProposalFilters {
  status?: ProposalStatus;
  operatorId?: string;
  page: number;
  pageSize: number;
}
interface ProposalRow {
  id: string;
  operator_id: string;
  submitted_by_user_id: string;
  proposed_route_code: string | null;
  public_name: string;
  origin_name: string;
  destination_name: string;
  reason: string;
  status: ProposalStatus;
  review_notes: string | null;
  reviewed_by_user_id: string | null;
  reviewed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
interface DisplayRow extends ProposalRow {
  operator_name: string;
  submitted_by_name: string;
}
const joins = `FROM transit_route_proposals p JOIN operators o ON o.id=p.operator_id
  JOIN users owner ON owner.id=o.owner_user_id JOIN users submitter ON submitter.id=p.submitted_by_user_id`;
const fields = 'p.*,owner.display_name AS operator_name,submitter.display_name AS submitted_by_name';
const ownScope = `($1::uuid IS NULL OR (p.operator_id=$1 AND o.owner_user_id=$2 AND o.status='ACTIVE' AND owner.status='ACTIVE'
  AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id=owner.id AND ur.role='OPERATOR')))`;
function dto(r: DisplayRow) {
  return {
    id: r.id, operatorId: r.operator_id, operatorName: r.operator_name,
    submittedByUserId: r.submitted_by_user_id, submittedByName: r.submitted_by_name,
    proposedRouteCode: r.proposed_route_code, publicName: r.public_name,
    originName: r.origin_name, destinationName: r.destination_name, reason: r.reason,
    status: r.status, reviewNotes: r.review_notes, reviewedByUserId: r.reviewed_by_user_id,
    reviewedAt: r.reviewed_at?.toISOString() ?? null, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
  };
}
function required<T>(value: T | undefined): T {
  if (!value) throw new ApiError(404, 'NOT_FOUND', 'Transit route proposal not found');
  return value;
}
function text(value: string | undefined, max: number, label: string, optional = false): string | null {
  const normalized = value?.trim() || null;
  if ((!normalized && !optional) || (normalized && (Array.from(normalized).length > max || normalized.includes('\u0000'))))
    throw new ApiError(400, 'VALIDATION_ERROR', `${label} must be ${optional ? 'at most' : 'between 1 and'} ${max} characters`);
  return normalized;
}

export class TransitRouteProposalService {
  constructor(private readonly pool: pg.Pool) {}

  async submit(actor: User, input: ProposalInput) {
    this.role(actor, 'OPERATOR');
    const proposedCode = text(input.proposedRouteCode, 32, 'Proposed route code', true);
    const name = text(input.publicName, 160, 'Public name')!;
    const origin = text(input.originName, 160, 'Origin')!;
    const destination = text(input.destinationName, 160, 'Destination')!;
    const reason = text(input.reason, 2000, 'Reason')!;
    if (origin.toLocaleLowerCase() === destination.toLocaleLowerCase())
      throw new ApiError(400, 'VALIDATION_ERROR', 'Origin and destination must differ');
    return this.transaction(async (db) => {
      const operatorId = await this.operator(db, actor.id, true);
      if (proposedCode && (await db.query('SELECT 1 FROM transit_routes WHERE route_code=$1::citext', [proposedCode])).rowCount)
        throw new ApiError(409, 'CONFLICT', 'An official route already uses this code. Browse the existing routes.');
      const recent = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM transit_route_proposals WHERE operator_id=$1 AND created_at >= statement_timestamp()-interval '1 hour'", [operatorId],
      );
      if ((recent.rows[0]?.count ?? 0) >= 10)
        throw new ApiError(429, 'RATE_LIMITED', 'Transit proposal submission limit reached');
      const duplicate = await db.query(`SELECT 1 FROM transit_route_proposals WHERE operator_id=$1 AND status='PENDING'
        AND (($2::text IS NOT NULL AND lower(proposed_route_code)=lower($2)) OR
          (lower(public_name)=lower($3) AND lower(origin_name)=lower($4) AND lower(destination_name)=lower($5)))`,
        [operatorId, proposedCode, name, origin, destination],
      );
      if (duplicate.rowCount) throw new ApiError(409, 'CONFLICT', 'A similar proposal is already pending in your requests');
      const row = required((await db.query<ProposalRow>(`INSERT INTO transit_route_proposals
        (operator_id,submitted_by_user_id,proposed_route_code,public_name,origin_name,destination_name,reason)
        VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [operatorId, actor.id, proposedCode, name, origin, destination, reason])).rows[0]);
      await this.audit(db, actor.id, 'SUBMITTED', row);
      return this.detail(db, row.id);
    });
  }

  async list(actor: User, input: ProposalFilters) {
    const admin = actor.roles.includes('ADMIN');
    if (!admin) this.role(actor, 'OPERATOR');
    if (!admin && input.operatorId !== undefined) throw new ApiError(403, 'FORBIDDEN', 'Operator filtering requires Admin access');
    const operatorId = admin ? null : await this.operator(this.pool, actor.id);
    const results = await this.pool.query<DisplayRow & { total: number }>(`WITH filtered AS (
      SELECT ${fields} ${joins} WHERE ${ownScope} AND ($3::uuid IS NULL OR p.operator_id=$3) AND ($4::transit_route_proposal_status IS NULL OR p.status=$4)
    ), page_rows AS (SELECT * FROM filtered ORDER BY created_at DESC,id LIMIT $5 OFFSET $6)
    SELECT page_rows.*,summary.total FROM (SELECT count(*)::int AS total FROM filtered) summary
      LEFT JOIN page_rows ON true ORDER BY page_rows.created_at DESC,page_rows.id`,
    [operatorId, admin ? null : actor.id, input.operatorId ?? null, input.status ?? null, input.pageSize, (input.page - 1) * input.pageSize]);
    const total = results.rows[0]?.total ?? 0;
    return {
      proposals: results.rows.filter(row => row.id !== null).map(dto),
      pagination: { page: input.page, pageSize: input.pageSize, total, totalPages: Math.max(1, Math.ceil(total / input.pageSize)) },
    };
  }

  async get(actor: User, id: string) {
    const admin = actor.roles.includes('ADMIN');
    if (!admin) this.role(actor, 'OPERATOR');
    const operatorId = admin ? null : await this.operator(this.pool, actor.id);
    return this.detail(this.pool, id, operatorId, admin ? null : actor.id);
  }

  async withdraw(actor: User, id: string) {
    this.role(actor, 'OPERATOR');
    return this.transition(actor, id, 'WITHDRAWN', null);
  }

  async review(actor: User, id: string, decision: 'APPROVED' | 'REJECTED', rawNotes?: string) {
    this.role(actor, 'ADMIN');
    const notes = text(rawNotes, 2000, 'Review notes', decision === 'APPROVED');
    return this.transition(actor, id, decision, notes);
  }

  private async transition(actor: User, id: string, status: Exclude<ProposalStatus, 'PENDING'>, notes: string | null) {
    return this.transaction(async (db) => {
      const operatorId = status === 'WITHDRAWN' ? await this.operator(db, actor.id, true) : null;
      const old = required((await db.query<ProposalRow>(`SELECT * FROM transit_route_proposals WHERE id=$1
        AND ($2::uuid IS NULL OR (operator_id=$2 AND submitted_by_user_id=$3)) FOR UPDATE`,
      [id, operatorId, actor.id])).rows[0]);
      if (old.status !== 'PENDING') throw new ApiError(409, 'CONFLICT', 'Only pending proposals may be changed');
      const reviewerId = status === 'WITHDRAWN' ? null : actor.id;
      const row = required((await db.query<ProposalRow>(`UPDATE transit_route_proposals SET status=$2,review_notes=$3,
        reviewed_by_user_id=$4,reviewed_at=CASE WHEN $4::uuid IS NULL THEN NULL ELSE clock_timestamp() END,
        updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,
      [id, status, notes, reviewerId])).rows[0]);
      await this.audit(db, actor.id, status, row);
      // Reviewing a proposal is not the canonical transit creation or assignment workflow.
      return this.detail(db, id);
    });
  }

  private async detail(db: QueryExecutor, id: string, operatorId: string | null = null, ownerId: string | null = null) {
    return dto(required((await db.query<DisplayRow>(`SELECT ${fields} ${joins} WHERE ${ownScope} AND p.id=$3`,
    [operatorId, ownerId, id])).rows[0]));
  }

  private async operator(db: QueryExecutor, userId: string, lock = false): Promise<string> {
    const row = (await db.query<{ id: string }>(`SELECT o.id FROM operators o JOIN users u ON u.id=o.owner_user_id
      WHERE o.owner_user_id=$1 AND o.status='ACTIVE' AND u.status='ACTIVE' AND EXISTS(SELECT 1 FROM user_roles ur WHERE ur.user_id=u.id AND ur.role='OPERATOR')`
      + (lock ? ' FOR UPDATE OF o FOR SHARE OF u' : ''), [userId])).rows[0];
    if (!row) throw new ApiError(403, 'FORBIDDEN', 'Active operator profile required');
    return row.id;
  }
  private role(actor: User, role: 'ADMIN' | 'OPERATOR') {
    if (!actor.roles.includes(role)) throw new ApiError(403, 'FORBIDDEN', role === 'ADMIN' ? 'Administrator access required' : 'Operator access required');
  }
  private async transaction<T>(work: (db: pg.PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      const result = await work(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }
  private async audit(db: QueryExecutor, actorId: string, action: string, row: ProposalRow) {
    await db.query('INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,$2,$3,$4,$5::jsonb)',
      [actorId, 'TRANSIT_ROUTE_PROPOSAL_' + action, 'TRANSIT_ROUTE_PROPOSAL', row.id, JSON.stringify({ operatorId: row.operator_id })]);
  }
}
