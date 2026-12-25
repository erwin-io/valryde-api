import type { QueryExecutor } from '../db/tracking-context.js';

/** Geometry-only comparison. This is a review aid, not an assertion of road/lane legality. */
export const similarityPolicy = {
  originSearchM: 1000,
  candidatePathGapM: 30,
  reviewCorridorM: 25,
  strongCorridorM: 8,
  // A consistent lateral offset (parallel carriageways) must not be a hard duplicate.
  strongMeanGapM: 2,
  endpointM: 120,
  tangentToleranceDegrees: 45,
  projectedBacktrackM: 25,
  sampleSpacingM: 25,
  maxSamplesPerDirection: 400,
  maximumHardSampleSpacingM: 50,
  minimumWholeCoverage: 0.95,
  minimumLengthRatio: 0.90,
  minimumTerminalShorterCoverage: 0.80,
  minimumTerminalLongerCoverage: 0.50,
  minimumTerminalM: 1000,
  minimumSharedOriginM: 500,
  minimumContainedOriginM: 250,
  minimumContainedOriginCoverage: 0.95,
  maxPlanDirections: 20,
  maxExternalPairs: 120,
} as const;

export type SimilarityKind = 'duplicate' | 'contained-origin' | 'shared-origin' | 'shared-terminal' | 'possible-overlap';

export interface SimilarityMatch {
  kind: SimilarityKind;
  disposition: 'error' | 'warning';
  candidateDirectionId: string;
  matchedDirectionId: string;
  candidateDirectionLabel: string;
  matchedDirectionLabel: string;
  matchedRouteId: string;
  matchedRouteCode: string | null;
  samePlan: boolean;
  originDistanceM: number;
  destinationDistanceM: number;
  candidateCoveragePct: number;
  matchedCoveragePct: number;
  sharedTerminalM: number;
  sharedOriginM: number;
  candidateTerminalPct: number;
  matchedTerminalPct: number;
  /** Strong means near-coincident, sufficiently sampled geometry; not legal lane verification. */
  strong: boolean;
}

export interface SimilarityEvaluation {
  errors: string[];
  warnings: string[];
  matches: SimilarityMatch[];
}

interface DirectionMetrics {
  length: number;
  spacing: number;
  coverage: number;
  strongCoverage: number;
  meanStrongGap: number | null;
  prefix: number;
  strongPrefix: number;
  meanStrongPrefixGap: number | null;
  terminal: number;
  strongTerminal: number;
  meanStrongTerminalGap: number | null;
}

export interface SimilarityMetrics {
  candidateDirectionId: string;
  matchedDirectionId: string;
  candidateDirectionLabel: string;
  matchedDirectionLabel: string;
  matchedRouteId: string;
  matchedRouteCode: string | null;
  samePlan: boolean;
  originDistanceM: number;
  destinationDistanceM: number;
  candidate: DirectionMetrics;
  matched: DirectionMetrics;
}

const pct = (value: number): number => Math.round(value * 100);
const ratio = (length: number, whole: number): number => whole > 0 ? length / whole : 0;
const strongGap = (gap: number | null): boolean => gap !== null && gap <= similarityPolicy.strongMeanGapM;

/** Classify ordered, metric, distance-weighted observations. Broad overlap prompts review;
 * only sufficiently sampled, near-coincident same-plan duplicates, contained starts and terminal merges block. */
