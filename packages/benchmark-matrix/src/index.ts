/**
 * Music Blocks Benchmark Matrix — the source of truth for which metrics are
 * approved for each benchmark fixture.
 *
 * This contract drives the presentation/filtering layer only. The benchmark
 * system may continue to collect every metric it needs; nothing here deletes
 * raw data. The report simply refuses to show metric/fixture combinations
 * that are not part of the approved matrix.
 *
 * Changing this file IS how the benchmark contract is changed.
 */

export interface FixtureContract {
  /** Page/fixture key as it appears in benchmark results (PageResult.page). */
  fixture: string;
  /** Human-friendly section heading used in the report. */
  displayName: string;
  /** Metrics approved by the Benchmark Matrix for this fixture. */
  metrics: string[];
  /**
   * Metrics that are still sanity/unverified. They may be shown in the summary
   * but their status reads "Unverified" and they are never treated as genuine
   * performance regressions.
   */
  unverified?: string[];
  /**
   * Warn-only metrics. They are analyzed and shown, but their status is capped
   * at warning: they can never post REGRESSION. Initial rollout for metrics
   * whose CI variance is not yet characterized.
   */
  warnOnly?: string[];
  /**
   * Fingerprint metrics, compared for equality rather than for improvement.
   *
   * These are deterministic counters that stand in for one optimization: the
   * healthy build produces a fixed value, and editing or reverting the optimized
   * code path changes it. That makes a signed-delta comparison the wrong tool in
   * both directions — a percentage says nothing about whether a code path is
   * still wired, and for a counter that must not fall, a drop reads as an
   * improvement.
   *
   * An exact cell reports CHANGED when |current - baseline| exceeds its
   * tolerance, whichever way the value moved.
   */
  exactMetrics?: string[];
  /**
   * Per-cell tolerance for exact metrics, in the metric's own unit. Defaults to
   * 0, which is correct for integer counters that must be bit-identical.
   */
  exactTolerance?: Record<string, number>;
  /**
   * Metrics whose cell must exist in every capture. If an approved-and-required
   * metric is null (or absent) on all runs of its fixture, the run is a failure
   * rather than a silent omission: "no data" must never be reported as "no
   * change" for a metric that exists to prove an optimization is still in place.
   */
  requiredMetrics?: string[];
}

/** Tolerance for an exact cell when the contract does not state one. */
export const DEFAULT_EXACT_TOLERANCE = 0;

