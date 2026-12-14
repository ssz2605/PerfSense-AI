import fs from "fs";
import path from "path";
import type http from "http";
import type { BaselineData, PageResult } from "@perfsense/core";
import { BenchmarkDriver, startStaticServer, isUrl } from "@perfsense/driver-playwright";
import { configureMatrix, isMetricExact } from "@perfsense/benchmark-matrix";
import { MIN_PAIRS } from "@perfsense/statistics";
import { generatePRComment, type PRReportOptions } from "@perfsense/reporter-github";
import { evaluate, exitCodeFor, EXIT_INCOMPLETE } from "../evaluate";
import { resolvePlugins, pageNameOf } from "../plugins";
import { computeStats } from "./baseline";
import { computeEnvironmentFingerprint } from "./env";
import { buildReport } from "./report";

const DEFAULT_RUNS = 7;

export const USAGE =
  "  perfsense compare --config <config.json> (--base-dir <dir> --head-dir <dir> | --base-url <url> --head-url <url>)\n" +
  "                    [--runs <n>] [--warmup <n>] [--out <dir>] [--repository <dir>] [--base-ref <ref>]\n" +
  "                    [--no-confirm] [--format json] [--ai-provider <p>] [--ai-model <m>]";

interface Args {
  config: string;
  baseDir?: string;
  headDir?: string;
  baseUrl?: string;
  headUrl?: string;
  runs?: number;
  warmup?: number;
  out?: string;
  repository?: string;
  baseRef?: string;
  confirm: boolean;
  json: boolean;
  aiProvider?: string;
  aiModel?: string;
  comment: PRReportOptions;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { config: "perfsense.config.json", confirm: true, json: false, comment: {} };
  const flags: Record<string, (v: string) => void> = {
    "--config": (v) => (args.config = v),
    "--base-dir": (v) => (args.baseDir = v),
    "--head-dir": (v) => (args.headDir = v),
    "--base-url": (v) => (args.baseUrl = v),
    "--head-url": (v) => (args.headUrl = v),
    "--runs": (v) => (args.runs = Number(v)),
    "--warmup": (v) => (args.warmup = Number(v)),
    "--out": (v) => (args.out = v),
    "--repository": (v) => (args.repository = v),
    "--base-ref": (v) => (args.baseRef = v),
    "--format": (v) => (args.json = v === "json"),
    "--ai-provider": (v) => (args.aiProvider = v),
    "--ai-model": (v) => (args.aiModel = v),
    "--pr": (v) => (args.comment.pr = v),
    "--head": (v) => (args.comment.head = v),
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--no-confirm") args.confirm = false;
    else if (flags[argv[i]] && i + 1 < argv.length) flags[argv[i]](argv[++i]);
    else throw new Error(`unknown or incomplete argument "${argv[i]}"\n${USAGE}`);
  }
  if (!(args.baseDir && args.headDir) && !(args.baseUrl && args.headUrl)) {
    throw new Error(`compare needs both sides\n${USAGE}`);
  }
  return args;
}