export function classifySimilarity(metrics: SimilarityMetrics): SimilarityMatch | null {
  const p = similarityPolicy;
  const { candidate: a, matched: b } = metrics;
  if (a.length <= 0 || b.length <= 0) return null;
  const endpointAligned = metrics.destinationDistanceM <= p.endpointM;
  const originAligned = metrics.originDistanceM <= p.endpointM;
  const similarLength = Math.min(a.length, b.length) / Math.max(a.length, b.length) >= p.minimumLengthRatio;
  const sampledAdequately = Math.max(a.spacing, b.spacing) <= p.maximumHardSampleSpacingM;
  const sharedOriginM = Math.min(a.prefix, b.prefix);
  const sharedStrongOriginM = Math.min(a.strongPrefix, b.strongPrefix);
  const shorterLength = Math.min(a.length, b.length);
  // A nearly complete shorter path may be an unfinished draft of a longer route,
  // even if its destination is several kilometres away from the final terminal.
  // Require a directed, continuous prefix in both projections, not just proximity
  // or a short shared road from a busy terminal.
  const originMatches = (sharedM: number) => originAligned && sharedM >= p.minimumContainedOriginM &&
    ratio(sharedM, shorterLength) >= p.minimumContainedOriginCoverage;
  const containedOrigin = originMatches(sharedOriginM);
  const strongContainedOrigin = containedOrigin && sampledAdequately && originMatches(sharedStrongOriginM) &&
    strongGap(a.meanStrongPrefixGap) && strongGap(b.meanStrongPrefixGap);
  // Inside one operating plan, a sufficiently long same-direction starting
  // stretch is itself a duplicate even if the later streets/endpoints diverge.
  // Apply the same conservative geometry confidence used for contained paths.
  const sharedOrigin = metrics.samePlan && originAligned && sharedOriginM >= p.minimumSharedOriginM;
  const strongSharedOrigin = sharedOrigin && sampledAdequately &&
    sharedStrongOriginM >= p.minimumSharedOriginM &&
    strongGap(a.meanStrongPrefixGap) && strongGap(b.meanStrongPrefixGap);
  const sharedTerminalM = Math.min(a.terminal, b.terminal);
  const sharedStrongTerminalM = Math.min(a.strongTerminal, b.strongTerminal);
  const terminalMatches = (sharedM: number) => endpointAligned && sharedM >= p.minimumTerminalM &&
    ratio(sharedM, Math.min(a.length, b.length)) >= p.minimumTerminalShorterCoverage &&
    ratio(sharedM, Math.max(a.length, b.length)) >= p.minimumTerminalLongerCoverage;

  const duplicate = originAligned && endpointAligned && similarLength &&
    Math.min(a.coverage, b.coverage) >= p.minimumWholeCoverage;
  const strongDuplicate = duplicate && sampledAdequately &&
    Math.min(a.strongCoverage, b.strongCoverage) >= p.minimumWholeCoverage &&
    strongGap(a.meanStrongGap) && strongGap(b.meanStrongGap);
  const sharedTerminal = terminalMatches(sharedTerminalM);
  const strongTerminal = sharedTerminal && sampledAdequately && terminalMatches(sharedStrongTerminalM) &&
    strongGap(a.meanStrongTerminalGap) && strongGap(b.meanStrongTerminalGap);
  // A possible long overlap with nearby termini is worth a human check even if its
  // ordered suffix has an uncertain break. Mere origin proximity or crossings do not count.
  const possible = (originAligned || endpointAligned) && Math.min(a.coverage, b.coverage) >= 0.85 &&
    Math.min(a.coverage * a.length, b.coverage * b.length) >= p.minimumTerminalM;
  if (!duplicate && !containedOrigin && !sharedOrigin && !sharedTerminal && !possible) return null;
  const kind: SimilarityKind = duplicate ? 'duplicate' : containedOrigin ? 'contained-origin' : sharedOrigin ? 'shared-origin' : sharedTerminal ? 'shared-terminal' : 'possible-overlap';
  const strong = kind === 'duplicate' ? strongDuplicate : kind === 'contained-origin' ? strongContainedOrigin : kind === 'shared-origin' ? strongSharedOrigin : kind === 'shared-terminal' ? strongTerminal : false;
  return {
    kind,
    disposition: metrics.samePlan && strong ? 'error' : 'warning',
    candidateDirectionId: metrics.candidateDirectionId,
    matchedDirectionId: metrics.matchedDirectionId,
    candidateDirectionLabel: metrics.candidateDirectionLabel,
    matchedDirectionLabel: metrics.matchedDirectionLabel,
    matchedRouteId: metrics.matchedRouteId,
    matchedRouteCode: metrics.matchedRouteCode,
    samePlan: metrics.samePlan,
    originDistanceM: Math.round(metrics.originDistanceM),
    destinationDistanceM: Math.round(metrics.destinationDistanceM),
    candidateCoveragePct: pct(a.coverage),
    matchedCoveragePct: pct(b.coverage),
    sharedTerminalM: Math.round(sharedTerminalM),
    sharedOriginM: Math.round(sharedOriginM),
    candidateTerminalPct: pct(ratio(sharedTerminalM, a.length)),
    matchedTerminalPct: pct(ratio(sharedTerminalM, b.length)),
    strong,
  };
}