export const BENCHMARK_MATRIX: FixtureContract[] = [
  {
    fixture: "index.html",
    displayName: "index.html (bootstrap)",
    metrics: ["bootstrapTotal", "initTotal", "heapAfterBoot"],
    unverified: [],
    warnOnly: [],
  },
  {
    fixture: "RainbowConnection.html",
    displayName: "Rainbow Connection",
    // refreshCanvasCallCount is the direct read on PR #7923: it counts the
    // repaints that get past the _suppressRefresh guard during the load. Timing
    // (projectLoadTime) only sees the side effect.
    // peakHeapDuringExport covers the memory half of PR #7970, which bought a
    // ~23x export speedup and left its memory cost with no cell watching it.
    // The cell reads total heap during the phase (v2 baseline median
    // ~165,000,000 bytes), not the ~1.3 MB -> ~27 MB delta that PR quotes for
    // itself, so the two must not be compared directly. maxDepth is back for
    // the same PR: the fast-run path
    // raises execution depth 1 -> 100, and driver.ts filters unapproved metrics
    // at the collection boundary, so it was not being measured at all.
    //
    // Removed (2026-10): stageUpdateCallCount, stageUpdateTime, stageUpdateMax,
    // cacheRebuildCount, viewportCulledBlocks. None of them is a witness for any
    // merged perf PR on this fixture, and a cell that only ever reports
    // NO_BASELINE or a warn-only delta is a row a reviewer learns to skip. The
    // exact cells that stay are the ones whose value CHANGES when the optimized
    // path is reverted.
    //
    // exportMIDITime and saveAsLilypondTime are restored as timing cells for
    // PR #7970's fast-run export path. They are defence-in-depth: maxDepth
    // (exact, required) is the deterministic witness for that PR, and these two
    // say whether the ~23x is still visible in milliseconds. exportMIDITime now
    // gates like any other timing cell; only saveAsLilypondTime is capped
    // warn-only, because its own spread sits at its threshold.
    // #7970 effect ~23x; run #22 spreads 13.28%/11.49%; 20% cannot hide it
    metrics: [
      "projectLoadTime",
      "saveTime",
      "exportMIDITime",
      "saveAsLilypondTime",
      "refreshCanvasCallCount",
      "peakHeapDuringExport",
      "exportRetainedHeap",
      "maxDepth",
    ],
    unverified: [],
    // #7923 + #7970's witnesses, exact: the healthy build records
    // deterministic values for both, and reverting either PR moves its cell.
    exactMetrics: ["refreshCanvasCallCount", "maxDepth"],
    // exportRetainedHeap is required: peak heap cannot see memory that is kept
    // after an export, and a missing reading must not read as "no leak".
    requiredMetrics: ["refreshCanvasCallCount", "maxDepth", "exportRetainedHeap"],
    // The repaint count moves by one between identical loads (6114/6115), and
    // removing the guard moves it to 39634. 60 is about 1% of the healthy value.
    exactTolerance: { refreshCanvasCallCount: 60 },
    // saveAsLilypondTime alone stays warn-only: its measured spread sits at its
    // own threshold, so a delta there is reported but does not fail the run by
    // itself. exportMIDITime dropped the cap so an export slowdown can fail the
    // run. Every other cell here is either an exact fingerprint or a timing
    // metric with a real threshold. Thresholds and maxSpreadPct are untouched.
    warnOnly: ["saveAsLilypondTime"],
  },
  {
    fixture: "Frere-Jacques.html",
    displayName: "Frère Jacques",
    // Voice-timing only. The interpreter counters that used to sit here
    // (scheduleCount, executionTime, blocksExecuted, maxQueueDepth) are still
    // collected, but they are not part of the regression contract: blocksExecuted
    // is bit-identical run to run on unchanged code, and maxQueueDepth swings
    // 21–25 while doing so, so neither can serve as a reference distribution.
    // A metric that varies under identical conditions cannot detect a change.
    //
    // transportEventRatio / transportEventCount / synthsRetained are event
    // counts, not costs, and they are the only audio-family cells that work on
    // a synthesised clock: neither depends on how accurate the clock is.
    // cumulativeDrift is removed from the contract (2026-10): it collapses to
    // ~1e-9 ms headless and cannot see a regression in either direction.
    metrics: [
      "callbackLatencyMean",
      "callbackLatencyMax",
      "voiceOnsetError",
      "transportEventRatio",
      "transportEventCount",
      "synthsRetained",
    ],
    unverified: [],
    // PR #7703's witnesses. Both count delays that took the Tone.Transport
    // branch instead of the setTimeout fallback, so a revert drives them to 0
    // (ratio) or near 0 (count). Neither is a cost, so neither has a meaningful
    // "better" direction: they are compared for equality. transportEventCount
    // is the numerator the ratio is computed from, so it stays put even if an
    // unrelated scheduler inflates the denominator.
    exactMetrics: [
      "transportEventRatio",
      "transportEventCount",
      "synthsRetained",
    ],
    // The ratio is derived from two counters and is serialized as a float.
    // This epsilon accepts insignificant representation noise, not a change
    // to the ~0.0253 transport share.
    exactTolerance: { transportEventRatio: 0.0001 },
    // Required: these cells exist to prove the seam is still wired, so a null
    // reading is a broken collector, not an unchanged build.
    // synthsRetained is Frere's #7832 guard and is required for the same
    // reason: the healthy value is 0, so a missing or null cell is a broken
    // collector, not an unchanged build. (musical-tree's copy is NOT required
    // -- its baseline read 1 under the old fixed-delay sample, taken before the
    // deferred cleanup could land, so it must be re-read after the next
    // capture; until then it cannot be relied on to detect a revert either way.)
    requiredMetrics: ["transportEventRatio", "transportEventCount", "synthsRetained"],
    // The three timing cells stay warn-only: their CI variance is not yet
    // characterized, so they can warn but must not post a hard REGRESSION.
    // Note that warnOnly does NOT soften a spread breach: validate.ts emits
    // severity 'fail' for spread > maxSpreadPct without consulting
    // isMetricWarnOnly. Measured on the v2 baseline with validate.ts's own
    // formula ((p90 - p10) / median, spreadPercent), all three sit far below
    // their limit on unchanged code -- callbackLatencyMean 0.03% against 5%,
    // callbackLatencyMax 0.47%, voiceOnsetError 4.29% against 10%. The 7.05% /
    // 13.02% figures this comment used to claim were over their limit do not
    // reproduce on that baseline.
    warnOnly: [
      "callbackLatencyMean",
      "callbackLatencyMax",
      "voiceOnsetError",
    ],
  },
  {
    fixture: "musical-tree.html",
    displayName: "musical-tree",
    // maxLogicalDepth was dropped from the contract for the same reason as
    // Frère's interpreter counters: it never produced a usable baseline cell.
    //
    // The repeated-run cells are PR #7848's invariants: a natural completion
    // preserves the drawing (canvasInkCoverage > 0) and N completions do not
    // accumulate ink (canvasInkDrift ~ 0).
    //
    // Removed (2026-10): memoryDelta, retainedHeap, retainedHeapSlope.
    // memoryDelta/retainedHeap are the old two-run endpoint probes and read
    // exactly 0 without --enable-precise-memory-info; retainedHeapSlope is a
    // heap measurement whose CI spread is not characterized, so it could only
    // ever warn. #7848 keeps its two canvas invariants, which are the ones a
    // re-wired cleanup actually moves.
    //
    // Removed (2026-10): maxQueueDepth. It protects none of the seven merged
    // perf PRs, and at a median near 8 its own quantization floor (2 units =
    // 25%) sits above the 20% limit configured for it, so it is the likeliest
    // remaining cell to fail baseline validate on nothing but rounding. The
    // collector still exists and still reports; it is simply not a gate.
    metrics: ["executionTime", "canvasInkCoverage", "canvasInkDrift", "synthsRetained"],
    // #7848's invariants as exact fingerprints: inkCoverage ~constant and
    // inkDrift ~0 on a healthy build, and both collapse to 0 / grow when
    // cleanup is re-wired to clear the drawing.
    exactMetrics: ["canvasInkCoverage", "canvasInkDrift", "synthsRetained"],
    // Canvas coverage/drift are pixel-derived floating point measurements.
    // Counters retain the default exact (zero) tolerance.
    exactTolerance: {
      canvasInkCoverage: 0.0001,
      canvasInkDrift: 0.000001,
    },
    // synthsRetained is NOT required here, and its baseline value must be
    // re-verified after the next capture rather than assumed: it read 1 when
    // this comment was written, which the old fixed-delay sample took before
    // the deferred cleanup could land. Frere is the #7832 guard. The final run
    // now waits on the cleanup latch before sampling, so the next capture is
    // what settles musical-tree's value — until it does, requiring this cell
    // would imply coverage that value cannot prove, while keeping it exact
    // still reports a move in either direction.
    requiredMetrics: ["canvasInkCoverage", "canvasInkDrift"],
    // Memory is gone from this fixture entirely, so there is nothing left to
    // cap: the two remaining timing metrics carry real thresholds.
    warnOnly: [],
  },
  {
    fixture: "ascending-notes-color-spiral.html",
    displayName: "ascending-notes-color-spiral",
    // maxLogicalDepth removed from the contract (see Frère Jacques above).
    metrics: ["executionTime", "blocksExecuted"],
    warnOnly: [],
  },
  {
    fixture: "crabcanon-plot.html",
    displayName: "crabcanon-plot",
    // executionTime, blocksExecuted and maxQueueDepth are collected but not
    // part of the contract: blocksExecuted is deterministic and therefore
    // inert, and maxQueueDepth is not reproducible on this fixture (10,10,8,8,8
    // across five runs of unchanged code).
    //
    // scheduleLagMean/scheduleLagMax were removed from this fixture: at
    // ~1e-11 ms they sit below timer resolution, so they are constant on
    // unchanged code and cannot serve as a reference distribution. Note that
    // being listed in perfsense.config.json is not enough to keep a reading:
    // driver.ts filters plugins through isMetricApproved before setup, so an
    // unapproved metric never runs a collector and never appears in the raw
    // results. It surfaces only as a skippedPluginNames line on the console.
    //
    // The render cells are PR #7738's coverage and PR #7815's cost.
    // viewportCulledBlocks / viewportCulledFraction are the direct state read
    // of the culler; cacheRebuildCount / cacheSkippedCount are the direct read
    // of the off-screen updateCache guard.
    //
    // Removed (2026-10): stageUpdateTime, stageUpdateMax. They are the cost
    // side of #7738 (stage.update 4.807 ms -> 1.972 ms), but their observed
    // CI spread is exactly what failed baseline validate: a per-frame duration
    // distribution on a loaded runner is bimodal, and a bimodal sample is a
    // hard fail rather than a warning. Losing them costs the "is the win still
    // there in milliseconds" reading; the four counters below still fail loudly
    // when the same code is reverted.
    metrics: [
      "cacheRebuildCount",
      "cacheSkippedCount",
      "viewportCulledBlocks",
      "viewportCulledFraction",
      "transportEventRatio",
    ],
    unverified: [],
    // #7738 / #7815 as exact fingerprints: culling state and the skipped
    // cache rebuilds are deterministic on an unchanged build, and each
    // collapses the other way when its PR is reverted. Required: a null
    // reading means the collector broke, not that the state was neutral.
    exactMetrics: [
      "cacheRebuildCount",
      "cacheSkippedCount",
      "viewportCulledBlocks",
      "viewportCulledFraction",
    ],
    // Fraction is maxCulled/blockTotal and therefore subject only to float
    // representation noise; all count fingerprints remain bit-identical.
    exactTolerance: { viewportCulledFraction: 0.0001 },
    requiredMetrics: [
      "cacheRebuildCount",
      "cacheSkippedCount",
      "viewportCulledBlocks",
      "viewportCulledFraction",
    ],
    warnOnly: ["transportEventRatio"],
  },
];

