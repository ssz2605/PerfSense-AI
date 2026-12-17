import type { CheckStatus, ContractSummary } from "@perfsense/core";
import type {
  CorrelationResult,
  LikelyCause,
} from "@perfsense/correlation-engine";
import {
  getMatrix,
  formatDeltaPercent,
  formatFixtureName,
  formatMetricValue,
  isMetricApproved,
  isMetricUnverified,
  isKnownFixture,
} from "@perfsense/benchmark-matrix";

export interface CheckResultEntry {
  page: string;
  metric: string;
  status: CheckStatus;
  /** Null when the change is at the noise floor / missing baseline. */
  deltaPercent: number | null;
  absDelta: number | null;
  baselineMedian: number | null;
  currentMedian: number | null;
  failThreshold: number;
  pValue: number | null;
  effectSize: number | null;
  effectZ: number | null;
  confidenceInterval: [number, number] | null;
  baselineCV: number | null;
  stabilityTier: string | null;
  envMatched: boolean | null;
  baselineAgeDays: number | null;
  /** Deterministic explanation for likely-noise / inconclusive results. */
  note: string | null;
  /**
   * False when the baseline cannot be shown to have measured this run the same
   * way (no harness revision, or no environment fingerprint). Absent means
   * certified, so producers predating the field keep their existing meaning.
   */
  comparisonCertified?: boolean;
}

/** One field of the baseline-vs-current environment fingerprint. */
export interface EnvironmentFieldComparison {
  field: string;
  baseline: string | null;
  current: string | null;
}

export interface BaselineMeta {
  envMatched: boolean | null;
  ageDays: number | null;
  stale: boolean;
  hasEnv: boolean;
  /**
   * Per-field comparison behind an `envMatched === false` verdict. The
   * fingerprints themselves were never persisted, so without this the report
   * can say "the environment differs" but not which field differed.
   */
  envComparison?: EnvironmentFieldComparison[];
  /** True when both sides recorded the same harness and the baseline has an env fingerprint. */
  comparisonCertified?: boolean;
  /** Why the comparison cannot be certified; empty/absent when it can. */
  uncertifiableReasons?: string[];
  /** Which PerfSense revision produced each side of the comparison. */
  harness?: {
    baselineRef: string | null;
    runRef: string | null;
    state: "match" | "mismatch" | "unknown";
  };
}

export interface CheckResult {
  results: CheckResultEntry[];
  summary: {
    pass: number;
    warning: number;
    regression: number;
    failed: boolean;
    improvement?: number;
    likelyNoise?: number;
    noBaseline?: number;
    inconclusive?: number;
    changed?: number;
    captureNeeded?: boolean;
    /** Only "pass" is success; "incomplete" means something was not compared. */
    outcome?: "pass" | "regression" | "incomplete";
  };
  correlation?: CorrelationResult;
  correlationError?: string;
  contract?: ContractSummary;
  baselineMeta?: BaselineMeta;
}

export interface PRReportOptions {
  /** Pull-request number, e.g. "27". */
  pr?: string;
  /** Caveats about how the run was measured, shown under the header. */
  notes?: string[];
  /** Head commit short/long SHA. */
  head?: string;
  /** Baseline reference, e.g. "origin/master". */
  baselineRef?: string;
  /** Benchmark matrix label shown in the header. */
  matrix?: string;
  /** Optional free-form AI analysis (collapsed section). */
  aiAnalysis?: string;
  /** Per-metric AI explanations, keyed by metric name, shown in each metric's
   *  detail block when the deterministic engine has no likely cause. */
  aiPerMetric?: Record<string, string>;
  /**
   * Why no AI text was produced, recorded by the command that made the
   * request. Rendered verbatim in the banner so a timeout or an HTTP status is
   * not reported as a missing provider or key.
   */
  aiUnavailableReason?: string;
}