interface MetricsRow {
  a_id: string;
  b_id: string;
  a_label: string;
  b_label: string;
  b_route_id: string;
  b_route_code: string | null;
  same_plan: boolean;
  external_overflow: boolean;
  origin_distance: number;
  destination_distance: number;
  reverse: boolean | null;
  length: number;
  spacing: number;
  coverage: number;
  strong_coverage: number;
  mean_strong_gap: number | null;
  prefix: number;
  strong_prefix: number;
  mean_strong_prefix_gap: number | null;
  terminal: number;
  strong_terminal: number;
  mean_strong_terminal_gap: number | null;
}

/** Use a degree prefilter only to shortlist; the final metric analysis is in a local UTM
 * projection. A common path qualifies even when origins are farther than the search radius. */
const candidateFilter = `b.geometry && ST_Expand(a.geometry, 0.011)
  AND (
    (ST_DWithin(ST_StartPoint(a.geometry), ST_StartPoint(b.geometry), 0.011)
     AND ST_DWithin(ST_StartPoint(a.geometry)::geography, ST_StartPoint(b.geometry)::geography, $3::float8))
    OR ST_DWithin(a.geometry, b.geometry, $4::float8 / 100000.0)
  )`;

/** Bounded metric samples are independent of the number or density of original waypoints.
 * Work only on geometry copies (never modify approved lines). The per-comparison origin
 * UTM zone makes distance/tangent calculations meaningful throughout the Philippine area.
 * Nearest projections on loops may be ambiguous; non-monotone projections are deliberately
 * excluded instead of trying to infer road topology. Strong matches are conservative. */