/** Presentation units used to format metric values in the report. */
const METRIC_UNITS: Record<string, string> = {
  bootstrapTotal: "ms",
  initTotal: "ms",
  heapAfterBoot: "MB",
  exportRetainedHeap: "MB",
  projectLoadTime: "ms",
  saveTime: "ms",
  exportMIDITime: "ms",
  saveAsLilypondTime: "ms",
  memoryDelta: "B",
  retainedHeap: "B",
  callbackLatencyMean: "ms",
  callbackLatencyMax: "ms",
  cumulativeDrift: "ms",
  voiceOnsetError: "ms",
  scheduleLagMean: "ms",
  scheduleLagMax: "ms",
  executionTime: "ms",
  maxQueueDepth: "count",
  maxLogicalDepth: "count",
  scheduleCount: "count",
  blocksExecuted: "count",
  maxDepth: "count",
  stageUpdateTime: "ms",
  stageUpdateMax: "ms",
  stageUpdateCallCount: "count",
  cacheRebuildCount: "count",
  viewportCulledBlocks: "count",
  cacheSkippedCount: "count",
  viewportCulledFraction: "ratio",
  refreshCanvasCallCount: "count",
  transportEventRatio: "ratio",
  transportEventCount: "count",
  synthsRetained: "count",
  logoSoundsRetained: "count",
  canvasInkCoverage: "ratio",
  canvasInkDrift: "ratio",
  retainedHeapSlope: "B/run",
  peakHeapDuringExport: "B",
};

