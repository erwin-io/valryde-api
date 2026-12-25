import { describe, expect, it } from 'vitest';
import { classifySimilarity, type SimilarityMetrics } from '../src/services/operating-plan-similarity.js';

const direction = (length = 4000) => ({length, spacing: 25, coverage: 1, strongCoverage: 1,
  meanStrongGap: 0, prefix: length, strongPrefix: length, meanStrongPrefixGap: 0, terminal: length, strongTerminal: length, meanStrongTerminalGap: 0});
const metrics = (overrides: Partial<SimilarityMetrics> = {}): SimilarityMetrics => ({
  candidateDirectionId:'candidate', matchedDirectionId:'matched', candidateDirectionLabel:'A', matchedDirectionLabel:'B',
  matchedRouteId:'route', matchedRouteCode:null, samePlan:true, originDistanceM:0,destinationDistanceM:0,
  candidate:direction(),matched:direction(), ...overrides,
});

describe('operating plan directed overlap classification', () => {
  it('blocks near-coincident duplicate within the same plan, warns only for another route', () => {
    expect(classifySimilarity(metrics())).toMatchObject({kind:'duplicate', disposition:'error', strong:true, candidateCoveragePct:100});
    expect(classifySimilarity(metrics({samePlan:false,matchedRouteCode:'01K'}))).toMatchObject({kind:'duplicate',disposition:'warning',matchedRouteCode:'01K'});
  });
  it('never blocks uncertain sampling or consistently offset nearby paths', () => {
    expect(classifySimilarity(metrics({candidate:{...direction(),spacing:60}}))).toMatchObject({kind:'duplicate',disposition:'warning',strong:false});
    expect(classifySimilarity(metrics({candidate:{...direction(),meanStrongGap:6},matched:{...direction(),meanStrongGap:6}}))).toMatchObject({disposition:'warning',strong:false});
  });
  it('blocks a near-coincident high-coverage terminal Y merge despite distant origins', () => {
    const a = {...direction(6000),coverage:2/3,strongCoverage:2/3,terminal:4000,strongTerminal:4000};
    const b = {...direction(4900),coverage:4000/4900,strongCoverage:4000/4900,terminal:4000,strongTerminal:4000};
    expect(classifySimilarity(metrics({originDistanceM:2193,candidate:a,matched:b}))).toMatchObject({kind:'shared-terminal',disposition:'error',strong:true,sharedTerminalM:4000,candidateTerminalPct:67,matchedTerminalPct:82});
    expect(classifySimilarity(metrics({samePlan:false,originDistanceM:2193,candidate:a,matched:b}))).toMatchObject({kind:'shared-terminal',disposition:'warning'});
  });
  it('detects a shorter same-origin prefix without requiring destination alignment or similar total lengths', () => {
    const short=direction(1200), long={...direction(7500),coverage:0.16,strongCoverage:0.16,prefix:1200,strongPrefix:1200,terminal:0,strongTerminal:0};
    for (const [candidate,matched] of [[short,long],[long,short]] as const) {
      expect(classifySimilarity(metrics({originDistanceM:6,destinationDistanceM:4000,candidate,matched}))).toMatchObject({
        kind:'contained-origin',disposition:'error',strong:true,sharedOriginM:1200,
      });
      expect(classifySimilarity(metrics({samePlan:false,originDistanceM:6,destinationDistanceM:4000,candidate,matched}))).toMatchObject({
        kind:'contained-origin',disposition:'warning',
      });
    }
    expect(classifySimilarity(metrics({originDistanceM:6,destinationDistanceM:4000,candidate:{...short,meanStrongPrefixGap:6},matched:long}))).toMatchObject({
      kind:'contained-origin',disposition:'warning',strong:false,
    });
  });
  it('ignores a short common suffix, crossing or nearby origin on a different path', () => {
    const d={...direction(),coverage:0.125,strongCoverage:0.125,prefix:500,strongPrefix:500,terminal:500,strongTerminal:500};
    expect(classifySimilarity(metrics({candidate:d,matched:d}))).toBeNull();
    expect(classifySimilarity(metrics({candidate:{...direction(),coverage:0,prefix:0,strongPrefix:0,terminal:0},matched:{...direction(),coverage:0,prefix:0,strongPrefix:0,terminal:0}}))).toBeNull();
  });
});