const similaritySql = `WITH current_plan AS MATERIALIZED (
  SELECT id, route_id, direction_label, geometry
  FROM route_operating_plan_directions
  WHERE route_id=$1 AND plan_id=$2 AND status IN ('DRAFT','ACTIVE')
), internal_pairs AS MATERIALIZED (
  SELECT a.id AS a_id, b.id AS b_id, a.direction_label AS a_label, b.direction_label AS b_label,
    b.route_id AS b_route_id, NULL::text AS b_route_code, true AS same_plan,
    a.geometry AS a_geom,b.geometry AS b_geom
  FROM current_plan a JOIN current_plan b ON a.id < b.id
  WHERE ${candidateFilter}
    AND ($13::uuid IS NULL OR a.id=$13::uuid OR b.id=$13::uuid)
), external_shortlist AS MATERIALIZED (
  SELECT a.id AS a_id, b.id AS b_id, a.direction_label AS a_label, b.direction_label AS b_label,
    b.route_id AS b_route_id, tr.route_code::text AS b_route_code, false AS same_plan,
    a.geometry AS a_geom,b.geometry AS b_geom
  FROM current_plan a
  JOIN route_directions b ON b.route_id <> $1 AND b.status='ACTIVE' AND ${candidateFilter}
  JOIN transit_routes tr ON tr.id=b.route_id AND tr.status='ACTIVE'
  WHERE $13::uuid IS NULL
  -- Most relevant destination/whole duplicates first. Overflow is always explicit.
  ORDER BY ST_Distance(ST_EndPoint(a.geometry)::geography,ST_EndPoint(b.geometry)::geography),
    ST_Distance(ST_StartPoint(a.geometry)::geography,ST_StartPoint(b.geometry)::geography), a.id, b.id
  LIMIT $5::int+1
), pairs AS MATERIALIZED (
  SELECT * FROM internal_pairs
  UNION ALL
  SELECT * FROM (SELECT * FROM external_shortlist LIMIT $5::int) e
), projected AS MATERIALIZED (
  SELECT pairs.*, ST_Distance(ST_StartPoint(a_geom)::geography,ST_StartPoint(b_geom)::geography) AS origin_distance,
    ST_Distance(ST_EndPoint(a_geom)::geography,ST_EndPoint(b_geom)::geography) AS destination_distance,
    ST_Simplify(ST_Transform(a_geom,32600+floor((ST_X(ST_StartPoint(a_geom))+180)/6)::int+1),0.5) AS a_line,
    ST_Simplify(ST_Transform(b_geom,32600+floor((ST_X(ST_StartPoint(a_geom))+180)/6)::int+1),0.5) AS b_line
  FROM pairs
  WHERE ST_IsValid(a_geom) AND ST_IsValid(b_geom) AND NOT ST_IsEmpty(a_geom) AND NOT ST_IsEmpty(b_geom)
    AND ST_CoveredBy(a_geom,ST_MakeEnvelope(116,4,127,21.5,4326)) AND ST_CoveredBy(b_geom,ST_MakeEnvelope(116,4,127,21.5,4326))
), orientations AS MATERIALIZED (
  SELECT a_id,b_id,same_plan, reverse, source_line,target_line,ST_Length(source_line) AS length,ST_Length(target_line) AS target_length
  FROM projected
  CROSS JOIN LATERAL (VALUES (false,a_line,b_line),(true,b_line,a_line)) o(reverse,source_line,target_line)
  WHERE NOT ST_IsEmpty(source_line) AND NOT ST_IsEmpty(target_line)
), bounded AS MATERIALIZED (
  SELECT *, greatest(1,least($6::int,ceil(length/$7::float8)::int)) AS n
  FROM orientations WHERE length>0 AND target_length>0
), observations AS MATERIALIZED (
  -- Materialize scalar observations only, not thousands of copies of the geometry.
  SELECT a_id,b_id,same_plan,reverse,length,n,i,fraction*target_length AS projected_m,
    ST_Distance(point, ST_LineInterpolatePoint(target_line,fraction)) AS gap,
    COALESCE(cos(azimuth - ST_Azimuth(
      ST_LineInterpolatePoint(target_line,greatest(0.0,fraction-10.0/target_length)),
      ST_LineInterpolatePoint(target_line,least(1.0,fraction+10.0/target_length))
    )) >= cos(radians($10::float8)), false) AS aligned
  FROM bounded CROSS JOIN LATERAL generate_series(1,n) sample(i)
  CROSS JOIN LATERAL (
    SELECT ST_LineInterpolatePoint(source_line,(i-0.5)/n) AS point,
      ST_Azimuth(
        ST_LineInterpolatePoint(source_line,greatest(0.0,(i-0.5)/n - 10.0/length)),
        ST_LineInterpolatePoint(source_line,least(1.0,(i-0.5)/n + 10.0/length))
      ) AS azimuth OFFSET 0
  ) station
  CROSS JOIN LATERAL (SELECT ST_LineLocatePoint(target_line,point) AS fraction OFFSET 0) nearest
), order_checked AS MATERIALIZED (
  SELECT *, max(projected_m) FILTER (WHERE aligned AND gap <= $8::float8)
    OVER (PARTITION BY a_id,b_id,same_plan,reverse ORDER BY i ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_max
  FROM observations
), matches AS MATERIALIZED (
  SELECT *, aligned AND gap <= $8::float8 AND (prior_max IS NULL OR projected_m >= prior_max - $11::float8) AS broad,
    aligned AND gap <= $9::float8 AND (prior_max IS NULL OR projected_m >= prior_max - $11::float8) AS strong
  FROM order_checked
), edge_matches AS MATERIALIZED (
  SELECT *, min(i) FILTER(WHERE broad) OVER (PARTITION BY a_id,b_id,same_plan,reverse) AS broad_first,
    min(i) FILTER(WHERE strong) OVER (PARTITION BY a_id,b_id,same_plan,reverse) AS strong_first,
    max(i) FILTER(WHERE broad) OVER (PARTITION BY a_id,b_id,same_plan,reverse) AS broad_last,
    max(i) FILTER(WHERE strong) OVER (PARTITION BY a_id,b_id,same_plan,reverse) AS strong_last
  FROM matches
), edge_runs AS MATERIALIZED (
  SELECT *, COALESCE(min(i) FILTER(WHERE NOT broad AND i > broad_first) OVER (PARTITION BY a_id,b_id,same_plan,reverse),n+1) AS broad_break,
    COALESCE(min(i) FILTER(WHERE NOT strong AND i > strong_first) OVER (PARTITION BY a_id,b_id,same_plan,reverse),n+1) AS strong_break,
    COALESCE(max(i) FILTER(WHERE NOT broad AND i < broad_last) OVER (PARTITION BY a_id,b_id,same_plan,reverse),0) AS broad_gap,
    COALESCE(max(i) FILTER(WHERE NOT strong AND i < strong_last) OVER (PARTITION BY a_id,b_id,same_plan,reverse),0) AS strong_gap
  FROM edge_matches
), metrics AS MATERIALIZED (
  SELECT a_id,b_id,same_plan,reverse,length,length/n AS spacing,
    count(*) FILTER(WHERE broad)::float8 / n AS coverage,
    count(*) FILTER(WHERE strong)::float8 / n AS strong_coverage,
    avg(gap) FILTER(WHERE strong) AS mean_strong_gap,
    CASE WHEN broad_first IS NOT NULL AND (broad_first-1)*length/n <= $12::float8 THEN (broad_break-broad_first)*length/n ELSE 0 END AS prefix,
    CASE WHEN strong_first IS NOT NULL AND (strong_first-1)*length/n <= $12::float8 THEN (strong_break-strong_first)*length/n ELSE 0 END AS strong_prefix,
    avg(gap) FILTER(WHERE strong AND i >= strong_first AND i < strong_break) AS mean_strong_prefix_gap,
    CASE WHEN broad_last IS NOT NULL AND (n-broad_last)*length/n <= $12::float8 THEN (broad_last-broad_gap)*length/n ELSE 0 END AS terminal,
    CASE WHEN strong_last IS NOT NULL AND (n-strong_last)*length/n <= $12::float8 THEN (strong_last-strong_gap)*length/n ELSE 0 END AS strong_terminal,
    avg(gap) FILTER(WHERE strong AND i > strong_gap AND i <= strong_last) AS mean_strong_terminal_gap
  FROM edge_runs GROUP BY a_id,b_id,same_plan,reverse,length,n,broad_first,strong_first,broad_break,strong_break,broad_last,broad_gap,strong_last,strong_gap
)
SELECT pair.a_id,pair.b_id,pair.a_label,pair.b_label,pair.b_route_id,pair.b_route_code,pair.same_plan,
  (SELECT count(*) > $5::int FROM external_shortlist) AS external_overflow,
  p.origin_distance,p.destination_distance,m.reverse,m.length,m.spacing,m.coverage,m.strong_coverage,m.mean_strong_gap,
  m.prefix,m.strong_prefix,m.mean_strong_prefix_gap,m.terminal,m.strong_terminal,m.mean_strong_terminal_gap
FROM pairs pair LEFT JOIN projected p USING(a_id,b_id,same_plan) LEFT JOIN metrics m USING(a_id,b_id,same_plan)
ORDER BY pair.same_plan DESC,pair.a_id,pair.b_id,m.reverse`;