/** What a config file may say about which cells exist. */
export interface MatrixConfig {
  /**
   * "musicblocks" for the built-in contract, "none" to accept every configured
   * metric on every page, or your own list of fixture contracts.
   */
  matrix?: "musicblocks" | "none" | FixtureContract[];
  pages?: string[];
  /** Fingerprints on pages no contract lists: compared for equality. */
  exactMetrics?: string[];
  /** Allowed difference per fingerprint on such pages. Default 0. */
  exactTolerance?: Record<string, number>;
}

let activeMatrix: FixtureContract[] = BENCHMARK_MATRIX;
let acceptUnlisted = false;
let unlisted: Pick<FixtureContract, "exactMetrics" | "exactTolerance"> = {};

/**
 * Selects the contract for this process. Without an explicit `matrix`, the
 * built-in Music Blocks contract applies only to Music Blocks pages (the
 * `mbPerf=1` seam). Any other project must not have its metrics dropped just
 * because a page is called index.html.
 */
export function configureMatrix(config?: MatrixConfig | null): void {
  const choice =
    config?.matrix ??
    (!config?.pages || config.pages.some((p) => /[?&]mbPerf=1\b/.test(p))
      ? "musicblocks"
      : "none");
  if (choice !== "musicblocks" && choice !== "none" && !Array.isArray(choice)) {
    throw new Error(
      'config "matrix" must be "musicblocks", "none" or a list of fixture contracts',
    );
  }
  activeMatrix = Array.isArray(choice)
    ? choice.map((c) => ({ ...c, displayName: c.displayName ?? c.fixture }))
    : choice === "musicblocks"
      ? BENCHMARK_MATRIX
      : [];
  acceptUnlisted = choice !== "musicblocks";
  if (config?.exactMetrics !== undefined && !Array.isArray(config.exactMetrics)) {
    throw new Error('config "exactMetrics" must be a list of metric names');
  }
  unlisted = acceptUnlisted
    ? { exactMetrics: config?.exactMetrics, exactTolerance: config?.exactTolerance }
    : {};
}

