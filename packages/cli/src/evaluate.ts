/**
 * The one comparison of two sets of measurements. `report`, `check` and
 * `compare` all call it, so a change cannot pass one and fail another.
 *
 * It has three outcomes, and only one of them is success:
 *   pass        every approved cell was compared and none regressed
 *   regression  a REGRESSION or CHANGED cell (exit 1)
 *   incomplete  something could not be compared, so nothing is certified (exit 2)
 */
import type {
  PageResult,
  BaselineData,
  BaselinePage,
  CheckStatus,
  ContractSummary,
  PerfSenseConfig,
  ThresholdLevel,
} from "@perfsense/core";
import { median, classifyChange, classifyExact } from "@perfsense/statistics";
import {
  isKnownFixture,
  isMetricApproved,
  isMetricWarnOnly,
  isMetricExact,
  getExactTolerance,
  isMetricRequired,
  getFixtureContract,
  getFingerprintExplanation,
  getNoiseFloor,
} from "@perfsense/benchmark-matrix";
import type { BaselineMeta, CheckResult, CheckResultEntry } from "@perfsense/reporter-github";
import { buildContract } from "./commands/contract";
import {
  computeEnvironmentFingerprint,
  baselineEnvironment,
  environmentsMatch,
  environmentComparison,
  baselineAgeDays,
  currentHarnessRef,
  harnessComparability,
} from "./commands/env";
import { findRequiredFailures } from "./commands/requiredMetrics";

export const EXIT_PASS = 0;
export const EXIT_REGRESSION = 1;
export const EXIT_INCOMPLETE = 2;

export type Outcome = "pass" | "regression" | "incomplete";

export function exitCodeFor(outcome: Outcome): number {
  return outcome === "pass"
    ? EXIT_PASS
    : outcome === "regression"
      ? EXIT_REGRESSION
      : EXIT_INCOMPLETE;
}

/** A warn-only metric that gets this much worse (3x) is a regression anyway. */
export const SEVERE_PERCENT = 200;

const DEFAULT_THRESHOLDS: Record<string, ThresholdLevel> = {
  TTFB: { warning: 10, fail: 30 },
  FCP: { warning: 5, fail: 10 },
  LCP: { warning: 5, fail: 10 },
};

export function getThreshold(
  metric: string,
  config: PerfSenseConfig | null,
): ThresholdLevel {
  const chosen =
    config?.thresholds?.[metric] ??
    DEFAULT_THRESHOLDS[metric] ?? { warning: 10, fail: 25 };
  const floor = getNoiseFloor(metric);
  return chosen.minAbsDelta === undefined && floor !== undefined
    ? { ...chosen, minAbsDelta: floor }
    : chosen;
}

export function computeDeltaPercent(baseline: number, current: number): number {
  if (baseline === 0) return current > 0 ? 100 : 0;
  return ((current - baseline) / Math.abs(baseline)) * 100;
}

function values(pageResult: PageResult | undefined, metric: string): number[] {
  return (pageResult?.runs ?? [])
    .map((r) => r.metrics[metric])
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
}

function metricNames(runs: PageResult["runs"]): string[] {
  const names = new Set<string>();
  for (const run of runs) for (const key of Object.keys(run.metrics)) names.add(key);
  return Array.from(names);
}

export interface EvaluateOptions {
  config: PerfSenseConfig | null;
  maxFreshDays?: number;
  /**
   * The two sides were measured together by `compare`: same process, same host,
   * runs aligned pair by pair.
   */
  paired?: boolean;
}

