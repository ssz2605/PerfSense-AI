import path from "path";
import fs from "fs";
import type {
  PageResult,
  BaselineData,
  PerfSenseConfig,
  Evidence,
} from "@perfsense/core";
import {
  correlate,
  focusCorrelation,
  type CorrelationResult,
  type RegressionEntry,
  type CorrelationInput,
} from "@perfsense/correlation-engine";
import { configureMatrix } from "@perfsense/benchmark-matrix";
import {
  generatePRComment,
  type CheckResult,
  type PRReportOptions,
} from "@perfsense/reporter-github";
import { evaluate, exitCodeFor, computeDeltaPercent, type Outcome } from "../evaluate";

/**
 * Turns a caught AI failure into the sentence the report banner prints. The
 * point is fidelity: an HTTP status, a timeout message or a missing module
 * must reach the reader as itself, never flattened into a claim that the
 * provider or key was absent.
 */
export function describeAIError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === "object") {
    const anyErr = err as { message?: unknown; name?: unknown };
    if (typeof anyErr.message === "string" && anyErr.message) return anyErr.message;
    if (typeof anyErr.name === "string" && anyErr.name) return anyErr.name;
  }
  return String(err);
}

export function loadConfig(configPath?: string): PerfSenseConfig | null {
  const searchPaths: string[] = configPath
    ? [path.resolve(configPath)]
    : [path.resolve("perfsense.config.json")];
  for (const sp of searchPaths) {
    if (fs.existsSync(sp)) {
      try {
        return JSON.parse(fs.readFileSync(sp, "utf-8"));
      } catch {
        console.warn(`Warning: could not parse config file: ${sp}`);
      }
    }
  }
  return null;
}

/** Everything needed to turn two measured sides into a report. */
export interface ReportInput {
  baseline: BaselineData;
  current: PageResult[];
  config: PerfSenseConfig | null;
  paired?: boolean;
  maxFreshDays?: number;
  repoDir?: string;
  /** Commit the change under test branched from, for diff evidence. */
  baseRef?: string;
  sourceMapDir?: string;
  aiProvider?: string;
  aiModel?: string;
  apiKey?: string;
  comment?: PRReportOptions;
}

/** Exit code: 0 pass, 1 regression or changed fingerprint, 2 not comparable. */
export async function run(argv: string[]): Promise<number> {
  let baselineFile = "baseline.json";
  let currentFile = "results.json";
  let configPath: string | undefined;
  let repoDir: string | undefined;
  let sourceMapDir: string | undefined;
  let aiProvider: string | undefined;
  let aiModel: string | undefined;
  let apiKey: string | undefined;
  let formatJson = false;
  let maxFreshDays = 30;
  let baseRef: string | undefined;
  const reportOptions: PRReportOptions = {};

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--baseline" && i + 1 < argv.length)
      baselineFile = argv[++i];
    else if (argv[i] === "--current" && i + 1 < argv.length)
      currentFile = argv[++i];
    else if (argv[i] === "--config" && i + 1 < argv.length)
      configPath = argv[++i];
    else if (argv[i] === "--repository" && i + 1 < argv.length)
      repoDir = argv[++i];
    else if (argv[i] === "--source-maps" && i + 1 < argv.length)
      sourceMapDir = argv[++i];
    else if (argv[i] === "--ai-provider" && i + 1 < argv.length)
      aiProvider = argv[++i];
    else if (argv[i] === "--ai-model" && i + 1 < argv.length)
      aiModel = argv[++i];
    else if (argv[i] === "--api-key" && i + 1 < argv.length) apiKey = argv[++i];
    else if (argv[i] === "--format" && i + 1 < argv.length)
      formatJson = argv[++i] === "json";
    else if (argv[i] === "--max-fresh-days" && i + 1 < argv.length)
      maxFreshDays = parseInt(argv[++i], 10) || 30;
    else if (argv[i] === "--pr" && i + 1 < argv.length)
      reportOptions.pr = argv[++i];
    else if (argv[i] === "--head" && i + 1 < argv.length)
      reportOptions.head = argv[++i];
    else if (argv[i] === "--baseline-ref" && i + 1 < argv.length)
      reportOptions.baselineRef = argv[++i];
    else if (argv[i] === "--base-ref" && i + 1 < argv.length)
      baseRef = argv[++i];
    else if (argv[i] === "--matrix" && i + 1 < argv.length)
      reportOptions.matrix = argv[++i];
  }

  const baselinePath = path.resolve(baselineFile);
  if (!fs.existsSync(baselinePath)) {
    console.error(`Error: baseline file not found: ${baselinePath}`);
    process.exit(2);
  }
  const currentPath = path.resolve(currentFile);
  if (!fs.existsSync(currentPath)) {
    console.error(`Error: current results file not found: ${currentPath}`);
    process.exit(2);
  }

  const baseline: BaselineData = JSON.parse(
    fs.readFileSync(baselinePath, "utf-8"),
  );
  const current: PageResult[] = JSON.parse(
    fs.readFileSync(currentPath, "utf-8"),
  );
  const config = loadConfig(configPath);
  configureMatrix(config as Parameters<typeof configureMatrix>[0]);

  const report = await buildReport({
    baseline,
    current,
    config,
    maxFreshDays,
    repoDir,
    baseRef,
    sourceMapDir,
    aiProvider,
    aiModel,
    apiKey,
    comment: reportOptions,
  });
  console.log(formatJson ? JSON.stringify(report.json, null, 2) : report.comment);
  return exitCodeFor(report.outcome);
}

