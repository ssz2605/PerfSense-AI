import path from "path";
import fs from "fs";
import type { PageResult, BaselineData } from "@perfsense/core";
import { isMetricApproved, getFixtureContract, configureMatrix } from "@perfsense/benchmark-matrix";
import {
  checkTransportSeamAlive,
  FRERE_JACQUES_TRANSPORT_METRICS,
} from "@perfsense/metrics-musicblocks";
import type { TransportSeamCheck } from "@perfsense/metrics-musicblocks";
import { evaluate, exitCodeFor, EXIT_INCOMPLETE, EXIT_REGRESSION } from "../evaluate";
import { loadConfig } from "./report";

export interface DeadSeamFinding {
  page: string;
  check: TransportSeamCheck;
}

/**
 * Layer A seam tripwire: scans current page results for a dead Tone.Transport
 * seam. Only pages whose fixture approves an audio metric participate. A seam
 * is dead when transportEventRatio is absent or below the floor and no audio
 * observation survived into the results — i.e. every audio column
 * would silently no-op. This is a hard precondition, not a statistical rule:
 * it never alters an approved metric's status, it simply refuses to report
 * "no data" as a successful audio run.
 *
 * transportEventRatio replaced the retired scheduleCount here: scheduleCount
 * was dropped from the contract, so driver.ts no longer collects it and it
 * arrived null on every run, which made the check unable to tell a dead seam
 * from an uncollected counter.
 */
export function findDeadSeamPages(
  current: PageResult[],
  isAudioApproved: (page: string) => boolean,
  baseline?: BaselineData | null,
): DeadSeamFinding[] {
  const findings: DeadSeamFinding[] = [];
  for (const pageResult of current) {
    if (!isAudioApproved(pageResult.page)) continue;
    let transportEventRatio: number | null = null;
    const audio: Record<string, number | null> = {
      callbackLatencyMean: null,
      callbackLatencyMax: null,
      cumulativeDrift: null,
      voiceOnsetError: null,
    };
    for (const run of pageResult.runs) {
      const m = run.metrics;
      if (typeof m.transportEventRatio === "number") {
        transportEventRatio = m.transportEventRatio;
      }
      for (const key of Object.keys(audio)) {
        if (typeof m[key] === "number") audio[key] = m[key] as number;
      }
    }
    // The seam's healthy share is ~0.025, not ~1, so the check is relative: the
    // floor is half of whatever this app's baseline recorded. With no baseline
    // cell (first capture, or a baseline predating the metric) the check falls
    // back to an absolute floor well under the healthy value.
    const baselinePage = baseline?.pages?.[pageResult.page];
    const baselineRatio = baselinePage?.transportEventRatio?.median ?? null;
    const check = checkTransportSeamAlive(
      { ...audio, transportEventRatio },
      { baselineRatio },
    );
    if (!check.alive) {
      findings.push({ page: pageResult.page, check });
    }
  }
  return findings;
}

function padEnd(s: string, len: number): string {
  return s.length >= len ? s : s + " ".repeat(len - s.length);
}

/**
 * The same comparison as `report`, printed as a table or JSON.
 * `--tripwire-only` runs just the dead-scheduler check, so a workflow step can
 * ask that one question without failing on unrelated regressions.
 */
export async function run(argv: string[]): Promise<void> {
  let baselineFile = "baseline.json";
  let currentFile = "results.json";
  let configPath: string | undefined;
  let formatJson = false;
  let tripwireOnly = false;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--baseline" && i + 1 < argv.length) baselineFile = argv[++i];
    else if (argv[i] === "--current" && i + 1 < argv.length) currentFile = argv[++i];
    else if (argv[i] === "--config" && i + 1 < argv.length) configPath = argv[++i];
    else if (argv[i] === "--format" && i + 1 < argv.length) formatJson = argv[++i] === "json";
    else if (argv[i] === "--tripwire-only") tripwireOnly = true;
    // Accepted for existing scripts: comparison is always statistical now.
    else if (argv[i] === "--statistical" || argv[i] === "--no-evidence") continue;
  }

  const read = <T>(file: string, what: string): T => {
    const resolved = path.resolve(file);
    if (!fs.existsSync(resolved)) {
      console.error(`Error: ${what} file not found: ${resolved}`);
      process.exit(EXIT_INCOMPLETE);
    }
    return JSON.parse(fs.readFileSync(resolved, "utf-8")) as T;
  };
  const current = read<PageResult[]>(currentFile, "current results");
  const config = loadConfig(configPath);
  configureMatrix(config as Parameters<typeof configureMatrix>[0]);
  const baseline = read<BaselineData>(baselineFile, "baseline");

  // Layer A seam tripwire (hard precondition, no statistical change): a dead
  // Tone.Transport seam on an approved audio page silently nulls every audio
  // metric — fail loudly rather than report "no data" as a valid run.
  const deadSeams = findDeadSeamPages(
    current,
    // Only fixtures whose contract lists these metrics have a seam to lose.
    (page) =>
      !!getFixtureContract(page) &&
      FRERE_JACQUES_TRANSPORT_METRICS.some((m) => isMetricApproved(page, m)),
    baseline,
  );
  for (const finding of deadSeams) {
    console.error(
      `SEAM TRIPWIRE (${finding.page}): ${finding.check.reason ?? "Tone.Transport seam is dead"}`,
    );
  }
  if (deadSeams.length > 0) {
    process.exitCode = EXIT_REGRESSION;
    return;
  }
  if (tripwireOnly) {
    console.log("Seam tripwire: the Tone.Transport seam is alive.");
    return;
  }

  const result = evaluate(baseline, current, { config });
  if (formatJson) {
    console.log(JSON.stringify({ results: result.results, summary: result.summary }, null, 2));
  } else {
    let page = "";
    for (const r of result.results) {
      if (r.page !== page) {
        console.log(`${page ? "\n" : ""}--- ${r.page} ---`);
        page = r.page;
      }
      const delta =
        r.deltaPercent === null ? "" : ` ${r.deltaPercent >= 0 ? "+" : ""}${r.deltaPercent.toFixed(1)}%`;
      const p = r.pValue === null ? "" : `  (p=${r.pValue.toFixed(4)})`;
      console.log(`  ${padEnd(r.metric, 24)} ${padEnd(r.status, 12)}${delta}${p}`);
    }
    if (result.outcome === "regression")
      console.log("\nFAILED: one or more metrics regressed or a fingerprint changed.");
    else if (result.outcome === "incomplete")
      console.log("\nINCOMPLETE: not everything could be compared, so this is not a pass.");
  }
  process.exitCode = exitCodeFor(result.outcome);
}
