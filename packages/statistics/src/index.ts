export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/** Sample standard deviation (n - 1 denominator). */
export function stdDev(values: number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  const variance =
    values.reduce((sum, v) => sum + (v - m) * (v - m), 0) / (values.length - 1);
  return Math.sqrt(variance);
}

/** Median absolute deviation — robust scatter estimate. */
export function mad(values: number[]): number {
  if (values.length === 0) return 0;
  const m = median(values);
  return median(values.map((v) => Math.abs(v - m)));
}

/**
 * Coefficient of variation (sample sd / mean). Undefined (returns Infinity)
 * for zero means so stability tiers fall to 'extreme' instead of dividing by
 * zero.
 */
export function coefficientOfVariation(values: number[]): number {
  const m = mean(values);
  if (m === 0) return Infinity;
  return stdDev(values) / Math.abs(m);
}

/** Jekyll stability tiers, indexed by coefficient of variation. */
export type StabilityTier = "stable" | "moderate" | "high" | "extreme";

export function stabilityTier(cv: number): StabilityTier {
  if (cv < 0.05) return "stable";
  if (cv < 0.15) return "moderate";
  if (cv < 0.3) return "high";
  return "extreme";
}

/** Pooled standard deviation of two independent samples. */
export function pooledStdDev(a: number[], b: number[]): number {
  const variance =
    ((a.length - 1) * stdDev(a) ** 2 + (b.length - 1) * stdDev(b) ** 2) /
    (a.length + b.length - 2);
  return Math.sqrt(Math.max(0, variance));
}

/**
 * Effect size of the median shift in units of pooled scatter. Infinity when
 * both samples are perfectly tight (pooled sd ≈ 0).
 */
export function effectZ(baseline: number[], current: number[]): number {
  const pooled = pooledStdDev(baseline, current);
  if (pooled === 0) return Infinity;
  return Math.abs(median(current) - median(baseline)) / pooled;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(index);
  const hi = Math.ceil(index);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (index - lo) * (sorted[hi] - sorted[lo]);
}

function erf(x: number): number {
  const sign = x >= 0 ? 1 : -1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const poly =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
      t +
      0.254829592) *
    t;
  return sign * (1 - poly * Math.exp(-a * a));
}

function normalCDF(x: number): number {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

/** Small deterministic PRNG so the same samples always give the same interval. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function bootstrapCI(
  values: number[],
  nResamples = 1000,
  ciLevel = 0.95,
): [number, number] {
  if (values.length < 2) {
    const m = values.length === 1 ? values[0] : 0;
    return [m, m];
  }
  const random = seededRandom(values.length * 2654435761);
  const medians: number[] = [];
  for (let i = 0; i < nResamples; i++) {
    const sample: number[] = [];
    for (let j = 0; j < values.length; j++) {
      sample.push(values[Math.floor(random() * values.length)]);
    }
    medians.push(median(sample));
  }
  medians.sort((a, b) => a - b);
  const alpha = 1 - ciLevel;
  const lo = Math.floor((alpha / 2) * nResamples);
  const hi = Math.ceil((1 - alpha / 2) * nResamples);
  return [medians[Math.max(0, lo)], medians[Math.min(nResamples - 1, hi - 1)]];
}

/** Ranks with ties given their average rank, in the input's order. */
function midRanks(values: number[]): number[] {
  const order = values.map((_, i) => i).sort((a, b) => values[a] - values[b]);
  const ranks = new Array<number>(values.length);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j < order.length && values[order[j]] === values[order[i]]) j++;
    for (let k = i; k < j; k++) ranks[order[k]] = (i + 1 + j) / 2;
    i = j;
  }
  return ranks;
}

/** Above this many rank assignments the normal approximation is used instead. */
const MAX_EXACT_ASSIGNMENTS = 200000;