/** Professional status words used in the full metrics table (no emojis). */
export function statusWord(status: CheckStatus): string {
  switch (status) {
    case "REGRESSION":
      return "Regression";
    case "WARNING":
      return "Warning";
    case "IMPROVEMENT":
      return "Improvement";
    case "LIKELY_NOISE":
      return "Likely noise";
    case "NO_BASELINE":
      return "No baseline";
    case "INCONCLUSIVE":
      return "Inconclusive";
    case "CHANGED":
      return "Changed";
    default:
      return "No meaningful change";
  }
}

function findCorrelation(
  correlation: CorrelationResult | undefined,
  metric: string,
): {
  metricCorrelation:
    import("@perfsense/correlation-engine").MetricCorrelation | undefined;
  lc: LikelyCause | null;
} {
  if (!correlation) return { metricCorrelation: undefined, lc: null };
  const key =
    Object.keys(correlation.metrics).find(
      (k) => k.toLowerCase() === metric.toLowerCase(),
    ) ?? metric.toLowerCase();
  const metricCorrelation = correlation.metrics[key];
  return { metricCorrelation, lc: metricCorrelation?.likelyCause ?? null };
}

function findCrossMetricCause(
  correlation: CorrelationResult | undefined,
  metric: string,
): import("@perfsense/correlation-engine").CrossMetricCause | undefined {
  return correlation?.crossMetricCauses.find((c) =>
    c.affectedMetrics.some((m) => m.toLowerCase() === metric.toLowerCase()),
  );
}

function formatSource(c: {
  source: string;
  sourceLocation?: { originalFile: string; originalLine: number };
}): string {
  return c.sourceLocation
    ? `${c.sourceLocation.originalFile}:${c.sourceLocation.originalLine}`
    : c.source;
}

function fmtMetricValue(value: number | null, metric: string): string {
  return value === null ? "—" : formatMetricValue(value, metric);
}

/** Renders a fixture's full metric table (used in the collapsible section). */
function fixtureTable(entries: CheckResultEntry[]): string[] {
  const lines: string[] = [];
  lines.push("| Metric | Baseline | Current | Delta | Status |");
  lines.push("|---|---:|---:|---:|---|");
  const fixture = entries[0].page;
  for (const e of entries) {
    const status = isMetricUnverified(fixture, e.metric)
      ? "Unverified"
      : statusWord(e.status) + uncertifiedSuffix(e);
    lines.push(
      `| ${e.metric} | ${fmtMetricValue(e.baselineMedian, e.metric)} | ${fmtMetricValue(e.currentMedian, e.metric)} | ${formatDeltaPercent(e.deltaPercent)} | ${status} |`,
    );
  }
  return lines;
}

/** Cause + AI analysis lines for a regression/warning detail block. */
function causeLines(
  entry: CheckResultEntry,
  correlation: CorrelationResult | undefined,
  aiPerMetric?: Record<string, string>,
): string[] {
  const lines: string[] = [];

  const { lc } = findCorrelation(correlation, entry.metric);
  if (lc) {
    lines.push(`**Likely cause:** \`${formatSource(lc)}\``);
    if (lc.causeEvidence?.function) {
      lines.push(`**Function:** ${lc.causeEvidence.function}`);
    }
    lines.push("");
    lines.push("**AI analysis:** _(generated text, not verified)_");
    lines.push(lc.rationale ?? lc.description);
    lines.push("");
    return lines;
  }

  const cmc = findCrossMetricCause(correlation, entry.metric);
  if (cmc) {
    lines.push(`**Likely cause:** \`${formatSource(cmc)}\``);
    lines.push("");
    lines.push("**AI analysis:** _(generated text, not verified)_");
    lines.push(
      `${cmc.description} This source affects ${cmc.affectedMetrics.join(", ")} and is shared across those metrics.`,
    );
    lines.push("");
    return lines;
  }

  // The deterministic engine found no cause — fall back to the per-metric
  // AI explanation when one was produced, so the block still explains why
  // the metric regressed instead of stopping at "No likely cause."
  const aiText = aiPerMetric ? aiPerMetric[entry.metric] : undefined;
  if (aiText) {
    lines.push("**AI analysis:** _(generated text, not verified)_");
    lines.push(aiText);
    lines.push("");
    return lines;
  }

  lines.push("**Likely cause:** No likely cause identified.");
  lines.push("");
  return lines;
}