function directionMetrics(row: MetricsRow): DirectionMetrics {
  return {
    length: row.length, spacing: row.spacing, coverage: row.coverage, strongCoverage: row.strong_coverage,
    meanStrongGap: row.mean_strong_gap, prefix: row.prefix, strongPrefix: row.strong_prefix,
    meanStrongPrefixGap: row.mean_strong_prefix_gap, terminal: row.terminal, strongTerminal: row.strong_terminal,
    meanStrongTerminalGap: row.mean_strong_terminal_gap,
  };
}

/** No database writes. The caller must run this on the same transaction as plan
 * save or submission/approval validation, after taking plan/route consistency locks.
 * With a focus ID, evaluate only same-plan pairs involving the pending edit. */
export async function evaluateOperatingPlanSimilarity(executor: QueryExecutor, routeId: string, planId: string, focusDirectionId: string | null = null): Promise<SimilarityEvaluation> {
  const p = similarityPolicy;
  const evaluation: SimilarityEvaluation = { errors: [], warnings: [], matches: [] };
  const summary = await executor.query<{ count: number; invalid: number }>(`SELECT count(*)::int AS count,
    count(*) FILTER(WHERE NOT ST_IsValid(geometry) OR ST_IsEmpty(geometry) OR NOT ST_CoveredBy(geometry,ST_MakeEnvelope(116,4,127,21.5,4326)))::int AS invalid
    FROM route_operating_plan_directions WHERE route_id=$1 AND plan_id=$2 AND status IN ('DRAFT','ACTIVE')`, [routeId, planId]);
  if ((summary.rows[0]?.count ?? 0) > p.maxPlanDirections) {
    evaluation.errors.push(`Similarity review cannot safely run above ${p.maxPlanDirections} draft or configured directions in one plan.`);
    return evaluation;
  }
  if ((summary.rows[0]?.invalid ?? 0) > 0) {
    evaluation.errors.push('Similarity review requires valid, nonempty Philippine route geometry. Correct invalid plan directions first.');
    return evaluation;
  }
  const rows = (await executor.query<MetricsRow>(similaritySql, [routeId, planId, p.originSearchM, p.candidatePathGapM,
    p.maxExternalPairs, p.maxSamplesPerDirection, p.sampleSpacingM, p.reviewCorridorM, p.strongCorridorM,
    p.tangentToleranceDegrees, p.projectedBacktrackM, p.endpointM, focusDirectionId])).rows;
  if (rows.some(row => row.external_overflow)) {
    evaluation.warnings.push(`Similarity review incomplete: more than ${p.maxExternalPairs} cross-route candidate pairs. Review remaining potential overlaps manually before approving.`);
  }
  const paired = new Map<string, { forward?: MetricsRow; reverse?: MetricsRow }>();
  for (const row of rows) {
    const key = `${row.same_plan}:${row.a_id}:${row.b_id}`;
    const pair = paired.get(key) ?? {};
    if (row.reverse === true) pair.reverse = row;
    else if (row.reverse === false) pair.forward = row;
    paired.set(key, pair);
  }
  for (const { forward, reverse } of paired.values()) {
    if (!forward || !reverse) {
      evaluation.warnings.push('Similarity review incomplete for a degenerate or ambiguous candidate geometry. Review manually before approving.');
      continue;
    }
    const match = classifySimilarity({
      candidateDirectionId: forward.a_id, matchedDirectionId: forward.b_id,
      candidateDirectionLabel: forward.a_label, matchedDirectionLabel: forward.b_label,
      matchedRouteId: forward.b_route_id, matchedRouteCode: forward.b_route_code, samePlan: forward.same_plan,
      originDistanceM: forward.origin_distance, destinationDistanceM: forward.destination_distance,
      candidate: directionMetrics(forward), matched: directionMetrics(reverse),
    });
    if (!match) continue;
    evaluation.matches.push(match);
    const other = match.samePlan ? match.matchedDirectionLabel : `${match.matchedRouteCode ?? 'Other route'} / ${match.matchedDirectionLabel}`;
    const overlap = match.kind === 'duplicate' ? 'matches the same directed road path' :
      (match.kind === 'contained-origin' || match.kind === 'shared-origin') ? `duplicates the start of the same directed path for approximately ${match.sharedOriginM} m` :
      match.kind === 'shared-terminal' ? `shares a directed terminal path of approximately ${match.sharedTerminalM} m` : 'may share a substantial same-direction path';
    const message = `${match.candidateDirectionLabel} ${overlap} with ${other} (${match.candidateCoveragePct}% / ${match.matchedCoveragePct}% ordered coverage).`;
    if (match.disposition === 'error') evaluation.errors.push(message);
    else evaluation.warnings.push(`${message} Check official route distinctions before approval.`);
  }
  return evaluation;
}
