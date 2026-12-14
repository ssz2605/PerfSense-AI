import { describe, it, expect } from 'vitest';
import type { Evidence, MetricMeta } from '@perfsense/core';
import { correlate, focusCorrelation } from './index';
import type { CorrelationInput, ConfidenceTier } from './index';

// ── Helpers ────────────────────────────────────────────────────────────

function makeEvidence(overrides: Partial<Evidence> & { id?: string; type?: Evidence['type'] }): Evidence {
  return {
    id: 'ev-1',
    type: 'trace',
    metricName: '',
    timestamp: 0,
    confidence: 1,
    summary: 'Test evidence',
    highlights: [],
    ...overrides,
  } as Evidence;
}

function makeRegression(overrides?: Partial<CorrelationInput['regression'][0]>): CorrelationInput['regression'][0] {
  return {
    metric: 'playbackLatency',
    baselineMedian: 2.8,
    currentMedian: 38.9,
    deltaPercent: 1289,
    pValue: 0.0001,
    effectSize: 1.0,
    confidenceInterval: [35, 42],
    ...overrides,
  };
}

const defaultSchemas: Record<string, MetricMeta> = {
  playbackLatency: { unit: 'ms', lowerIsBetter: true, type: 'duration' },
  audioDrift: { unit: 'ms', lowerIsBetter: true, type: 'duration' },
  ttfb: { unit: 'ms', lowerIsBetter: true, type: 'duration' },
  fcp: { unit: 'ms', lowerIsBetter: true, type: 'duration' },
  lcp: { unit: 'ms', lowerIsBetter: true, type: 'duration' },
  projectLoadTime: { unit: 'ms', lowerIsBetter: true, type: 'duration' },
};

// ── Tests ──────────────────────────────────────────────────────────────