interface FixtureView {
  fixture: string;
  displayName: string;
  entries: CheckResultEntry[];
}

/** Groups approved entries per fixture, in Benchmark Matrix order. */
function groupByFixture(result: CheckResult): FixtureView[] {
  const byFixture = new Map<string, CheckResultEntry[]>();
  for (const r of result.results) {
    if (!isKnownFixture(r.page)) continue;
    if (!isMetricApproved(r.page, r.metric)) continue;
    const list = byFixture.get(r.page) ?? [];
    list.push(r);
    byFixture.set(r.page, list);
  }
  const views: FixtureView[] = [];
  const listed = getMatrix().map((c) => c.fixture);
  const order = [...listed, ...[...byFixture.keys()].filter((p) => !listed.includes(p))];
  for (const fixture of order) {
    const entries = byFixture.get(fixture);
    if (entries && entries.length > 0) {
      views.push({ fixture, displayName: formatFixtureName(fixture), entries });
    }
  }
  return views;
}

/** Verified (non-unverified) entries of a fixture. */
function verifiedEntries(view: FixtureView): CheckResultEntry[] {
  return view.entries.filter(
    (e) => !isMetricUnverified(view.fixture, e.metric),
  );
}

interface FixtureSummaryStatus {
  icon: string;
  label: string;
}

function fixtureSummaryStatus(view: FixtureView): FixtureSummaryStatus {
  const verified = verifiedEntries(view);
  if (verified.some((e) => e.status === "REGRESSION"))
    return { icon: "🔴", label: "Regression" };
  if (verified.some((e) => e.status === "CHANGED"))
    return { icon: "🔶", label: "Changed" };
  if (verified.some((e) => e.status === "INCONCLUSIVE" || e.status === "NO_BASELINE"))
    return { icon: "⚠️", label: "Incomplete" };
  if (verified.some((e) => e.status === "WARNING"))
    return { icon: "🟠", label: "Warning" };
  if (verified.some((e) => e.status === "IMPROVEMENT"))
    return { icon: "🟢", label: "Improved" };
  if (verified.some((e) => e.status === "LIKELY_NOISE"))
    return { icon: "🟡", label: "Likely noise" };
  return { icon: "✅", label: "Passed" };
}

const NOISE_STATUSES = new Set<CheckStatus>(["LIKELY_NOISE", "INCONCLUSIVE"]);

/** Detail block heading + numbers + cause/explanation for one notable metric. */
function detailBlock(
  entry: CheckResultEntry,
  correlation: CorrelationResult | undefined,
  icon: string,
  aiPerMetric?: Record<string, string>,
): string[] {
  const lines: string[] = [];
  lines.push(
    `${icon} **${entry.metric}** — ${formatDeltaPercent(entry.deltaPercent)}${uncertifiedSuffix(entry)}`,
  );
  lines.push("");
  lines.push(
    `Baseline: ${fmtMetricValue(entry.baselineMedian, entry.metric)} ` +
      `| Current: ${fmtMetricValue(entry.currentMedian, entry.metric)}`,
  );
  lines.push("");

  if (entry.status === "IMPROVEMENT") {
    // Statistically certified improvement — show the evidence, no cause/AI.
    const evidence = [
      entry.pValue !== null ? `p=${entry.pValue.toFixed(4)}` : null,
      entry.effectSize !== null ? `d=${entry.effectSize.toFixed(2)}` : null,
      entry.effectZ !== null ? `effectZ=${entry.effectZ.toFixed(2)}` : null,
      entry.baselineCV !== null
        ? `baseline CV=${(entry.baselineCV * 100).toFixed(1)}%`
        : null,
    ].filter((x): x is string => x !== null);
    if (evidence.length > 0) {
      lines.push(
        `**Evidence:** ${evidence.join(", ")} — statistically supported improvement.`,
      );
      lines.push("");
    }
    return lines;
  }

  if (entry.status === "CHANGED") {
    // Fingerprint verdict: equality broken in either direction. The note
    // already carries the tolerance comparison; there is no cause to infer.
    lines.push(
      `**Why changed:** ${entry.note ?? "fingerprint value deviated from baseline (either direction)"}`,
    );
    lines.push("");
    return lines;
  }

  if (NOISE_STATUSES.has(entry.status)) {
    lines.push(
      `**Why ${entry.status === "INCONCLUSIVE" ? "inconclusive" : "likely noise"}:** ${entry.note ?? "no deterministic reason recorded"}`,
    );
    lines.push("");
    return lines;
  }

  // Regression or warning — deterministic cause first, then AI.
  lines.push(...causeLines(entry, correlation, aiPerMetric));
  return lines;
}