function choose(n: number, k: number): number {
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

/**
 * Two-sided Mann-Whitney U p-value. Exact (full permutation of the observed
 * ranks, so ties are handled) for the small samples benchmarks produce; the
 * tie- and continuity-corrected normal approximation beyond that.
 */
export function mannWhitneyU(baseline: number[], current: number[]): number {
  const n1 = baseline.length;
  const n2 = current.length;
  if (n1 === 0 || n2 === 0) return 1;
  const ranks = midRanks([...baseline, ...current]);
  const n = n1 + n2;
  const expected = (n1 * (n + 1)) / 2;
  let observed = 0;
  for (let i = 0; i < n1; i++) observed += ranks[i];
  const distance = Math.abs(observed - expected) - 1e-9;

  if (choose(n, n1) <= MAX_EXACT_ASSIGNMENTS) {
    let total = 0;
    let extreme = 0;
    const walk = (start: number, taken: number, sum: number): void => {
      if (taken === n1) {
        total++;
        if (Math.abs(sum - expected) >= distance) extreme++;
        return;
      }
      for (let i = start; i <= n - (n1 - taken); i++) {
        walk(i + 1, taken + 1, sum + ranks[i]);
      }
    };
    walk(0, 0, 0);
    return extreme / total;
  }

  const rankMean = (n + 1) / 2;
  const spread = ranks.reduce((a, r) => a + (r - rankMean) ** 2, 0);
  const sigma = Math.sqrt((n1 * n2 * spread) / (n * (n - 1)));
  if (sigma === 0) return 1;
  const z = Math.max(0, Math.abs(observed - expected) - 0.5) / sigma;
  return 2 * (1 - normalCDF(z));
}

export interface PairedTest {
  /** Two-sided exact Wilcoxon signed-rank p-value. */
  pValue: number;
  /** Matched-pairs rank-biserial correlation, -1..1; positive = current larger. */
  effect: number;
}

/**
 * Wilcoxon signed-rank test on per-pair differences. Pairs are runs taken back
 * to back, so drift in the host's speed cancels inside each pair instead of
 * swamping the comparison.
 */
export function signedRankTest(baseline: number[], current: number[]): PairedTest {
  const diffs = baseline
    .slice(0, current.length)
    .map((b, i) => current[i] - b)
    .filter((d) => d !== 0);
  const n = diffs.length;
  if (n === 0) return { pValue: 1, effect: 0 };
  const ranks = midRanks(diffs.map(Math.abs));
  const total = ranks.reduce((a, b) => a + b, 0);
  const positive = ranks.reduce((a, r, i) => a + (diffs[i] > 0 ? r : 0), 0);
  const distance = Math.abs(positive - total / 2) - 1e-9;
  const effect = (2 * positive - total) / total;

  if (n <= 18) {
    let extreme = 0;
    for (let mask = 0; mask < 1 << n; mask++) {
      let sum = 0;
      for (let i = 0; i < n; i++) if (mask & (1 << i)) sum += ranks[i];
      if (Math.abs(sum - total / 2) >= distance) extreme++;
    }
    return { pValue: extreme / (1 << n), effect };
  }
  const sigma = Math.sqrt(ranks.reduce((a, r) => a + r * r, 0) / 4);
  const z = Math.max(0, Math.abs(positive - total / 2) - 0.5) / sigma;
  return { pValue: 2 * (1 - normalCDF(z)), effect };
}

export function cliffsDelta(baseline: number[], current: number[]): number {
  if (baseline.length === 0 || current.length === 0) return 0;
  let greater = 0;
  let less = 0;
  for (const b of baseline) {
    for (const c of current) {
      if (c > b) greater++;
      if (c < b) less++;
    }
  }
  return (greater - less) / (baseline.length * current.length);
}

export interface ExactClassification {
  /** True when |currentMedian - baselineMedian| exceeds the tolerance. */
  changed: boolean;
  absDelta: number;
  baselineMedian: number;
  currentMedian: number;
  tolerance: number;
}

/**
 * Verdict for a fingerprint metric. Equality check, not a signed delta: any
 * deviation in either direction means the optimized code path moved.
 */
export function classifyExact(
  baseline: number[],
  current: number[],
  tolerance: number,
): ExactClassification {
  const baselineMedian = median(baseline);
  const currentMedian = median(current);
  const absDelta = currentMedian - baselineMedian;
  return {
    changed: Math.abs(absDelta) > tolerance,
    absDelta,
    baselineMedian,
    currentMedian,
    tolerance,
  };
}

export interface ClassificationResult {
  status: "pass" | "warning" | "regression";
  deltaPercent: number;
  pValue: number | null;
  effectSize: number | null;
  confidenceInterval: [number, number] | null;
  details: string;
}

/** Minimum number of runs per group before a statistical verdict is computed. */
export const MIN_RUNS = 5;
/** Paired comparisons need one more: 5 pairs cannot reach p < 0.05 (min 0.0625). */
export const MIN_PAIRS = 6;
/** Minimum |Cliff's delta| an effect must reach to be considered meaningful. */
export const EFFECT_SIZE_THRESHOLD = 0.147;
/** Maximum p-value accepted as "statistically significant" (two-sided). */
export const P_VALUE_THRESHOLD = 0.05;
/**
 * Default absolute noise floor (in metric units) for the zero-baseline rule.
 *
 * Relative deltas are meaningless when both medians sit below measurement
 * precision (e.g. cumulativeDrift values around 1e-13, all-zero queue/memory
 * counters): complete separation of two noise distributions then yields
 * p<0.05, |d|=1 and an absurd percent delta (+200% on 0.0 vs 0.0), which
 * previously posted as REGRESSION on no-change PRs. Callers may override
 * per metric via thresholds.absEpsilon.
 */
export const DEFAULT_ABS_EPSILON = 1e-9;

export interface ClassificationThresholds {
  warning: number;
  fail: number;
  absEpsilon?: number;
  maxStatus?: "pass" | "warning";
  /** Changes smaller than this, in the metric's own unit, are not reported. */
  minAbsDelta?: number;
  /** A significant change of at least this percentage ignores a "warning" cap. */
  severe?: number;
}

/**
 * Three-state view of {@link classifyChange}. Below MIN_RUNS there is nothing to
 * test, so it falls back to comparing the percentage against the thresholds.
 */
export function classifyRegression(
  baseline: number[],
  current: number[],
  thresholds: ClassificationThresholds,
): ClassificationResult {
  const c = classifyChange(baseline, current, thresholds);
  const delta =
    c.deltaPercent ?? percentChange(c.baselineMedian, c.currentMedian);
  let status: "pass" | "warning" | "regression" =
    c.status === "regression" || c.status === "warning" ? c.status : "pass";
  let details = c.details;
  if (c.status === "inconclusive") {
    status =
      delta >= thresholds.fail
        ? "regression"
        : delta >= thresholds.warning
          ? "warning"
          : "pass";
    details = `delta=${delta.toFixed(1)}% (delta-only: too few runs for a test)`;
    if (thresholds.maxStatus === "pass") status = "pass";
    else if (thresholds.maxStatus === "warning" && status === "regression")
      status = "warning";
  }
  return {
    status,
    deltaPercent: delta,
    pValue: c.pValue,
    effectSize: c.effectSize,
    confidenceInterval: c.confidenceInterval,
    details,
  };
}

/** Percentage change against |baseline|; a move off exactly zero reads as ±100%. */
export function percentChange(baseline: number, current: number): number {
  if (baseline === 0) return current > 0 ? 100 : current < 0 ? -100 : 0;
  return ((current - baseline) / Math.abs(baseline)) * 100;
}

/** Six-state classification used by the PR report (superset of classifyRegression). */
export type ChangeStatus =
  | "pass"
  | "warning"
  | "regression"
  | "improvement"
  | "likely-noise"
  | "inconclusive";

export interface ChangeClassification {
  status: ChangeStatus;
  /** Null when the percentage is meaningless (near-zero baseline / noise floor). */
  deltaPercent: number | null;
  absDelta: number;
  pValue: number | null;
  effectSize: number | null;
  effectZ: number | null;
  confidenceInterval: [number, number] | null;
  baselineMedian: number;
  currentMedian: number;
  baselineCV: number | null;
  stabilityTier: StabilityTier | null;
  /** null when the baseline carries no environment fingerprint (legacy v1). */
  envMatched: boolean | null;
  baselineAgeDays: number | null;
  details: string;
}

export interface ChangeOptions {
  /** CV of the baseline distribution (read from baseline v2 stats when available). */
  baselineCV?: number | null;
  /** Whether the current run env matches the baseline env; null when unknown. */
  envMatched?: boolean | null;
  /** Baseline age in days when generated; null when unknown (legacy v1). */
  baselineAgeDays?: number | null;
  /** Maximum baseline age (days) at which improvements are trusted. */
  maxFreshDays?: number;
  /** Minimum |effectZ| (median shift in pooled-σ units) to trust an improvement. */
  minEffectZ?: number;
  /** baseline[i] and current[i] were measured back to back. */
  paired?: boolean;
}

/**
 * Full six-state classifier used by the PR report.
 *
 * - Regressions/warnings reuse the exact `classifyRegression` contract
 *   (delta thresholds + Mann-Whitney p < 0.05 + |Cliff's δ| ≥ 0.147), and are
 *   never demoted by environment/staleness — those are reported as caveats.
 * - Improvements (negative delta) demand strictly more evidence: |delta| past
 *   the fail threshold, statistical significance, a ≥2σ pooled effect, a fresh
 *   baseline (≤ maxFreshDays), a matching environment fingerprint, and a
 *   non-extreme baseline CV (or ≥3σ when CV is extreme). Any failed gate lands
 *   in 'likely-noise' instead of green.
 * - Fewer than `MIN_RUNS` samples per group → 'inconclusive' (no verdict).
 */
export function classifyChange(
  baseline: number[],
  current: number[],
  thresholds: ClassificationThresholds,
  opts?: ChangeOptions,
): ChangeClassification {
  const maxFreshDays = opts?.maxFreshDays ?? 30;
  const minEffectZ = opts?.minEffectZ ?? 2;

  const common = {
    baselineMedian: median(baseline),
    currentMedian: median(current),
    baselineCV:
      opts?.baselineCV !== undefined
        ? opts.baselineCV
        : coefficientOfVariation(baseline),
    envMatched: opts?.envMatched !== undefined ? opts.envMatched : null,
    baselineAgeDays:
      opts?.baselineAgeDays !== undefined ? opts.baselineAgeDays : null,
  };
  const stability =
    common.baselineCV === null || !isFinite(common.baselineCV)
      ? null
      : stabilityTier(common.baselineCV);

  if (baseline.length === 0 || current.length === 0) {
    return {
      ...common,
      status: "inconclusive",
      deltaPercent: null,
      absDelta: 0,
      pValue: null,
      effectSize: null,
      effectZ: null,
      confidenceInterval: null,
      stabilityTier: stability,
      details: "no samples in baseline or current group",
    };
  }

  const absEpsilon = thresholds.absEpsilon ?? DEFAULT_ABS_EPSILON;
  const paired = opts?.paired === true && baseline.length === current.length;
  // Paired runs are summarised pair by pair, so a host that sped up or slowed
  // down halfway through does not look like a change in the code.
  const absDelta = paired
    ? median(current.map((c, i) => c - baseline[i]))
    : common.currentMedian - common.baselineMedian;
  const rawDelta =
    paired && baseline.every((b) => Math.abs(b) >= absEpsilon)
      ? median(current.map((c, i) => percentChange(baseline[i], c)))
      : percentChange(common.baselineMedian, common.currentMedian);
  // A percentage is meaningless when the baseline sits at the measurement
  // noise floor (drift/lag residue, zeroed memory metrics), so the report
  // shows "—" instead of a fabricated number like "-6.6%." The classification
  // itself still uses `rawDelta` so a real 0 → large jump keeps regressing.
  const pctNull = Math.abs(common.baselineMedian) < absEpsilon;

  const needed = paired ? MIN_PAIRS : MIN_RUNS;
  const enoughData = baseline.length >= needed && current.length >= needed;

  if (!enoughData) {
    return {
      ...common,
      status: "inconclusive",
      deltaPercent: pctNull ? null : rawDelta,
      absDelta,
      pValue: null,
      effectSize: null,
      effectZ: null,
      confidenceInterval: null,
      stabilityTier: stability,
      details: `${baseline.length}/${needed} baseline and ${current.length}/${needed} current valid runs; no verdict (needs ${needed}+ each)`,
    };
  }

  // Noise floor: the median shift itself is below measurement precision at any
  // baseline scale (identical runs, drift residue) — treat the percentage as
  // meaningless (null) and the result as pass.
  if (Math.abs(absDelta) < absEpsilon) {
    return {
      ...common,
      status: "pass",
      deltaPercent: null,
      absDelta,
      pValue: null,
      effectSize: null,
      effectZ: null,
      confidenceInterval: null,
      stabilityTier: stability,
      details: `median shift |delta|=${absDelta} below noise floor epsilon=${absEpsilon}; percentage set to null`,
    };
  }

  const pair = paired ? signedRankTest(baseline, current) : null;
  const pValue = pair ? pair.pValue : mannWhitneyU(baseline, current);
  const effectSize = Math.abs(pair ? pair.effect : cliffsDelta(baseline, current));
  const confidenceInterval = bootstrapCI(current, 1000, 0.95);
  const diffSd = paired ? stdDev(current.map((c, i) => c - baseline[i])) : 0;
  const z = !paired
    ? effectZ(baseline, current)
    : diffSd === 0
      ? Infinity
      : Math.abs(absDelta) / diffSd;
  const significant =
    pValue < P_VALUE_THRESHOLD && effectSize >= EFFECT_SIZE_THRESHOLD;
  const failPct = thresholds.fail;
  const warnPct = thresholds.warning;

  let status: ChangeStatus;
  let details: string;

  if (
    thresholds.minAbsDelta !== undefined &&
    Math.abs(absDelta) < thresholds.minAbsDelta
  ) {
    status = "pass";
    details = `|delta|=${Math.abs(absDelta).toFixed(1)} is below the ${thresholds.minAbsDelta} floor for this metric`;
  } else if (absDelta >= 0) {
    const big = rawDelta >= failPct;
    const stats = `p=${pValue.toFixed(4)}, d=${effectSize.toFixed(2)}`;
    if (big && significant) {
      status = "regression";
      details = `delta=${rawDelta.toFixed(1)}% >= fail ${failPct}%, ${stats} (significant)`;
    } else if (big) {
      status = "warning";
      details = `delta=${rawDelta.toFixed(1)}% >= fail ${failPct}% but not significant (${stats})`;
    } else if (rawDelta >= warnPct && significant) {
      status = "warning";
      details = `delta=${rawDelta.toFixed(1)}% >= warning ${warnPct}% (${stats})`;
    } else if (rawDelta >= warnPct) {
      status = "likely-noise";
      details = `delta=${rawDelta.toFixed(1)}% >= warning ${warnPct}% but not significant (${stats})`;
    } else {
      status = "pass";
      details = `delta=${rawDelta.toFixed(1)}% within thresholds`;
    }
    if (
      status !== "pass" &&
      stability === "extreme" &&
      common.baselineCV !== null
    ) {
      details += `; baseline CV ${(common.baselineCV * 100).toFixed(1)}% is extreme — treat as suspect`;
    }
  } else {
    // Improvement direction: every gate below must pass or the result is noise.
    const magnitudeReachedFail = -rawDelta >= failPct;
    const fresh =
      common.baselineAgeDays !== null && common.baselineAgeDays <= maxFreshDays;
    const envTrusted = common.envMatched === true;
    const stableEnough = stability !== "extreme" || z >= 3;
    const effectTrusted = z >= minEffectZ;

    if (
      magnitudeReachedFail &&
      significant &&
      fresh &&
      envTrusted &&
      stableEnough &&
      effectTrusted
    ) {
      status = "improvement";
      details =
        `statistically supported improvement: delta=${rawDelta.toFixed(1)}%, p=${pValue.toFixed(4)}, ` +
        `d=${effectSize.toFixed(2)}, effectZ=${z.toFixed(1)} (≥${minEffectZ}), ` +
        `baseline CV=${common.baselineCV !== null ? (common.baselineCV * 100).toFixed(1) + "%" : "n/a"}`;
    } else if (-rawDelta >= warnPct) {
      status = "likely-noise";
      details = `delta=${rawDelta.toFixed(1)}% is a likely-noise change from a ${common.baselineAgeDays !== null ? common.baselineAgeDays + " day old" : "unknown-age"} baseline`;
      const failures: string[] = [];
      if (!magnitudeReachedFail)
        failures.push(
          `|delta| ${Math.abs(rawDelta).toFixed(1)}% < fail ${failPct}%`,
        );
      if (!significant) failures.push("not statistically significant");
      if (!fresh) failures.push("baseline stale or unknown age");
      if (!envTrusted)
        failures.push("environment fingerprint unknown or mismatched");
      if (!stableEnough)
        failures.push("baseline CV extreme without ≥3σ effect");
      if (!effectTrusted)
        failures.push(`effectZ=${z.toFixed(1)} < ${minEffectZ}`);
      details += failures.length
        ? ` — not certified as improvement: ${failures.join("; ")}`
        : "";
    } else {
      status = "pass";
      details = `delta=${rawDelta.toFixed(1)}% within thresholds (improvement side)`;
    }
  }

  const base: ChangeClassification = {
    ...common,
    status,
    deltaPercent: pctNull ? null : rawDelta,
    absDelta,
    pValue,
    effectSize,
    effectZ: z,
    confidenceInterval,
    stabilityTier: stability,
    details,
  };

  const severe =
    thresholds.severe !== undefined && !pctNull && rawDelta >= thresholds.severe;
  if (
    thresholds.maxStatus === "warning" &&
    status === "regression" &&
    !severe
  ) {
    return {
      ...base,
      status: "warning",
      details: base.details + " [capped at warning by maxStatus]",
    };
  }
  if (
    thresholds.maxStatus === "pass" &&
    (status === "regression" || status === "warning")
  ) {
    return {
      ...base,
      status: "pass",
      details: base.details + " [capped at pass by maxStatus]",
    };
  }
  return base;
}