describe('grouping', () => {
  it('single metric with matching evidence', () => {
    const ev = makeEvidence({ id: 'trace-1', type: 'trace', metricName: 'playbackLatency' });
    const result = correlate({ regression: [makeRegression()], evidence: [ev], metricSchemas: defaultSchemas });
    expect(result.metrics.playbackLatency).toBeDefined();
    expect(result.metrics.playbackLatency.evidence.length).toBe(1);
    expect(result.metrics.playbackLatency.filteredEvidence).toBe(0);
  });

  it('multiple metrics each get their own correlation', () => {
    const ev1 = makeEvidence({ id: 'trace-1', type: 'trace' });
    const ev2 = makeEvidence({ id: 'net-1', type: 'network' });
    const result = correlate({
      regression: [
        makeRegression({ metric: 'playbackLatency' }),
        makeRegression({ metric: 'ttfb', baselineMedian: 3, currentMedian: 6, deltaPercent: 100, pValue: 0.01, effectSize: 0.8, confidenceInterval: [4, 8] }),
      ],
      evidence: [ev1, ev2],
      metricSchemas: defaultSchemas,
    });
    // playbackLatency (affinity: trace, git-diff) gets ev1 (trace); filters ev2 (network)
    // ttfb (affinity: network, git-diff) gets ev2 (network); filters ev1 (trace)
    expect(result.metrics.playbackLatency).toBeDefined();
    expect(result.metrics.ttfb).toBeDefined();
    expect(result.metrics.playbackLatency.evidence.length).toBe(1);
    expect(result.metrics.playbackLatency.evidence[0].type).toBe('trace');
    expect(result.metrics.ttfb.evidence.length).toBe(1);
    expect(result.metrics.ttfb.evidence[0].type).toBe('network');
  });

  it('overlapping evidence is shared across relevant metrics', () => {
    const ev = makeEvidence({ id: 'trace-1', type: 'trace' });
    const result = correlate({
      regression: [
        makeRegression({ metric: 'playbackLatency' }),
        makeRegression({ metric: 'audioDrift', baselineMedian: 0.5, currentMedian: 0.8, deltaPercent: 60, pValue: 0.001, effectSize: 0.9, confidenceInterval: [0.6, 1.0] }),
      ],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.evidence.length).toBe(1);
    expect(result.metrics.audioDrift.evidence.length).toBe(1);
  });

  it('network evidence is filtered out for audioDrift (no network affinity)', () => {
    const ev = makeEvidence({ id: 'net-1', type: 'network' });
    const result = correlate({
      regression: [makeRegression({ metric: 'audioDrift' })],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.audioDrift.evidence.length).toBe(0);
    expect(result.metrics.audioDrift.filteredEvidence).toBe(1);
  });

  it('unknown metric accepts all evidence types', () => {
    const ev = makeEvidence({ id: 'net-1', type: 'network' });
    const result = correlate({
      regression: [makeRegression({ metric: 'unknownMetric' })],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.unknownMetric.evidence.length).toBe(1);
  });
});

describe('ranking', () => {
  it('trace ranks higher than network within same metric', () => {
    const traceEv = makeEvidence({ id: 'trace-1', type: 'trace' });
    const netEv = makeEvidence({ id: 'net-1', type: 'network' });
    const result = correlate({
      regression: [makeRegression({ metric: 'lcp' })],
      evidence: [netEv, traceEv],
      metricSchemas: defaultSchemas,
    });
    const ev = result.metrics.lcp.evidence;
    expect(ev[0].type).toBe('trace');
    expect(ev[1].type).toBe('network');
  });

  it('higher confidence ranks higher within same type', () => {
    const strongEv = makeEvidence({
      id: 'strong-1', type: 'network',
      highlights: [{ label: 'Slowest request', value: 'data.js (120ms)', severity: 'warning' }],
    });
    const weakEv = makeEvidence({
      id: 'weak-1', type: 'network',
      highlights: [{ label: 'Total network', value: '1 request, 0.1KB', severity: 'info' }],
    });
    const result = correlate({
      regression: [makeRegression({ metric: 'ttfb' })],
      evidence: [weakEv, strongEv],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.ttfb.evidence[0].id).toBe('strong-1');
  });

  it('empty evidence group produces empty array', () => {
    const result = correlate({
      regression: [makeRegression()],
      evidence: [],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.evidence).toEqual([]);
  });
});

describe('confidence tiers', () => {
  it('direct — trace with long task overlapping metric timing window', () => {
    const ev = makeEvidence({
      id: 'trace-1', type: 'trace',
      highlights: [
        { label: 'Long task duration', value: '42ms at audio-engine.js:87', severity: 'critical' },
        { label: 'Blocked during', value: 'playback window', severity: 'warning' },
      ],
    });
    const result = correlate({
      regression: [makeRegression({ metric: 'playbackLatency' })],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.evidence[0].relevance).toBe('direct');
  });

  it('strong — trace with long task but no timing overlap', () => {
    const ev = makeEvidence({
      id: 'trace-1', type: 'trace',
      highlights: [
        { label: 'Long task duration', value: '42ms at audio-engine.js:87', severity: 'critical' },
      ],
    });
    const result = correlate({
      regression: [makeRegression({ metric: 'playbackLatency' })],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.evidence[0].relevance).toBe('strong');
  });

  it('strong — network with slow request', () => {
    const ev = makeEvidence({
      id: 'net-1', type: 'network',
      highlights: [
        { label: 'Slowest request', value: 'bundle.js (120ms)', severity: 'warning' },
      ],
    });
    const result = correlate({
      regression: [makeRegression({ metric: 'ttfb' })],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.ttfb.evidence[0].relevance).toBe('strong');
  });

  it('moderate — trace with highlights but no long task', () => {
    const ev = makeEvidence({
      id: 'trace-1', type: 'trace',
      highlights: [
        { label: 'Total page time', value: '500ms', severity: 'warning' },
      ],
    });
    const result = correlate({
      regression: [makeRegression({ metric: 'playbackLatency' })],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.evidence[0].relevance).toBe('moderate');
  });

  it('moderate — git-diff with bundle changes', () => {
    const ev = makeEvidence({
      id: 'git-1', type: 'git-diff',
      highlights: [
        { label: 'Bundle-affecting changes', value: 'audio-engine.js', severity: 'warning' },
      ],
    });
    const result = correlate({
      regression: [makeRegression()],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.evidence[0].relevance).toBe('moderate');
  });

  it('weak — git-diff without bundle changes', () => {
    const ev = makeEvidence({
      id: 'git-1', type: 'git-diff',
      highlights: [
        { label: 'Files changed', value: '2 files (+3/-1 lines)', severity: 'info' },
      ],
    });
    const result = correlate({
      regression: [makeRegression()],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.evidence[0].relevance).toBe('weak');
  });

  it('weak — trace without any highlights', () => {
    const ev = makeEvidence({
      id: 'trace-1', type: 'trace',
      highlights: [],
    });
    const result = correlate({
      regression: [makeRegression()],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.evidence[0].relevance).toBe('weak');
  });

  it('inconclusive — git-diff without any highlights', () => {
    const ev = makeEvidence({
      id: 'git-1', type: 'git-diff',
      highlights: [],
    });
    const result = correlate({
      regression: [makeRegression()],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.evidence[0].relevance).toBe('inconclusive');
  });

  it('edge inputs do not crash (null-like highlights)', () => {
    const ev = makeEvidence({
      id: 'trace-1', type: 'trace',
      highlights: [{ label: '', value: '', severity: 'info' as const }],
    });
    const result = correlate({
      regression: [makeRegression()],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.evidence.length).toBe(1);
  });
});

describe('likely cause extraction', () => {
  it('top-ranked relevant evidence becomes likely cause', () => {
    const ev = makeEvidence({
      id: 'trace-1', type: 'trace',
      highlights: [
        { label: 'Long task duration', value: '42ms', severity: 'critical' },
      ],
      summary: 'Main thread blocked 42ms by AudioContext.createBuffer',
    });
    const result = correlate({
      regression: [makeRegression()],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.likelyCause).not.toBeNull();
    expect(result.metrics.playbackLatency.likelyCause!.description).toContain('AudioContext.createBuffer');
    expect(result.metrics.playbackLatency.likelyCause!.evidenceIds).toContain('trace-1');
  });

  it('likely cause is null when only weak evidence exists', () => {
    const ev = makeEvidence({
      id: 'git-1', type: 'git-diff',
      highlights: [{ label: 'Files changed', value: '1 file (+1/-0 lines)', severity: 'info' }],
    });
    const result = correlate({
      regression: [makeRegression()],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.likelyCause).toBeNull();
  });

  it('likely cause is null when no evidence at all', () => {
    const result = correlate({
      regression: [makeRegression()],
      evidence: [],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.likelyCause).toBeNull();
  });
});

describe('cross-metric deduplication', () => {
  it('two metrics with same source are merged into one crossMetricCause', () => {
    const ev = makeEvidence({
      id: 'trace-1', type: 'trace',
      highlights: [
        { label: 'Long task duration', value: '42ms at bundle.js:142', severity: 'critical' },
      ],
      summary: 'Long task at bundle.js:142',
    });
    const result = correlate({
      regression: [
        makeRegression({ metric: 'playbackLatency' }),
        makeRegression({ metric: 'audioDrift', baselineMedian: 0.5, currentMedian: 1.0, deltaPercent: 100, pValue: 0.001, effectSize: 0.9, confidenceInterval: [0.7, 1.3] }),
      ],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.crossMetricCauses.length).toBeGreaterThanOrEqual(1);
    // Both metrics should have null likelyCause (merged out)
    expect(result.metrics.playbackLatency.likelyCause).toBeNull();
    expect(result.metrics.audioDrift.likelyCause).toBeNull();
    const cross = result.crossMetricCauses[0];
    expect(cross.affectedMetrics).toContain('playbackLatency');
    expect(cross.affectedMetrics).toContain('audioDrift');
  });

  it('different sources remain separate', () => {
    // Use different evidence types so each metric receives different evidence
    const ev1 = makeEvidence({
      id: 'trace-1', type: 'trace',
      highlights: [{ label: 'Long task duration', value: '30ms at audio.js:10', severity: 'critical' }],
      summary: 'Long task at audio.js:10',
    });
    const ev2 = makeEvidence({
      id: 'net-1', type: 'network',
      highlights: [{ label: 'Slowest request', value: 'layout.js (120ms)', severity: 'warning' }],
      summary: 'Slow request to layout.js:99',
    });
    const result = correlate({
      regression: [
        // playbackLatency affinity: ['trace', 'git-diff'] → gets only trace-1
        makeRegression({ metric: 'playbackLatency' }),
        // ttfb affinity: ['network', 'git-diff'] → gets only net-1
        makeRegression({ metric: 'ttfb', baselineMedian: 200, currentMedian: 350, deltaPercent: 75, pValue: 0.01, effectSize: 0.8, confidenceInterval: [300, 400] }),
      ],
      evidence: [ev1, ev2],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.likelyCause).not.toBeNull();
    expect(result.metrics.ttfb.likelyCause).not.toBeNull();
    // Different sources → not merged
    expect(result.crossMetricCauses.length).toBe(0);
  });
});

describe('edge cases', () => {
  it('empty regression produces empty result', () => {
    const result = correlate({ regression: [], evidence: [], metricSchemas: {} });
    expect(Object.keys(result.metrics).length).toBe(0);
    expect(result.summary.totalRegressions).toBe(0);
  });

  it('unknown metric name does not crash', () => {
    const ev = makeEvidence({ id: 'trace-1', type: 'trace' });
    const result = correlate({
      regression: [makeRegression({ metric: 'totallyFakeMetric' })],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.totallyFakeMetric).toBeDefined();
  });

  it('evidence with empty highlights array still works', () => {
    const ev = makeEvidence({ id: 'trace-1', type: 'trace', highlights: [] });
    const result = correlate({
      regression: [makeRegression()],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.evidence.length).toBe(1);
  });

  it('evidence with null-like metricName defaults to all-metric relevance', () => {
    const ev = makeEvidence({ id: 'trace-1', type: 'trace', metricName: '' });
    const result = correlate({
      regression: [makeRegression()],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.playbackLatency.evidence.length).toBe(1);
  });
});

describe('integration — Music Blocks realistic data', () => {
  it('full pipeline with MB-shaped data', () => {
    const input: CorrelationInput = {
      regression: [{
        metric: 'playbackLatency',
        baselineMedian: 2.8,
        currentMedian: 38.9,
        deltaPercent: 1289,
        pValue: 0.0001,
        effectSize: 1.0,
        confidenceInterval: [35, 42],
      }],
      evidence: [
        {
          id: 'trace-1', type: 'trace', metricName: 'playbackLatency',
          timestamp: 0, confidence: 1.0,
          summary: 'Main thread blocked 42ms by AudioContext.createBuffer at audio-engine.js:87',
          highlights: [
            { label: 'Long task duration', value: '42ms', severity: 'critical' },
            { label: 'Source location', value: 'audio-engine.js:87', severity: 'warning' },
            { label: 'Blocked during', value: 'playback window', severity: 'warning' },
          ],
        },
        {
          id: 'git-1', type: 'git-diff', metricName: 'playbackLatency',
          timestamp: 0, confidence: 1.0,
          summary: '3 files changed, audio-engine.js modified (+87 -12 lines)',
          highlights: [
            { label: 'Files changed', value: '3', severity: 'info' },
            { label: 'Bundle-affecting files', value: 'audio-engine.js', severity: 'warning' },
          ],
        },
        {
          id: 'net-1', type: 'network', metricName: '',
          timestamp: 0, confidence: 1.0,
          summary: '2 requests, 0 failures, 1.2KB total',
          highlights: [
            { label: 'Requests', value: '2', severity: 'info' },
            { label: 'Slowest request', value: 'audio-engine.js (42ms)', severity: 'warning' },
          ],
        },
      ],
      metricSchemas: { playbackLatency: { unit: 'ms', lowerIsBetter: true, type: 'duration' } },
    };

    const result = correlate(input);

    expect(result.metrics.playbackLatency).toBeDefined();

    // likelyCause is set — trace-1 is direct (long task + timing overlap)
    expect(result.metrics.playbackLatency.likelyCause).not.toBeNull();
    expect(result.metrics.playbackLatency.likelyCause!.confidence).toBe('direct');
    expect(result.metrics.playbackLatency.likelyCause!.description).toContain('audio-engine.js:87');

    // Evidence ranked: trace-1 (direct) > git-1 (moderate)
    // net-1 is filtered out because playbackLatency affinity excludes network
    const evidenceList = result.metrics.playbackLatency.evidence;
    expect(evidenceList.length).toBe(2);
    expect(evidenceList[0].id).toBe('trace-1');
    expect(evidenceList[0].relevance).toBe('direct');
    expect(evidenceList[1].id).toBe('git-1');
    expect(evidenceList[1].relevance).toBe('moderate');

    // filteredEvidence = 1 (net-1 was filtered out)
    expect(result.metrics.playbackLatency.filteredEvidence).toBe(1);
  });
});

describe('git-diff causal localization (generic, no per-PR mappings)', () => {
  const exportRegression = {
    metric: 'exportMIDITime',
    baselineMedian: 1000,
    currentMedian: 2594,
    deltaPercent: 159.4,
    pValue: 0.0001,
    effectSize: 1.2,
    confidenceInterval: [2400, 2800] as [number, number],
  };

  // Simulates a git-diff evidence whose PR changed the measured export path:
  // js/SaveInterface.js with a widened setTimeout (500 → 2500ms).
  function gitDiffOnExportPath(): Evidence {
    return makeEvidence({
      id: 'git-export', type: 'git-diff', metricName: 'exportMIDITime',
      details: {
        changes: [{ file: 'js/SaveInterface.js', status: 'modified', insertions: 1, deletions: 1 }],
        perfSensitive: [
          {
            file: 'js/SaveInterface.js',
            line: 42,
            function: 'export function afterSaveMIDI() {',
            description: 'Scheduling delay increased (500ms → 2500ms) via setTimeout/setInterval',
            direction: 'increased',
          },
        ],
      },
      highlights: [
        { label: 'Files changed', value: '1 file changed', severity: 'info' },
        { label: 'Perf-sensitive change', value: 'js/SaveInterface.js:42: Scheduling delay increased (500ms → 2500ms) via setTimeout/setInterval (increased)', severity: 'warning' },
      ],
      summary: 'Git diff changes measured export path (js/SaveInterface.js)',
    });
  }

  it('perf-sensitive change on the metric\'s measured code path yields a likely cause', () => {
    const result = correlate({
      regression: [exportRegression],
      evidence: [gitDiffOnExportPath()],
      metricSchemas: defaultSchemas,
    });
    const mc = result.metrics.exportMIDITime;
    expect(mc.likelyCause).not.toBeNull();
    expect(mc.likelyCause!.confidence).toBe('direct');
    expect(mc.likelyCause!.source).toContain('SaveInterface.js');
    expect(mc.likelyCause!.evidenceIds).toContain('git-export');
    expect(mc.evidence[0].relevance).toBe('direct');
  });

  it('perf-sensitive change on an unrelated file does NOT yield a cause (no false positive)', () => {
    const ev = makeEvidence({
      id: 'git-unrelated', type: 'git-diff', metricName: 'exportMIDITime',
      details: { changes: [{ file: 'js/artwork.js', status: 'modified', insertions: 1, deletions: 1 }] },
      highlights: [
        { label: 'Files changed', value: '1 file changed', severity: 'info' },
        { label: 'Perf-sensitive change', value: 'js/artwork.js:7: Added DOM work (added)', severity: 'warning' },
      ],
      summary: 'Git diff changes unrelated file',
    });
    const result = correlate({
      regression: [exportRegression],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.exportMIDITime.likelyCause).toBeNull();
    expect(result.metrics.exportMIDITime.evidence[0].relevance).toBe('weak');
  });

  it('perf-sensitive change on the measured path but contradicting the regression direction stays honest', () => {
    const ev = makeEvidence({
      id: 'git-contradict', type: 'git-diff', metricName: 'exportMIDITime',
      details: { changes: [{ file: 'js/SaveInterface.js', status: 'modified', insertions: 1, deletions: 1 }] },
      highlights: [
        { label: 'Perf-sensitive change', value: 'js/SaveInterface.js:42: Scheduling delay decreased (2500ms → 500ms) via setTimeout/setInterval (decreased)', severity: 'warning' },
      ],
      summary: 'Git diff removes work on the export path',
    });
    const result = correlate({
      regression: [exportRegression],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    // A change that *shortens* a delay cannot explain a *slower* export metric.
    expect(result.metrics.exportMIDITime.likelyCause).toBeNull();
    expect(result.metrics.exportMIDITime.evidence[0].relevance).toBe('weak');
  });

  it('perf-sensitive change with unknown direction on the measured path is strong, not silent', () => {
    const ev = makeEvidence({
      id: 'git-unknown', type: 'git-diff', metricName: 'exportMIDITime',
      details: { changes: [{ file: 'js/SaveInterface.js', status: 'modified', insertions: 2, deletions: 1 }] },
      highlights: [
        { label: 'Perf-sensitive change', value: 'js/SaveInterface.js:60: Changed queue behavior', severity: 'warning' },
      ],
      summary: 'Git diff changes the export path',
    });
    const result = correlate({
      regression: [exportRegression],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.exportMIDITime.evidence[0].relevance).toBe('strong');
    expect(result.metrics.exportMIDITime.likelyCause).not.toBeNull();
  });

  it('bundle-affecting changes still rank as moderate (unchanged behavior)', () => {
    const ev = makeEvidence({
      id: 'git-bundle', type: 'git-diff', metricName: 'exportMIDITime',
      highlights: [{ label: 'Bundle-affecting changes', value: 'audio-engine.js', severity: 'warning' }],
      summary: 'Git diff shows bundle-affecting changes',
    });
    const result = correlate({
      regression: [exportRegression],
      evidence: [ev],
      metricSchemas: defaultSchemas,
    });
    expect(result.metrics.exportMIDITime.evidence[0].relevance).toBe('moderate');
  });

  it('multiple candidates: the perf-sensitive change on the measured path wins the ranking', () => {
    const onPath = gitDiffOnExportPath();
    const offPath = makeEvidence({
      id: 'git-bundle', type: 'git-diff', metricName: 'exportMIDITime',
      highlights: [{ label: 'Bundle-affecting changes', value: 'audio-engine.js', severity: 'warning' }],
      summary: 'Bundle-affecting change elsewhere',
    });
    const result = correlate({
      regression: [exportRegression],
      evidence: [offPath, onPath],
      metricSchemas: defaultSchemas,
    });
    const evidenceList = result.metrics.exportMIDITime.evidence;
    expect(evidenceList.length).toBe(2);
    expect(evidenceList[0].id).toBe('git-export');
    expect(evidenceList[0].relevance).toBe('direct');
    expect(evidenceList[1].relevance).toBe('moderate');
    expect(result.metrics.exportMIDITime.likelyCause).not.toBeNull();
  });

  it('blame resolution works when repoDir points at the changed file', () => {
    const ev = gitDiffOnExportPath();
    const result = correlate({
      regression: [exportRegression],
      evidence: [ev],
      metricSchemas: defaultSchemas,
      repoDir: process.cwd(),
    });
    const mc = result.metrics.exportMIDITime;
    expect(mc.likelyCause).not.toBeNull();
    if (mc.likelyCause && mc.likelyCause.blame) {
      expect(mc.likelyCause.blame).toHaveProperty('commit');
      expect(mc.likelyCause.blame).toHaveProperty('author');
    } else {
      // No git history for the fixture file in this test repo → blame is
      // legitimately unavailable; the resolution path must not have crashed.
      expect(mc.likelyCause!.source).toContain('SaveInterface.js');
    }
  });

  it('likely cause carries structured causeEvidence (file, line, function, direction, changeType)', () => {
    const result = correlate({
      regression: [exportRegression],
      evidence: [gitDiffOnExportPath()],
      metricSchemas: defaultSchemas,
    });
    const ce = result.metrics.exportMIDITime.likelyCause!.causeEvidence;
    expect(ce).toBeDefined();
    expect(ce!.file).toBe('js/SaveInterface.js');
    expect(ce!.line).toBe(42);
    expect(ce!.function).toContain('afterSaveMIDI');
    expect(ce!.direction).toBe('increased');
    expect(ce!.changeType).toContain('500ms → 2500ms');
    expect(ce!.metric).toBe('exportMIDITime');
    expect(ce!.deltaPercent).toBe(159.4);
  });

  it('rationale explains what changed, where, why it matters and why the direction is consistent', () => {
    const result = correlate({
      regression: [exportRegression],
      evidence: [gitDiffOnExportPath()],
      metricSchemas: defaultSchemas,
    });
    const rationale = result.metrics.exportMIDITime.likelyCause!.rationale!;
    // What/where changed.
    expect(rationale).toContain('js/SaveInterface.js:42');
    // Why it is relevant to this metric.
    expect(rationale).toContain('on the code path measured by exportMIDITime');
    // The performance-sensitive change type.
    expect(rationale).toContain('Scheduling delay increased (500ms → 2500ms)');
    // Function context when available.
    expect(rationale).toContain('afterSaveMIDI');
    // Direction consistency with the observed regression.
    expect(rationale).toContain('consistent with the observed +159.4% slower result');
    // Why it was selected as the likely cause.
    expect(rationale).toContain('likely cause');
  });

  it('rationale does not expose confidence tier vocabulary', () => {
    const result = correlate({
      regression: [exportRegression],
      evidence: [gitDiffOnExportPath()],
      metricSchemas: defaultSchemas,
    });
    const rationale = result.metrics.exportMIDITime.likelyCause!.rationale!.toLowerCase();
    expect(rationale).not.toContain('direct');
    expect(rationale).not.toContain('strong');
    expect(rationale).not.toContain('moderate');
    expect(rationale).not.toContain('weak');
  });
});

describe('code-path affinity coverage (Music Blocks measurement seams)', () => {
  // A perf-sensitive added change to a file that owns the metric's seam.
  function perfChangeOn(file: string, metric: string): Evidence {
    return makeEvidence({
      id: 'git-1', type: 'git-diff', metricName: metric,
      details: {
        changes: [{ file, status: 'modified', insertions: 1, deletions: 0 }],
        perfSensitive: [
          { file, line: 10, description: 'Added scheduling/deferral (setTimeout 2000ms)', direction: 'added' },
        ],
      },
      highlights: [
        { label: 'Files changed', value: '1 file changed', severity: 'info' },
        {
          label: 'Perf-sensitive change',
          value: `${file}:10: Added scheduling/deferral (setTimeout 2000ms) (added)`,
          severity: 'warning',
        },
      ],
      summary: `Git diff changes ${file}`,
    });
  }

  function slower(metric: string): CorrelationInput['regression'][0] {
    return {
      metric,
      baselineMedian: 100,
      currentMedian: 150,
      deltaPercent: 50,
      pValue: 0.0001,
      effectSize: 1.1,
      confidenceInterval: [140, 160],
    };
  }

  // Every approved metric name → the file that owns its measurement seam.
  // A missing family token yields zero markers, a weak tier, a null likelyCause,
  // and hands the metric to the AI with no evidence — which is how a real
  // bootstrapTotal regression ended up explained by speculation.
  const SEAMS: Array<[string, string]> = [
    ['bootstrapTotal', 'js/loader.js'],
    ['initTotal', 'js/activity.js'],
    ['heapAfterBoot', 'js/activity.js'],
    ['projectLoadTime', 'js/SaveInterface.js'],
    ['saveTime', 'js/SaveInterface.js'],
    ['exportMIDITime', 'js/SaveInterface.js'],
    ['saveAsLilypondTime', 'js/SaveInterface.js'],
    ['callbackLatencyMean', 'js/logo.js'],
    ['callbackLatencyMax', 'js/logo.js'],
    ['cumulativeDrift', 'js/logo.js'],
    ['voiceOnsetError', 'js/turtle-singer.js'],
    ['scheduleCount', 'js/logo.js'],
    ['scheduleLagMean', 'js/logo.js'],
    ['scheduleLagMax', 'js/logo.js'],
    ['executionTime', 'js/logo.js'],
    ['maxQueueDepth', 'js/turtles.js'],
    ['maxLogicalDepth', 'js/logo.js'],
    ['blocksExecuted', 'js/blocks.js'],
    ['memoryDelta', 'js/turtles.js'],
    ['retainedHeap', 'js/turtles.js'],
  ];

  it.each(SEAMS)('%s is attributable from a change to %s', (metric, file) => {
    const result = correlate({
      regression: [slower(metric)],
      evidence: [perfChangeOn(file, metric)],
      metricSchemas: {},
    });
    const mc = result.metrics[metric];
    expect(mc.evidence[0].relevance).toBe('direct');
    expect(mc.likelyCause).not.toBeNull();
    expect(mc.likelyCause!.confidence).toBe('direct');
    expect(mc.likelyCause!.source).toContain(file.split('/').pop());
  });

  it('resolves the real startup regression: bootstrapTotal +35% from a js/loader.js delay', () => {
    const result = correlate({
      regression: [{
        metric: 'bootstrapTotal',
        baselineMedian: 5500.4,
        currentMedian: 7420,
        deltaPercent: 34.9,
        pValue: 0.0001,
        effectSize: 1.0,
        confidenceInterval: [7300, 7550],
      }],
      evidence: [perfChangeOn('js/loader.js', 'bootstrapTotal')],
      metricSchemas: {},
    });
    const mc = result.metrics.bootstrapTotal;
    expect(mc.likelyCause).not.toBeNull();
    expect(mc.likelyCause!.confidence).toBe('direct');
    expect(mc.likelyCause!.causeEvidence!.file).toBe('js/loader.js');
    expect(mc.likelyCause!.causeEvidence!.direction).toBe('added');
  });

  it('still refuses an off-seam file for a startup metric (no false positive)', () => {
    const result = correlate({
      regression: [slower('bootstrapTotal')],
      evidence: [perfChangeOn('js/artwork.js', 'bootstrapTotal')],
      metricSchemas: {},
    });
    expect(result.metrics.bootstrapTotal.likelyCause).toBeNull();
    expect(result.metrics.bootstrapTotal.evidence[0].relevance).toBe('weak');
  });

  it('still refuses an off-seam file for an interpreter metric (no false positive)', () => {
    const result = correlate({
      regression: [slower('executionTime')],
      evidence: [perfChangeOn('js/SaveInterface.js', 'executionTime')],
      metricSchemas: {},
    });
    expect(result.metrics.executionTime.likelyCause).toBeNull();
  });

  it('projectLoadTime is attributable to js/SaveInterface.js, which owns project loading', () => {
    const result = correlate({
      regression: [slower('projectLoadTime')],
      evidence: [perfChangeOn('js/SaveInterface.js', 'projectLoadTime')],
      metricSchemas: {},
    });
    expect(result.metrics.projectLoadTime.likelyCause).not.toBeNull();
  });
});

describe('focusCorrelation', () => {
  // Two regressions sharing one git-diff item that touches neither seam, so both
  // stay unexplained while still carrying the evidence the engine read.
  const full = (): ReturnType<typeof correlate> =>
    correlate({
      regression: [
        { metric: 'bootstrapTotal', baselineMedian: 5500, currentMedian: 7420, deltaPercent: 34.9, pValue: 0.001, effectSize: 1, confidenceInterval: [7300, 7550] },
        { metric: 'executionTime', baselineMedian: 20113, currentMedian: 25100, deltaPercent: 24.8, pValue: 0.001, effectSize: 1, confidenceInterval: [24000, 26000] },
      ],
      evidence: [
        makeEvidence({
          id: 'git-1', type: 'git-diff', metricName: 'bootstrapTotal',
          details: {
            changes: [{ file: 'js/artwork.js', status: 'modified', insertions: 1, deletions: 0 }],
            perfSensitive: [{ file: 'js/artwork.js', line: 4, description: 'Added DOM work (added)', direction: 'added' }],
          },
          highlights: [
            { label: 'Perf-sensitive change', value: 'js/artwork.js:4: Added DOM work (added)', severity: 'warning' },
          ],
          summary: 'Git diff changes js/artwork.js',
        }),
      ],
      metricSchemas: {},
    });

  it('keeps the metric\'s real evidence instead of an empty stub', () => {
    const focused = focusCorrelation(full(), 'bootstrapTotal')!;
    expect(focused).not.toBeNull();
    expect(Object.keys(focused.metrics)).toEqual(['bootstrapTotal']);
    // Unexplained, but the diff body is still there for the model to read.
    expect(focused.metrics.bootstrapTotal.likelyCause).toBeNull();
    expect(focused.metrics.bootstrapTotal.evidence.length).toBe(1);
    expect(focused.metrics.bootstrapTotal.evidence[0].id).toBe('git-1');
    expect(focused.summary).toEqual({ totalRegressions: 1, metricsWithCause: 0, metricsInconclusive: 1 });
  });

  it('narrows to one metric so an explanation cannot borrow another attribution', () => {
    const focused = focusCorrelation(full(), 'executionTime')!;
    expect(Object.keys(focused.metrics)).toEqual(['executionTime']);
    expect(focused.metrics.bootstrapTotal).toBeUndefined();
    expect(focused.metrics.executionTime.likelyCause).toBeNull();
  });

  it('matches the metric case-insensitively', () => {
    expect(focusCorrelation(full(), 'bootstraptotal')).not.toBeNull();
  });

  it('returns null for a metric correlate never saw (warnings)', () => {
    expect(focusCorrelation(full(), 'initTotal')).toBeNull();
  });

  it('reports a cause in the summary when the focused metric has one', () => {
    const result = correlate({
      regression: [{ metric: 'bootstrapTotal', baselineMedian: 5500, currentMedian: 7420, deltaPercent: 34.9, pValue: 0.001, effectSize: 1, confidenceInterval: [7300, 7550] }],
      evidence: [
        makeEvidence({
          id: 'git-1', type: 'git-diff', metricName: 'bootstrapTotal',
          details: {
            changes: [{ file: 'js/loader.js', status: 'modified', insertions: 1, deletions: 0 }],
            perfSensitive: [{ file: 'js/loader.js', line: 10, description: 'Added scheduling/deferral (setTimeout 2000ms)', direction: 'added' }],
          },
          highlights: [
            { label: 'Perf-sensitive change', value: 'js/loader.js:10: Added scheduling/deferral (setTimeout 2000ms) (added)', severity: 'warning' },
          ],
        }),
      ],
      metricSchemas: {},
    });
    const focused = focusCorrelation(result, 'bootstrapTotal')!;
    expect(focused.metrics.bootstrapTotal.likelyCause).not.toBeNull();
    expect(focused.summary).toEqual({ totalRegressions: 1, metricsWithCause: 1, metricsInconclusive: 0 });
  });

  it('keeps a cross-metric cause that names this metric and drops the ones that do not', () => {
    // bootstrapTotal and initTotal are both explained by the same js/loader.js
    // change, so correlate() merges them into one cross-metric cause.
    const result = correlate({
      regression: [
        { metric: 'bootstrapTotal', baselineMedian: 5500, currentMedian: 7420, deltaPercent: 34.9, pValue: 0.001, effectSize: 1, confidenceInterval: [7300, 7550] },
        { metric: 'initTotal', baselineMedian: 255, currentMedian: 340, deltaPercent: 33.3, pValue: 0.001, effectSize: 1, confidenceInterval: [330, 350] },
        { metric: 'exportMIDITime', baselineMedian: 1000, currentMedian: 1600, deltaPercent: 60, pValue: 0.001, effectSize: 1, confidenceInterval: [1500, 1700] },
      ],
      evidence: [
        makeEvidence({
          id: 'git-1', type: 'git-diff', metricName: 'bootstrapTotal',
          details: {
            changes: [{ file: 'js/loader.js', status: 'modified', insertions: 1, deletions: 0 }],
            perfSensitive: [{ file: 'js/loader.js', line: 10, description: 'Added scheduling/deferral (setTimeout 2000ms)', direction: 'added' }],
          },
          highlights: [
            { label: 'Perf-sensitive change', value: 'js/loader.js:10: Added scheduling/deferral (setTimeout 2000ms) (added)', severity: 'warning' },
          ],
        }),
      ],
      metricSchemas: {},
    });
    const focused = focusCorrelation(result, 'bootstrapTotal')!;
    expect(focused.crossMetricCauses.length).toBe(1);
    expect(focused.crossMetricCauses[0].affectedMetrics).toEqual(
      expect.arrayContaining(['bootstrapTotal', 'initTotal']),
    );
    expect(focused.crossMetricCauses[0].affectedMetrics).not.toContain('exportMIDITime');
  });
});

describe('attribution stays on the measured code path', () => {
  const regression = {
    metric: 'bootstrapTotal', baselineMedian: 100, currentMedian: 200, deltaPercent: 100,
    pValue: 0.009, effectSize: 1, confidenceInterval: [190, 210] as [number, number],
  };
  const diff = (perf: Array<{ file: string; line: number }>, changed: string[]) => ({
    id: 'g', type: 'git-diff' as const, metricName: 'bootstrapTotal', timestamp: 0, confidence: 1,
    summary: 's',
    highlights: perf.map((p) => ({
      label: 'Perf-sensitive change',
      value: `${p.file}:${p.line}: Added repeated work (added)`,
      severity: 'warning' as const,
    })),
    details: {
      changes: changed.map((file) => ({ file })),
      perfSensitive: perf.map((p) => ({ ...p, direction: 'added' })),
    },
  });

  it('cites the on-path hunk, not whichever hunk came first', () => {
    const ev = diff(
      [{ file: 'js/widgets/tempo.js', line: 10 }, { file: 'js/loader.js', line: 510 }],
      ['js/widgets/tempo.js', 'js/loader.js'],
    );
    const cause = correlate({ regression: [regression], evidence: [ev], metricSchemas: {} })
      .metrics.bootstrapTotal.likelyCause!;
    expect(cause.source).toBe('js/loader.js:510');
    expect(cause.causeEvidence!.file).toBe('js/loader.js');
  });

  it('names no cause when the only perf-sensitive hunk is off the path', () => {
    const ev = diff([{ file: 'js/widgets/tempo.js', line: 10 }], ['js/widgets/tempo.js', 'js/loader.js']);
    const result = correlate({ regression: [regression], evidence: [ev], metricSchemas: {} });
    expect(result.metrics.bootstrapTotal.likelyCause).toBeNull();
  });

  it('does not present correlation as proof', () => {
    const ev = diff([{ file: 'js/loader.js', line: 510 }], ['js/loader.js']);
    const cause = correlate({ regression: [regression], evidence: [ev], metricSchemas: {} })
      .metrics.bootstrapTotal.likelyCause!;
    expect(cause.rationale).toContain('not proof');
  });
});