/** The contracts currently in force. */
export function getMatrix(): FixtureContract[] {
  return activeMatrix;
}

/** Case-insensitive fixture lookup. */
export function getFixtureContract(
  fixture: string,
): FixtureContract | undefined {
  const key = fixture.toLowerCase();
  return activeMatrix.find((c) => c.fixture.toLowerCase() === key);
}

/** True when the fixture is part of the approved Benchmark Matrix. */
export function isKnownFixture(fixture: string): boolean {
  return acceptUnlisted || getFixtureContract(fixture) !== undefined;
}

/** Metrics approved for a fixture (case-insensitive metric name match). */
export function getApprovedMetrics(fixture: string): string[] {
  const contract = getFixtureContract(fixture);
  return contract ? contract.metrics : [];
}

/** True when the metric is part of the approved matrix for the fixture. */
export function isMetricApproved(fixture: string, metric: string): boolean {
  const contract = getFixtureContract(fixture);
  if (!contract) return acceptUnlisted;
  const key = metric.toLowerCase();
  return contract.metrics.some((m) => m.toLowerCase() === key);
}

/** True when the metric is approved but still marked sanity/unverified. */
export function isMetricUnverified(fixture: string, metric: string): boolean {
  const contract = getFixtureContract(fixture);
  if (!contract) return false;
  const key = metric.toLowerCase();
  return (contract.unverified ?? []).some((m) => m.toLowerCase() === key);
}

/**
 * True when the metric is approved but warn-only: analyzed and shown, yet
 * capped at WARNING so it can never post REGRESSION.
 */
export function isMetricWarnOnly(fixture: string, metric: string): boolean {
  const contract = getFixtureContract(fixture);
  if (!contract) return false;
  const key = metric.toLowerCase();
  return (contract.warnOnly ?? []).some((m) => m.toLowerCase() === key);
}

/**
 * True when the metric is a fingerprint: compared for equality, not for
 * improvement. Every metric not listed keeps the historical signed-delta
 * behaviour.
 */
export function isMetricExact(fixture: string, metric: string): boolean {
  const contract = getFixtureContract(fixture) ?? unlisted;
  const key = metric.toLowerCase();
  return (contract.exactMetrics ?? []).some((m) => m.toLowerCase() === key);
}

/**
 * Allowed |current - baseline| for an exact cell before it counts as CHANGED.
 * 0 for integer counters, so only a bit-identical value passes.
 */
export function getExactTolerance(fixture: string, metric: string): number {
  const contract = getFixtureContract(fixture) ?? unlisted;
  const table = contract.exactTolerance ?? {};
  const match = Object.keys(table).find(
    (k) => k.toLowerCase() === metric.toLowerCase(),
  );
  return match !== undefined ? table[match] : DEFAULT_EXACT_TOLERANCE;
}

/**
 * Why a fingerprint cell exists, in plain terms, with no model involved.
 *
 * When an exact cell reads CHANGED the report has to say which merged
 * optimization is now suspect and where it lives. That mapping is a fixed fact
 * about the code, not something to infer at report time, so it is declared here
 * beside the contract and looked up by metric name.
 */
export interface FingerprintExplanation {
  /** The merged perf PR this cell witnesses. */
  pr: number;
  /** One line naming the optimization. */
  optimization: string;
  /** Files and functions on the optimized path. */
  locations: string;
  /** What a change in this cell means for the PR. */
  meaning: string;
}