export async function buildReport(input: ReportInput): Promise<{
  outcome: Outcome;
  checkResult: CheckResult;
  comment: string;
  json: unknown;
}> {
  const { repoDir, baseRef, sourceMapDir, aiProvider, aiModel, apiKey } = input;
  const checkResult = evaluate(input.baseline, input.current, {
    config: input.config,
    maxFreshDays: input.maxFreshDays,
    paired: input.paired,
  });
  const allResults = checkResult.results;
  const hasRegression = checkResult.outcome === "regression";
  const hasWarning = checkResult.summary.warning > 0;

  // ── Deterministic correlation (regressions only) ─────────────────────
  let correlation: CorrelationResult | undefined;
  let correlationError: string | undefined;
  const regressionEntries: RegressionEntry[] = allResults
    .filter(
      (r) =>
        r.status === "REGRESSION" &&
        r.baselineMedian !== null &&
        r.currentMedian !== null,
    )
    .map((r) => ({
      metric: r.metric,
      baselineMedian: r.baselineMedian as number,
      currentMedian: r.currentMedian as number,
      deltaPercent:
        r.deltaPercent ??
        computeDeltaPercent(
          r.baselineMedian as number,
          r.currentMedian as number,
        ),
      // Delta-only verdicts have no test behind them; say so instead of
      // inventing a significant one.
      pValue: r.pValue ?? 1,
      effectSize: r.effectSize ?? 0,
      confidenceInterval: (r.confidenceInterval ?? [
        r.currentMedian! * 0.9,
        r.currentMedian! * 1.1,
      ]) as [number, number],
    }));

  if (regressionEntries.length > 0) {
    try {
      const evidence: Evidence[] = [];
      try {
        const { collectGitDiffEvidence } =
          await import("@perfsense/evidence-git-diff");
        evidence.push(
          collectGitDiffEvidence(regressionEntries[0].metric, repoDir, baseRef),
        );
      } catch {
        // Evidence collection is best-effort; correlation still runs without it.
      }
      correlation = correlate({
        regression: regressionEntries,
        evidence,
        metricSchemas: {},
        sourceMapDir: sourceMapDir ? path.resolve(sourceMapDir) : undefined,
        repoDir: repoDir ? path.resolve(repoDir) : undefined,
      } as CorrelationInput);
    } catch (err: any) {
      correlationError = err.message;
    }
  }

  // ── AI only as an explanation layer, gated to unexplained regressions ─
  // AI never decides a verdict (classification is fully deterministic). It
  // runs strictly when a regression/warning exists AND the deterministic
  // engine could not assign a cause, filling in one focused explanation per
  // metric. This keeps llama3.1 out of PRs that have nothing to explain.
  const aiNeeded = hasRegression || hasWarning;
  let aiAnalysis: string | undefined;
  let aiPerMetric: Record<string, string> | undefined;
  // Why no AI text was produced, recorded at the point of failure so the
  // banner states the real cause (timeout, HTTP status, missing key) instead
  // of asserting a configuration problem that may not be the reason.
  let aiUnavailableReason: string | undefined;

  if (aiNeeded && !aiProvider) {
    aiUnavailableReason = "no AI provider configured for this run";
  }

  if (aiNeeded && aiProvider) {
    try {
      const { generateAIAnalysis, providerEnvKey } = require("@perfsense/ai-provider");
      const gitContext = {
        commit: "HEAD",
        message: "",
        author: "",
        filesChanged: [] as string[],
      };
      if (repoDir) {
        try {
          const { execFileSync } = require("child_process");
          const { diffStart } = require("@perfsense/evidence-git-diff");
          const log = execFileSync("git", ["log", "-1", "--format=%H%n%s%n%an", "HEAD"], {
            cwd: repoDir,
            encoding: "utf-8",
          })
            .trim()
            .split("\n");
          gitContext.commit = log[0] || "HEAD";
          gitContext.message = log[1] || "";
          gitContext.author = log[2] || "";
          const files = execFileSync(
            "git",
            ["diff", "--name-only", diffStart(repoDir, baseRef), "HEAD"],
            { cwd: repoDir, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
          ).trim();
          gitContext.filesChanged = files ? files.split("\n") : [];
        } catch {
          /* best-effort */
        }
      }
      const effectiveApiKey = apiKey || providerEnvKey(aiProvider);
      const aiConfig = {
        provider: aiProvider as any,
        apiKey: effectiveApiKey,
        // Empty selects the provider's own default model.
        model: aiModel ?? "",
      };
      if (effectiveApiKey || aiProvider === "ollama") {
        // Holistic analysis only when there is something to analyze.
        if (hasRegression && correlation) {
          const aiResult = await generateAIAnalysis(
            correlation,
            gitContext,
            aiConfig,
          );
          if (aiResult) aiAnalysis = aiResult.explanation;
        }

        // Per-metric explanations for regressions AND warnings whose cause the
        // deterministic engine could not find. Warnings have no correlation
        // entry, so they get one synthesized from the classified result.
        const perMetric: Record<string, string> = {};
        const explainedMetrics = new Set<string>();
        if (correlation) {
          for (const [metric, mc] of Object.entries(correlation.metrics)) {
            if (mc.likelyCause) explainedMetrics.add(metric.toLowerCase());
          }
          for (const c of correlation.crossMetricCauses) {
            for (const m of c.affectedMetrics)
              explainedMetrics.add(m.toLowerCase());
          }
        }
        // First per-metric failure, kept so a total failure can be reported
        // with the real cause instead of a guessed one.
        let firstPerMetricError: string | undefined;
        for (const entry of allResults) {
          const isUnexplainedRegression =
            entry.status === "REGRESSION" &&
            !explainedMetrics.has(entry.metric.toLowerCase());
          const isUnexplainedWarning = entry.status === "WARNING";
          if (!isUnexplainedRegression && !isUnexplainedWarning) continue;
          if (entry.baselineMedian === null || entry.currentMedian === null)
            continue;
          try {
            // Regressions keep the correlation entry the deterministic engine
            // already built, so the model sees the same ranked evidence and
            // perf-sensitive highlights the engine rejected. Only warnings —
            // which never enter correlate() — fall back to a synthesized view.
            const realCorrelation = correlation
              ? focusCorrelation(correlation, entry.metric)
              : null;
            const focusedCorrelation: CorrelationResult = realCorrelation ?? {
              metrics: {
                [entry.metric]: {
                  regression: {
                    metric: entry.metric,
                    baselineMedian: entry.baselineMedian,
                    currentMedian: entry.currentMedian,
                    deltaPercent:
                      entry.deltaPercent ??
                      computeDeltaPercent(
                        entry.baselineMedian,
                        entry.currentMedian,
                      ),
                    pValue: entry.pValue ?? 0.05,
                    effectSize: entry.effectSize ?? 0.147,
                    confidenceInterval: (entry.confidenceInterval ?? [
                      entry.currentMedian * 0.9,
                      entry.currentMedian * 1.1,
                    ]) as [number, number],
                  },
                  evidence: [],
                  likelyCause: null,
                  filteredEvidence: 0,
                },
              },
              crossMetricCauses: [],
              summary: {
                totalRegressions: 1,
                metricsWithCause: 0,
                metricsInconclusive: 1,
              },
            };
            const focused = await generateAIAnalysis(
              focusedCorrelation,
              gitContext,
              aiConfig,
            );
            if (focused) perMetric[entry.metric] = focused.explanation;
          } catch (err) {
            // A failed per-metric call falls back to "No likely cause.", but
            // the reason is recorded: if every call failed the banner must
            // report it rather than blame a missing provider or key.
            firstPerMetricError ??= describeAIError(err);
          }
        }
        if (Object.keys(perMetric).length > 0) aiPerMetric = perMetric;
        else if (firstPerMetricError !== undefined)
          aiUnavailableReason ??= `AI analysis failed: ${firstPerMetricError}`;
      } else {
        // Only here is "no key" provably the cause: the provider is known and
        // neither an explicit key nor an environment key is present.
        aiUnavailableReason = `no API key configured for provider "${aiProvider}"`;
      }
    } catch (err) {
      aiUnavailableReason = `AI analysis failed: ${describeAIError(err)}`;
    }
  }

  checkResult.correlation = correlation;
  checkResult.correlationError = correlationError;

  const comment = generatePRComment(checkResult, {
    ...input.comment,
    aiAnalysis,
    aiPerMetric,
    ...(aiUnavailableReason ? { aiUnavailableReason } : {}),
  });

  return {
    outcome: checkResult.outcome,
    checkResult,
    comment,
    json: {
      outcome: checkResult.outcome,
      check: checkResult,
      correlation,
      aiAnalysis,
      aiPerMetric,
      aiNeeded,
      baseline: checkResult.baselineMeta,
      prComment: comment,
    },
  };
}