/** The configured page, addressed on one side's server. */
export function pageUrl(page: string, origin: string): string {
  if (isUrl(page)) {
    const u = new URL(page);
    return origin.replace(/\/$/, "") + u.pathname + u.search;
  }
  return origin.replace(/\/$/, "") + "/" + page.replace(/\\/g, "/").replace(/^\.?\//, "");
}

/**
 * Restricts each metric to the pairs where both sides have a reading, so index
 * i on one side is always the partner of index i on the other. A metric one
 * side never produced is left alone: that absence is a finding.
 */
export function alignPairs(base: PageResult[], head: PageResult[]): { base: PageResult[]; head: PageResult[] } {
  const copy = (pages: PageResult[]): PageResult[] =>
    pages.map((p) => ({ page: p.page, runs: p.runs.map((r) => ({ ...r, metrics: { ...r.metrics } })) }));
  const outBase = copy(base);
  const outHead = copy(head);
  for (const basePage of outBase) {
    const headPage = outHead.find((p) => p.page === basePage.page);
    if (!headPage) continue;
    const names = new Set(
      [...basePage.runs, ...headPage.runs].flatMap((r) => Object.keys(r.metrics)),
    );
    for (const metric of names) {
      const has = (p: PageResult, i: number) => typeof p.runs[i]?.metrics[metric] === "number";
      const length = Math.max(basePage.runs.length, headPage.runs.length);
      const indexes = [...Array(length).keys()];
      if (!indexes.some((i) => has(basePage, i) && has(headPage, i))) continue;
      for (const i of indexes) {
        if (has(basePage, i) && has(headPage, i)) continue;
        if (basePage.runs[i]) basePage.runs[i].metrics[metric] = null;
        if (headPage.runs[i]) headPage.runs[i].metrics[metric] = null;
      }
    }
  }
  return { base: outBase, head: outHead };
}

/** The base runs, in the shape the shared comparison reads. */
export function toBaseline(base: PageResult[]): BaselineData {
  const pages: BaselineData["pages"] = {};
  for (const page of base) {
    pages[page.page] = {};
    const names = new Set(page.runs.flatMap((r) => Object.keys(r.metrics)));
    for (const metric of names) {
      const samples = page.runs
        .map((r) => r.metrics[metric])
        .filter((v): v is number => typeof v === "number");
      if (samples.length > 0) pages[page.page][metric] = computeStats(samples);
    }
  }
  const now = new Date().toISOString();
  return {
    schema: "perfsense-baseline-v2",
    schemaVersion: 2,
    createdAt: now,
    generatedAt: now,
    runs: base[0]?.runs.length ?? 0,
    pages,
    source: "compare",
    harness: { ref: "same-run", source: "PERFSENSE_REF" },
    env: computeEnvironmentFingerprint(),
  };
}

/** A warning when the host's own speed moved a lot during the comparison. */
export function hostNote(pages: PageResult[]): string | null {
  const probes = pages
    .flatMap((p) => p.runs.map((r) => r.hostProbeMs))
    .filter((v): v is number => typeof v === "number" && v > 0);
  if (probes.length < 2) return null;
  const ratio = Math.max(...probes) / Math.min(...probes);
  return ratio < 1.5
    ? null
    : `The host's speed varied ${ratio.toFixed(1)}x during this comparison (a fixed CPU loop took ` +
        `${Math.min(...probes)}-${Math.max(...probes)} ms). Runs are compared in back-to-back pairs, ` +
        "but small timing changes are less trustworthy than usual.";
}

export async function run(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const configPath = path.resolve(args.config);
  if (!fs.existsSync(configPath)) throw new Error(`config file not found: ${configPath}`);
  const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
  if (!Array.isArray(config.pages) || config.pages.length === 0) {
    throw new Error(`${configPath} lists no pages`);
  }
  configureMatrix(config);
  const plugins = resolvePlugins(config.metrics ?? ["ttfb", "fcp", "lcp", "loadTime"], config.pages);

  const requested = args.runs ?? config.runs ?? DEFAULT_RUNS;
  const runs = Math.max(requested, MIN_PAIRS);
  if (runs !== requested) {
    console.log(`Using ${runs} pairs: a paired test cannot reach significance with ${requested}.`);
  }

  // Both sides get the same workload: fixtures come from the head checkout.
  const fixtureRoot = path.resolve(args.headDir ?? path.dirname(configPath));
  const fixtures: Record<string, string> = {};
  for (const [page, rel] of Object.entries((config.fixtures ?? {}) as Record<string, string>)) {
    const inHead = path.resolve(fixtureRoot, rel);
    fixtures[page] = fs.existsSync(inHead) ? inHead : path.resolve(path.dirname(configPath), rel);
  }

  const servers: http.Server[] = [];
  const origin = async (dir: string | undefined, url: string | undefined): Promise<string> => {
    if (url) return url;
    const root = path.resolve(dir as string);
    if (!fs.existsSync(root)) throw new Error(`directory not found: ${root}`);
    const server = await startStaticServer(root, 0);
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };

  try {
    const baseOrigin = await origin(args.baseDir, args.baseUrl);
    const headOrigin = await origin(args.headDir, args.headUrl);
    const targets = (config.pages as string[]).map((page) => ({
      name: pageNameOf(page),
      baseUrl: pageUrl(page, baseOrigin),
      headUrl: pageUrl(page, headOrigin),
    }));
    const driver = new BenchmarkDriver({
      ...config,
      pages: config.pages,
      runs,
      warmup: args.warmup ?? config.warmup ?? 1,
      settleMs: config.settleMs ?? 1500,
      port: 0,
      fixtures,
    });
    const measured = await driver.runInterleaved(plugins, targets);
    const first = alignPairs(measured.base, measured.head);

    // A timing regression has to reproduce in an independent second set of
    // pairs. Fingerprints are deterministic and are not re-measured.
    let unconfirmed: Array<{ page: string; metric: string }> = [];
    if (args.confirm) {
      const provisional = evaluate(toBaseline(first.base), first.head, { config, paired: true });
      const suspects = provisional.results.filter(
        (r) => r.status === "REGRESSION" && !isMetricExact(r.page, r.metric),
      );
      if (suspects.length > 0) {
        const pages = new Set(suspects.map((r) => r.page));
        console.log(`\nConfirming ${suspects.length} timing regression(s) with a second set of pairs ...`);
        const again = await driver.runInterleaved(plugins, targets.filter((t) => pages.has(t.name)));
        const second = alignPairs(again.base, again.head);
        const retried = evaluate(toBaseline(second.base), second.head, { config, paired: true });
        unconfirmed = suspects.filter(
          (s) =>
            retried.results.find((r) => r.page === s.page && r.metric === s.metric)?.status === "PASS",
        );
      }
    }

    const input = {
      baseline: toBaseline(first.base),
      current: first.head,
      config,
      paired: true,
      repoDir: args.repository ?? args.headDir,
      baseRef: args.baseRef,
      aiProvider: args.aiProvider,
      aiModel: args.aiModel,
      comment: { ...args.comment, baselineRef: args.baseRef ?? "base (measured in this run)" },
    };
    const report = await buildReport(input);

    const notes = [hostNote(first.head.concat(first.base))].filter((n): n is string => !!n);
    const result = report.checkResult;
    for (const s of unconfirmed) {
      const cell = result.results.find((r) => r.page === s.page && r.metric === s.metric);
      if (!cell) continue;
      cell.status = "LIKELY_NOISE";
      cell.note = "a timing regression in the first set of pairs did not reproduce in the second";
      result.summary.regression -= 1;
      result.summary.likelyNoise = (result.summary.likelyNoise ?? 0) + 1;
      notes.push(`${s.page} / ${s.metric} looked slower once and did not reproduce.`);
    }
    if (unconfirmed.length > 0) {
      const s = result.summary;
      s.outcome =
        s.regression + (s.changed ?? 0) > 0
          ? "regression"
          : (s.inconclusive ?? 0) + (s.noBaseline ?? 0) > 0 || s.captureNeeded
            ? "incomplete"
            : "pass";
      s.failed = s.outcome !== "pass";
    }
    const outcome = result.summary.outcome ?? report.outcome;
    const comment =
      notes.length > 0 ? generatePRComment(result, { ...input.comment, notes }) : report.comment;
    const json = { ...(report.json as object), outcome, check: result, prComment: comment };

    if (args.out) {
      const dir = path.resolve(args.out);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "base.json"), JSON.stringify(measured.base, null, 2));
      fs.writeFileSync(path.join(dir, "head.json"), JSON.stringify(measured.head, null, 2));
      fs.writeFileSync(path.join(dir, "report.md"), comment);
      fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify(json, null, 2));
    }
    console.log(args.json ? JSON.stringify(json, null, 2) : comment);
    return exitCodeFor(outcome);
  } catch (err) {
    console.error(`Comparison failed: ${(err as Error).message}`);
    return EXIT_INCOMPLETE;
  } finally {
    for (const server of servers) server.close();
  }
}