export const FINGERPRINT_EXPLANATIONS: Record<string, FingerprintExplanation> = {
  transportEventCount: {
    pr: 7703,
    optimization: "Note delays scheduled on Tone.Transport instead of setTimeout",
    locations:
      "js/logo.js runFromBlockNow, delay branch: transport.schedule at " +
      "~1832 (gate begins ~1814 at the TURTLESTEP check)",
    meaning:
      "Fell toward 0 means delays reverted to setTimeout, i.e. audio scheduling now " +
      "drifts against the render loop.",
  },
  transportEventRatio: {
    pr: 7703,
    optimization: "Share of note delays that use Tone.Transport rather than setTimeout",
    locations:
      "js/logo.js runFromBlockNow, delay branch: transport.schedule at " +
      "~1832 (gate begins ~1814 at the TURTLESTEP check)",
    meaning:
      "Fell toward 0 means the transport gate stopped passing. Read as a seam " +
      "liveness signal against the baseline share, not against 1.0: a page " +
      "with no running transport clock also reads 0.",
  },
  synthsRetained: {
    pr: 7832,
    optimization: "Instruments disposed on natural completion",
    locations:
      "js/logo.js _cleanupAfterCompletion (~1238-1301): stopSound per " +
      "instrument (~1259-1265) then disposeAllInstruments (~1292)",
    meaning:
      "Above 0 means instruments survived completion, i.e. cleanup did not run. " +
      "Frere-Jacques is the guard and its baseline is 0. musical-tree's baseline " +
      "must be re-read after the next capture — under the old fixed-delay sample " +
      "it read 1, because the sample was taken before the deferred cleanup landed.",
  },
  canvasInkCoverage: {
    pr: 7848,
    optimization: "Natural completion keeps the drawing instead of clearing the canvas",
    locations:
      "js/logo.js _cleanupAfterCompletion (~1238-1301) never calls Painter " +
      "doClear; the clear lives in doStopTurtles (~1309+) and in " +
      "js/activity.js doClear sites (~815, ~1776) via " +
      "js/turtle-painter.js doClear (~1345)",
    meaning:
      "Toward 0 means the canvas is being cleared at completion, i.e. cleanup was " +
      "re-wired to the visual reset.",
  },
  canvasInkDrift: {
    pr: 7848,
    optimization: "Repeated completions do not accumulate canvas ink",
    locations:
      "js/logo.js _cleanupAfterCompletion (~1238-1301) never calls Painter " +
      "doClear; the clear lives in doStopTurtles (~1309+) and in " +
      "js/activity.js doClear sites (~815, ~1776) via " +
      "js/turtle-painter.js doClear (~1345)",
    meaning:
      "Above baseline means each completion is adding ink, i.e. drawing is " +
      "accumulating rather than being preserved.",
  },
  viewportCulledBlocks: {
    pr: 7738,
    optimization: "Off-screen blocks culled from the display list",
    locations: "js/blocks.js _updateViewportCulling (~7125)",
    meaning:
      "0 for the whole pan means culling stopped working, or the pan itself did " +
      "not happen. viewportCulledFraction separates the two cases.",
  },
  viewportCulledFraction: {
    pr: 7738,
    optimization: "Fraction of the workspace hidden by the viewport culler at peak",
    locations: "js/blocks.js _updateViewportCulling (~7125)",
    meaning:
      "Toward 0 means the culler stopped hiding blocks, i.e. the optimization " +
      "was reverted or its viewport test is failing.",
  },
  cacheRebuildCount: {
    pr: 7815,
    optimization: "Off-screen blocks skip the per-block bitmap cache rebuild",
    locations:
      "js/block.js _viewportVisible !== false guards around updateCache " +
      "(~718-719 highlight, ~802-803 unhighlight); " +
      "js/logo.js runFromBlockNow markStageDirty guard (~2046)",
    meaning:
      "Rose above baseline means updateCache is running for off-screen blocks " +
      "again, i.e. the _viewportVisible guard was removed.",
  },
  cacheSkippedCount: {
    pr: 7815,
    optimization: "Count of swept blocks whose cache rebuild was skipped",
    locations:
      "js/block.js _viewportVisible !== false guards around updateCache " +
      "(~718-719 highlight, ~802-803 unhighlight); " +
      "js/logo.js runFromBlockNow markStageDirty guard (~2046)",
    meaning:
      "Fell toward 0 means off-screen blocks are rebuilding their caches again, " +
      "i.e. the #7815 guard was reverted.",
  },
  refreshCanvasCallCount: {
    pr: 7923,
    optimization: "refreshCanvas() suppressed during project load",
    locations:
      "js/activity.js refreshCanvas guard: `if (this._suppressRefresh) return;` " +
      "(~2155, declared ~2152). Set true in js/blocks.js _loadNewBlocksNow " +
      "(~4861); reset false in its error paths (~4987, ~5537, ~5556) and in " +
      "cleanupAfterLoad's finally (~6511), which then calls refreshCanvas()",
    meaning:
      "A several-fold rise means the load is repainting for every block again, " +
      "i.e. the guard was removed (about 6,100 healthy, 39,600 without it).",
  },
  maxDepth: {
    pr: 7970,
    optimization: "Headless export fast-run: yields every 100 transitions",
    locations:
      "js/logo.js runFromBlock export fast path, gated on the " +
      "_exportingNotation getter (~1754-1756), yielding at " +
      "_EXPORT_YIELD_AFTER_SYNC_RUNS = 100 (~333) via ~1784-1797",
    meaning:
      "Below 100 means the fast-run yield was reverted, i.e. the export is " +
      "back to one action at a time. Reads null when no execution is observed.",
  },
};