/**
 * Why this comparison cannot be certified, or an empty list when it can. A
 * baseline that records neither the harness revision nor an environment
 * fingerprint cannot be shown to have measured the same thing the current run
 * did, so a delta may describe a changed measurement definition rather than the
 * code under test.
 */
function uncertifiedReasons(meta: BaselineMeta | undefined): string[] {
  if (!meta) return [];
  if (meta.uncertifiableReasons !== undefined) return meta.uncertifiableReasons;
  // Fall back to the raw fields for producers predating the reasons list.
  const reasons: string[] = [];
  const h = meta.harness;
  if (h?.state === "mismatch")
    reasons.push("the baseline used a different PerfSense revision");
  else if (h?.state === "unknown") {
    reasons.push(
      h.runRef && !h.baselineRef
        ? "the baseline records no PerfSense revision"
        : h.baselineRef && !h.runRef
          ? "this run does not record a PerfSense revision"
          : "neither side records a PerfSense revision",
    );
  }
  if (meta.hasEnv === false)
    reasons.push("the baseline has no environment fingerprint");
  return reasons;
}

/** Statuses that assert something a reader might act on. */
const VERDICT_STATUSES = new Set<CheckStatus>([
  "REGRESSION",
  "WARNING",
  "IMPROVEMENT",
  "LIKELY_NOISE",
  "INCONCLUSIVE",
  "CHANGED",
]);

/** Suffix marking a verdict whose comparison could not be certified. */
function uncertifiedSuffix(entry: CheckResultEntry): string {
  if (entry.comparisonCertified !== false) return "";
  return VERDICT_STATUSES.has(entry.status) ? " · uncertified" : "";
}