export function evaluate(
  baseline: BaselineData,
  current: PageResult[],
  options: EvaluateOptions,
): CheckResult & { outcome: Outcome } {
  const { config, paired = false } = options;
  const maxFreshDays = options.maxFreshDays ?? 30;

  // ── Can these two sides be compared at all? ───────────────────────────
  const currentEnv = computeEnvironmentFingerprint();
  const baselineEnv = baselineEnvironment(baseline);
  const envMatched = paired
    ? true
    : baselineEnv
      ? environmentsMatch(baselineEnv, currentEnv)
      : null;
  const ageDays = paired ? 0 : baselineAgeDays(baseline);
  const stale = ageDays !== null && ageDays > maxFreshDays;
  const baselineRef = baseline.harness?.ref ?? null;
  const runRef = paired ? baselineRef : currentHarnessRef();
  const harnessState = paired ? "match" : harnessComparability(baseline, runRef);
  // Two PerfSense revisions can time the same metric differently, so nothing is
  // asserted across them: not a caveat, a withheld verdict.
  const mismatch = harnessState === "mismatch";

  const uncertifiableReasons: string[] = [];
  if (mismatch) {
    uncertifiableReasons.push(
      `baseline used PerfSense ${baselineRef}, this run used ${runRef}`,
    );
  } else if (harnessState === "unknown") {
    uncertifiableReasons.push(
      baselineRef
        ? "this run does not record a PerfSense revision, so it cannot be shown to match the baseline"
        : "the baseline records no PerfSense revision",
    );
  }
  if (!paired && baselineEnv === null) {
    uncertifiableReasons.push(
      "the baseline has no environment fingerprint (legacy v1 schema)",
    );
  }
  const certified = uncertifiableReasons.length === 0;

  // A time or heap reading from another machine, or from long ago, can still
  // show that something got worse, but it cannot show that nothing did.
  const timingCaveat =
    envMatched === false
      ? "measured on a different environment from the baseline"
      : stale
        ? `baseline is ${ageDays} days old`
        : null;

  const results: CheckResultEntry[] = [];
  let captureNeeded = mismatch;

  const entry = (
    page: string,
    metric: string,
    status: CheckStatus,
    extra: Partial<CheckResultEntry> = {},
  ): CheckResultEntry => ({
    page,
    metric,
    status,
    deltaPercent: null,
    absDelta: null,
    baselineMedian: null,
    currentMedian: null,
    failThreshold: getThreshold(metric, config).fail,
    pValue: null,
    effectSize: null,
    effectZ: null,
    confidenceInterval: null,
    baselineCV: null,
    stabilityTier: null,
    envMatched,
    baselineAgeDays: ageDays,
    note: null,
    ...extra,
  });

  // Every page either side knows about, so a page that vanished stays visible.
  const pageNames = Array.from(
    new Set([...current.map((p) => p.page), ...Object.keys(baseline.pages)]),
  );

  for (const pageName of pageNames) {
    if (!isKnownFixture(pageName)) {
      process.stderr.write(
        `Warning: page "${pageName}" not in Benchmark Matrix, skipping\n`,
      );
      continue;
    }
    const pageResult = current.find((p) => p.page === pageName);
    const baselinePage: BaselinePage | undefined = baseline.pages[pageName];
    const failures = (pageResult?.runs ?? [])
      .map((r) => r.error)
      .filter((e): e is string => !!e);
    const why = failures.length > 0 ? ` (${failures.length} run(s) failed: ${failures[0]})` : "";

    if (!baselinePage) {
      const expected = new Set([
        ...metricNames(pageResult?.runs ?? []).filter((m) => isMetricApproved(pageName, m)),
        ...(getFixtureContract(pageName)?.requiredMetrics ?? []),
      ]);
      for (const metric of expected) {
        const head = values(pageResult, metric);
        results.push(
          entry(pageName, metric, "NO_BASELINE", {
            currentMedian: head.length > 0 ? median(head) : null,
            note: "no baseline value — capture needed",
          }),
        );
        captureNeeded = true;
      }
      continue;
    }

    const names = new Set([
      ...metricNames(pageResult?.runs ?? []),
      ...Object.keys(baselinePage),
    ]);
    for (const metric of names) {
      if (!isMetricApproved(pageName, metric)) {
        process.stderr.write(
          `Warning: ${pageName}/${metric} not approved by Benchmark Matrix, skipping\n`,
        );
        continue;
      }
      const head = values(pageResult, metric);
      const stats = baselinePage[metric];
      if (!stats) {
        results.push(
          entry(pageName, metric, "NO_BASELINE", {
            currentMedian: head.length > 0 ? median(head) : null,
            note: `no baseline captured for this metric${why}`,
          }),
        );
        if (isMetricRequired(pageName, metric)) captureNeeded = true;
        continue;
      }
      const baselineMedian = stats.median;
      if (head.length === 0) {
        // Required cells are reported by the fingerprint check below.
        if (isMetricRequired(pageName, metric)) continue;
        results.push(
          entry(pageName, metric, "INCONCLUSIVE", {
            baselineMedian,
            note: `no measurement in this run${why}`,
          }),
        );
        continue;
      }

      const samples =
        Array.isArray(stats.values) && stats.values.length > 0 ? stats.values : null;
      const currentMedian = median(head);
      const threshold = getThreshold(metric, config);
      const storedCv = (stats as { cv?: unknown }).cv;
      const cv = typeof storedCv === "number" && isFinite(storedCv) ? storedCv : null;
      const shared: Partial<CheckResultEntry> = {
        deltaPercent: computeDeltaPercent(baselineMedian, currentMedian),
        absDelta: currentMedian - baselineMedian,
        baselineMedian,
        currentMedian,
        baselineCV: cv,
      };

      if (mismatch) {
        results.push(
          entry(pageName, metric, "INCONCLUSIVE", {
            ...shared,
            note:
              `baseline was captured with PerfSense ${baselineRef}, this run used ${runRef}; ` +
              "the two sides measure differently, so no verdict is issued",
          }),
        );
        continue;
      }

      if (isMetricExact(pageName, metric)) {
        const tolerance = getExactTolerance(pageName, metric);
        const reference = samples ?? [baselineMedian];
        const spread = Math.max(...reference) - Math.min(...reference);
        const cls = classifyExact(reference, head, tolerance);
        if (cls.changed) {
          const base =
            `exact check: baseline ${baselineMedian} vs current ${currentMedian} ` +
            `(Δ ${cls.absDelta >= 0 ? "+" : ""}${cls.absDelta}, tolerance ${tolerance}) — ` +
            "fingerprint moved, the optimized code path likely changed";
          const explained = getFingerprintExplanation(metric);
          results.push(
            entry(pageName, metric, "CHANGED", {
              ...shared,
              absDelta: cls.absDelta,
              note: explained
                ? `${base}\n      PR #${explained.pr}: ${explained.optimization}\n` +
                  `      path: ${explained.locations}\n      means: ${explained.meaning}`
                : base,
            }),
          );
        } else if (spread > tolerance * 2) {
          results.push(
            entry(pageName, metric, "INCONCLUSIVE", {
              ...shared,
              note: `fingerprint is not stable: the baseline itself varies by ${spread}`,
            }),
          );
        } else {
          results.push(entry(pageName, metric, "PASS", { ...shared, absDelta: cls.absDelta }));
        }
        continue;
      }

      const warnOnly = isMetricWarnOnly(pageName, metric);
      const limits = {
        ...threshold,
        ...(warnOnly ? { maxStatus: "warning" as const, severe: SEVERE_PERCENT } : {}),
      };

      if (!samples) {
        const delta = shared.deltaPercent as number;
        let status: CheckStatus =
          delta >= threshold.fail ? "REGRESSION" : delta >= threshold.warning ? "WARNING" : "PASS";
        if (limits.maxStatus === "warning" && status === "REGRESSION") status = "WARNING";
        if (limits.maxStatus === "pass") status = "PASS";
        results.push(entry(pageName, metric, status, shared));
        continue;
      }

      const cls = classifyChange(samples, head, limits, {
        baselineCV: cv ?? undefined,
        envMatched,
        baselineAgeDays: ageDays,
        maxFreshDays,
        paired,
      });
      let status = cls.status.toUpperCase().replace("-", "_") as CheckStatus;
      let note = ["likely-noise", "inconclusive"].includes(cls.status) ? cls.details : null;
      if (
        timingCaveat &&
        (status === "PASS" || status === "IMPROVEMENT" || status === "LIKELY_NOISE")
      ) {
        status = "INCONCLUSIVE";
        note = `${timingCaveat}, so this cannot certify that nothing got worse`;
      }
      if (status === "INCONCLUSIVE" && failures.length > 0) note = `${note ?? ""}${why}`;
      results.push(
        entry(pageName, metric, status, {
          ...shared,
          deltaPercent: cls.deltaPercent,
          absDelta: cls.absDelta,
          pValue: cls.pValue,
          effectSize: cls.effectSize,
          effectZ: cls.effectZ,
          confidenceInterval: cls.confidenceInterval,
          baselineCV: cls.baselineCV,
          stabilityTier: cls.stabilityTier,
          note,
        }),
      );
    }
  }

  // A required fingerprint with no reading must never pass as "no change". If
  // the baseline could measure it and this run could not, the seam moved;
  // if neither could, the measurement itself is broken.
  for (const failure of findRequiredFailures(current, Object.keys(baseline.pages))) {
    const stats = baseline.pages[failure.fixture]?.[failure.metric];
    const measurable = !!stats || !paired;
    console.error(
      `REQUIRED MISSING (${failure.fixture}/${failure.metric}): ${failure.reason}`,
    );
    const existing = results.findIndex(
      (r) => r.page === failure.fixture && r.metric === failure.metric,
    );
    if (existing >= 0) results.splice(existing, 1);
    results.push(
      entry(failure.fixture, failure.metric, measurable ? "CHANGED" : "INCONCLUSIVE", {
        failThreshold: 0,
        note: `required fingerprint missing: ${failure.reason}`,
      }),
    );
  }

  const uncaptured = results.filter(
    (r) => r.status === "NO_BASELINE" && isMetricRequired(r.page, r.metric),
  );
  if (uncaptured.length > 0) {
    console.error(
      `${uncaptured.length} fingerprint cell(s) have no baseline value — capture needed:`,
    );
    for (const r of uncaptured) console.error(`  ${r.page}/${r.metric}`);
  }

  for (const r of results) r.comparisonCertified = certified;

  const count = (status: CheckStatus) => results.filter((r) => r.status === status).length;
  const regression = count("REGRESSION");
  const changed = count("CHANGED");
  const inconclusive = count("INCONCLUSIVE");
  const noBaseline = count("NO_BASELINE");
  const outcome: Outcome =
    regression + changed > 0
      ? "regression"
      : inconclusive + noBaseline > 0 || captureNeeded || !certified || results.length === 0
        ? "incomplete"
        : "pass";

  const contract: ContractSummary = buildContract(current, baseline);
  const baselineMeta: BaselineMeta = {
    envMatched,
    envComparison:
      paired || baselineEnv === null
        ? undefined
        : environmentComparison(baselineEnv, currentEnv),
    ageDays,
    stale,
    hasEnv: paired || baselineEnv !== null,
    comparisonCertified: certified,
    uncertifiableReasons,
    harness: { baselineRef, runRef, state: harnessState },
  };

  return {
    results,
    summary: {
      pass: count("PASS"),
      warning: count("WARNING"),
      regression,
      improvement: count("IMPROVEMENT"),
      likelyNoise: count("LIKELY_NOISE"),
      noBaseline,
      inconclusive,
      changed,
      failed: outcome !== "pass",
      captureNeeded,
      outcome,
    },
    contract,
    baselineMeta,
    outcome,
  };
}