/**
 * Look up the static explanation for a fingerprint cell, if one is declared.
 */
export function getFingerprintExplanation(metric: string): FingerprintExplanation | undefined {
  const match = Object.keys(FINGERPRINT_EXPLANATIONS).find(
    (k) => k.toLowerCase() === metric.toLowerCase(),
  );
  return match !== undefined ? FINGERPRINT_EXPLANATIONS[match] : undefined;
}

/**
 * True when the metric's absence must be treated as a failure rather than a
 * skipped row. Only meaningful for metrics that are also approved.
 */
export function isMetricRequired(fixture: string, metric: string): boolean {
  const contract = getFixtureContract(fixture);
  if (!contract) return false;
  const key = metric.toLowerCase();
  return (contract.requiredMetrics ?? []).some((m) => m.toLowerCase() === key);
}

/**
 * Smallest change worth reporting for a metric, in its own unit, unless the
 * config sets `minAbsDelta`. Each is far below the regressions these cells
 * exist to catch and above what identical code produces between runs.
 */
const NOISE_FLOORS: Record<string, number> = {
  bootstrapTotal: 100,
  initTotal: 20,
  projectLoadTime: 200,
  saveTime: 30,
  exportMIDITime: 50,
  saveAsLilypondTime: 50,
  executionTime: 100,
  callbackLatencyMean: 10,
  callbackLatencyMax: 50,
  voiceOnsetError: 20,
  heapAfterBoot: 2 * 1024 * 1024,
  peakHeapDuringExport: 8 * 1024 * 1024,
  exportRetainedHeap: 1024 * 1024,
};

export function getNoiseFloor(metric: string): number | undefined {
  return NOISE_FLOORS[metric];
}

/** Human-friendly fixture heading (falls back to the raw fixture key). */
export function formatFixtureName(fixture: string): string {
  const contract = getFixtureContract(fixture);
  return contract ? contract.displayName : fixture;
}

/** Unit used to format a metric value (defaults to ms). */
export function getMetricUnit(metric: string): string {
  return METRIC_UNITS[metric] ?? "ms";
}

/** Formats a raw metric value with its unit for the report table. */
export function formatMetricValue(value: number, metric: string): string {
  const unit = getMetricUnit(metric);
  if (unit === "B") return `${value.toFixed(0)} B`;
  // Heap values are captured in bytes but presented in MB.
  if (unit === "MB") return `${(value / 1e6).toFixed(1)} MB`;
  if (unit === "count") return `${value.toFixed(0)}`;
  // Unitless ratios read better as a percentage: a floor like
  // transportEventRatio is 1.0 healthy, and ink coverage is a canvas fraction.
  if (unit === "ratio") return `${(value * 100).toFixed(1)}%`;
  if (unit === "B/run") return `${value.toFixed(0)} B/run`;
  return `${value.toFixed(1)} ms`;
}

/** Formats a delta percentage with sign, e.g. +159.4%. Null (near-zero) renders as '—'. */
export function formatDeltaPercent(deltaPercent: number | null): string {
  if (deltaPercent === null || !isFinite(deltaPercent)) return "—";
  const sign = deltaPercent >= 0 ? "+" : "";
  return `${sign}${deltaPercent.toFixed(1)}%`;
}