/** Baseline freshness/environment banner rendered right under the header. */
function baselineBanner(
  meta: BaselineMeta | undefined,
  aiUnavailableReason: string | null,
): string[] {
  const lines: string[] = [];
  if (!meta) return lines;
  if (meta.harness?.state === "mismatch") {
    // A harness mismatch is not a caveat, it invalidates the comparison: the
    // two sides may collect different metrics and time them differently, so a
    // delta here describes the measuring code rather than the change.
    lines.push(
      `> ⛔ **Baseline was captured with a different PerfSense revision** (baseline ` +
        `\`${meta.harness.baselineRef ?? "unknown"}\`, this run \`${meta.harness.runRef ?? "unknown"}\`). ` +
        "Deltas below describe the two harnesses, not the code — every verdict is withheld. " +
        "Re-capture the baseline on this revision to restore comparison.",
    );
  } else if (
    meta.harness?.state === "unknown" &&
    meta.harness.runRef &&
    !meta.harness.baselineRef
  ) {
    lines.push(
      "> ⚠ Baseline records no PerfSense revision, so it cannot be shown to have measured this " +
        "established. Verdicts below are uncertifiable - informational only, not findings.",
    );
  }
  if (meta.hasEnv === false) {
    lines.push(
      "> ⚠ Baseline has no environment fingerprint (legacy v1), so the verdicts below are " +
        "uncertifiable. Re-capture a v2 baseline on this runner to certify them.",
    );
  }
  if (meta.envMatched === false && meta.hasEnv) {
    // The environment gate only certifies improvements (statistics:
    // envTrusted is consulted in the improvement branch alone). Regression,
    // warning and exact-fingerprint verdicts are issued unchanged, so the
    // banner must not imply they were downgraded.
    lines.push(
      "> ⚠ This run’s environment differs from the baseline. Only **improvement** " +
        "verdicts are withheld — they are shown as “Likely noise” instead of being " +
        "certified. Regression, warning and optimization-fingerprint verdicts are " +
        "unaffected. Re-capture the baseline on this runner to certify improvements.\n" +
        ">\n" +
        "> The per-field comparison behind this banner is in the Environment section below.",
    );
  }
  if (meta.stale && meta.ageDays !== null) {
    lines.push(
      `> ⚠ Baseline is ${meta.ageDays} days old (outside the freshness window). Improvements are ` +
        "demoted to “Likely noise”; refresh the baseline to re-enable improvement verdicts.",
    );
  }
  if (aiUnavailableReason !== null) {
    // Report the real cause the report command recorded. Guessing a
    // configuration problem here is how a timeout ends up reported as
    // "no provider/key configured".
    lines.push(
      `> ⚠ AI analysis unavailable — ${aiUnavailableReason}. ` +
        "Deterministic causes still shown.",
    );
  }
  if (lines.length > 0) lines.push("");
  return lines;
}

/** Per-field baseline-vs-current environment table, shown only on a mismatch. */
function envComparisonSection(meta: BaselineMeta | undefined): string[] {
  if (!meta || meta.envMatched !== false || !meta.envComparison?.length) return [];
  const lines: string[] = [];
  lines.push("## Environment");
  lines.push("");
  lines.push(
    "The two sides do not share an environment fingerprint, so this run cannot " +
      "certify improvements. Field-by-field comparison:",
  );
  lines.push("");
  lines.push("| Field | Baseline | Current |");
  lines.push("|---|---|---|");
  for (const row of meta.envComparison) {
    lines.push(`| ${row.field} | ${row.baseline ?? "—"} | ${row.current ?? "—"} |`);
  }
  lines.push("");
  return lines;
}

/** Contract section: Expected / Collected / Valid / Missing / Skipped / Compared. */
function contractSection(
  contract: ContractSummary | undefined,
  views: FixtureView[],
): string[] {
  const lines: string[] = [];
  lines.push("## Contract");
  lines.push("");
  if (!contract) {
    lines.push("No contract data available.");
    lines.push("");
    return lines;
  }
  lines.push("| | Count |");
  lines.push("|---|---:|");
  lines.push(`| Expected (Benchmark Matrix) | ${contract.expected} |`);
  lines.push(`| Collected in this run | ${contract.collected} |`);
  lines.push(`| Valid (≥5 samples) | ${contract.valid} |`);
  lines.push(`| Missing baseline | ${contract.missing} |`);
  lines.push(`| Skipped | ${contract.skipped} |`);
  lines.push(`| Compared | ${contract.compared} |`);
  lines.push("");

  const notCompared = contract.rows.filter((r) => !r.compared && r.expected);
  if (notCompared.length > 0) {
    lines.push("**Not compared** (metrics that did not produce a verdict):");
    lines.push("");
    for (const row of notCompared) {
      const reason =
        row.skipped === "no baseline"
          ? "⚫ no baseline"
          : row.skipped === "no current samples"
            ? "⚫ no samples collected"
            : row.skipped === "insufficient valid runs"
              ? "⚫ insufficient valid runs"
              : `⚫ ${row.skipped ?? "skipped"}`;
      lines.push(`- \`${row.fixture}\` · \`${row.metric}\` — ${reason}`);
    }
    lines.push("");
  }
  if (views.length > 0 && notCompared.length === 0) {
    lines.push("Every approved metric was compared.");
    lines.push("");
  }
  return lines;
}

export function generatePRComment(
  result: CheckResult,
  options: PRReportOptions = {},
): string {
  const lines: string[] = [];

  lines.push("# PerfSense Performance Report");
  lines.push("");
  if (options.pr) lines.push(`PR: ${options.pr}`);
  if (options.head) lines.push(`Head: ${options.head}`);
  if (options.baselineRef) lines.push(`Baseline: ${options.baselineRef}`);
  if (options.matrix) lines.push(`Matrix: ${options.matrix}`);
  if (options.pr || options.head || options.baselineRef || options.matrix)
    lines.push("");

  const views = groupByFixture(result);

  const verified = views.flatMap((v) => verifiedEntries(v));
  const regressions = verified.filter((e) => e.status === "REGRESSION");
  const warnings = verified.filter((e) => e.status === "WARNING");
  const improvements = verified.filter((e) => e.status === "IMPROVEMENT");
  const likelyNoise = verified.filter((e) => e.status === "LIKELY_NOISE");
  // A CHANGED optimization-fingerprint cell is an equality break: it can set
  // the report exit code on its own, and it is a finding in its own right even
  // though no statistical threshold was crossed. It must never be headlined as
  // "no significant regression".
  const changed = verified.filter((e) => e.status === "CHANGED");

  const hasAI =
    !!options.aiAnalysis ||
    (options.aiPerMetric !== undefined &&
      Object.keys(options.aiPerMetric).length > 0);
  const correlationHasExplanation =
    !!result.correlation &&
    (Object.values(result.correlation.metrics).some((mc) => mc.likelyCause) ||
      result.correlation.crossMetricCauses.length > 0);
  // "AI unavailable" only when there is something to explain and neither the
  // per-metric AI, the top-level AI section, nor a deterministic cause with a
  // rationale was produced — never a silent drop. The reason text comes from
  // the report command, which saw the actual failure; without it say only what
  // is known to be true (nothing was produced), not which configuration was
  // responsible.
  const aiUnavailable =
    (regressions.length > 0 || warnings.length > 0) &&
    !hasAI &&
    !correlationHasExplanation;
  const aiUnavailableReason = aiUnavailable
    ? options.aiUnavailableReason ?? "no explanation was produced for this run"
    : null;

  lines.push(...baselineBanner(result.baselineMeta, aiUnavailableReason));
  for (const note of options.notes ?? []) lines.push(`> ⚠ ${note}`, "");

  // ── Performance Check (overall status + fixture summary) ─────────────
  lines.push("## Performance Check");
  lines.push("");
  const reasons = uncertifiedReasons(result.baselineMeta);
  if (reasons.length > 0) {
    lines.push(
      `> ⚠ **Every verdict in this report is uncertifiable**: ${reasons.join("; ")}. ` +
        "The deltas are real measurements, but they cannot be attributed to this change " +
        "until a baseline captured with the current harness exists. Do not action them as findings.",
    );
    lines.push("");
  }
  const notCompared = result.baselineMeta?.harness?.state === "mismatch";
  const incomplete = result.summary.outcome === "incomplete";
  if (notCompared && regressions.length === 0 && changed.length === 0) {
    lines.push("⛔ Not compared — re-capture the baseline");
  } else if (incomplete && regressions.length === 0 && changed.length === 0) {
    lines.push("⚠️ Incomplete — this is not a pass");
    lines.push("");
    lines.push(
      `${result.summary.inconclusive ?? 0} cell(s) could not be compared and ` +
        `${result.summary.noBaseline ?? 0} have no baseline. ${warnings.length} warning(s).`,
    );
  } else if (regressions.length > 0) {
    lines.push("🔴 Performance regression detected");
    lines.push("");
    lines.push(
      `${regressions.length} regression(s), ${warnings.length} warning(s), ` +
        `${improvements.length} improvement(s), ${likelyNoise.length} likely-noise change(s) across approved metrics.`,
    );
  } else if (changed.length > 0) {
    lines.push(`${changed.length} optimization fingerprint(s) CHANGED`);
    lines.push("");
    lines.push(
      `${changed.length} fingerprint cell(s) no longer match the baseline, ` +
        `${warnings.length} warning(s), ${improvements.length} improvement(s), ` +
        `${likelyNoise.length} likely-noise change(s) — see the fixture rows below.`,
    );
  } else if (warnings.length > 0) {
    lines.push("🟠 No hard regression (warnings present)");
    lines.push("");
    lines.push(
      `${warnings.length} warning(s), ${improvements.length} improvement(s), ` +
        `${likelyNoise.length} likely-noise change(s) — no metric exceeded its regression threshold.`,
    );
  } else {
    lines.push("🟢 No significant regression");
    if (improvements.length > 0 || likelyNoise.length > 0) {
      lines.push("");
      lines.push(
        `${improvements.length} statistically supported improvement(s) and ` +
          `${likelyNoise.length} likely-noise change(s) observed.`,
      );
    }
  }
  lines.push("");

  lines.push("### Fixture summary");
  lines.push("");
  lines.push("| Fixture | Result |");
  lines.push("|---|---|");
  for (const view of views) {
    const s = notCompared
      ? { icon: "⛔", label: "Not compared" }
      : fixtureSummaryStatus(view);
    lines.push(`| ${view.displayName} | ${s.icon} ${s.label} |`);
  }
  if (views.length === 0) {
    lines.push("| (no approved benchmark results) | — |");
  }
  lines.push("");

  // ── Details: notable regressions/warnings/improvements per fixture ────
  lines.push("## Details");
  lines.push("");
  let anyNotable = false;
  for (const view of views) {
    const notable = verifiedEntries(view).filter(
      (e) =>
        e.status === "REGRESSION" ||
        e.status === "WARNING" ||
        e.status === "IMPROVEMENT" ||
        e.status === "LIKELY_NOISE" ||
        e.status === "INCONCLUSIVE",
    );
    if (notable.length === 0) continue;
    anyNotable = true;
    lines.push(`### ${view.displayName}`);
    lines.push("");
    for (const entry of notable) {
      const icon =
        entry.status === "REGRESSION"
          ? "🔴"
          : entry.status === "WARNING"
            ? "🟠"
            : entry.status === "IMPROVEMENT"
              ? "🟢"
              : "🟡";
      lines.push(
        ...detailBlock(entry, result.correlation, icon, options.aiPerMetric),
      );
    }
  }
  if (!anyNotable) {
    lines.push("No regressions or meaningful changes detected.");
    lines.push("");
  }

  // ── Contract (coverage: nothing silently vanishes) ───────────────────
  lines.push(...contractSection(result.contract, views));

  // ── Full approved metrics (open by default) ───────────────────────────
  lines.push("<details open>");
  lines.push("<summary>All approved metrics</summary>");
  lines.push("");
  for (const view of views) {
    lines.push(`### ${view.displayName}`);
    lines.push("");
    lines.push(...fixtureTable(view.entries));
    lines.push("");
  }
  if (views.length === 0) {
    lines.push("No benchmark results match the approved Benchmark Matrix.");
    lines.push("");
  }
  lines.push("</details>");
  lines.push("");

  // ── AI Analysis (when available) ─────────────────────────────────────
  if (options.aiAnalysis && regressions.length > 0) {
    lines.push("<details>");
    lines.push("<summary>AI analysis</summary>");
    lines.push("");
    lines.push(options.aiAnalysis);
    lines.push("");
    lines.push("</details>");
    lines.push("");
  }

  // ── Artifacts ────────────────────────────────────────────────────────
  lines.push("## Artifacts");
  lines.push("");
  lines.push("- Raw runs and `report.json` are in the uploaded `perfsense-report-*` artifact (`compare --out`).");
  lines.push("");

  // ── Footer: which environment field actually differed ───────────────
  lines.push(...envComparisonSection(result.baselineMeta));

  return lines.join("\n");
}
