/**
 * The audit's headline failure, held as a test: a baseline from another
 * PerfSense revision, every timing tripled and every fingerprint destroyed
 * used to exit 0 with "No significant regression".
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { BaselineData, PageResult } from "@perfsense/core";
import {
  BENCHMARK_MATRIX,
  configureMatrix,
  isMetricExact,
  isMetricRequired,
} from "@perfsense/benchmark-matrix";
import { evaluate, exitCodeFor } from "./evaluate";
import { computeStats } from "./commands/baseline";
import { computeEnvironmentFingerprint } from "./commands/env";

const REF = "abc1234";
const config = { thresholds: {} } as never;

const HEALTHY: Record<string, number> = {
  refreshCanvasCallCount: 6100,
  maxDepth: 100,
  transportEventRatio: 0.5,
  transportEventCount: 268,
  synthsRetained: 0,
  canvasInkCoverage: 0.0121,
  canvasInkDrift: 0,
  cacheRebuildCount: 244,
  cacheSkippedCount: 500,
  viewportCulledBlocks: 796,
  viewportCulledFraction: 0.8,
};

/** A healthy value per cell: fingerprints are constant, timings jitter by 1%. */
function reading(metric: string, exact: boolean, run: number): number {
  if (exact) return HEALTHY[metric] ?? 100;
  const base = /heap|retainedheap/i.test(metric) ? 20_000_000 : 1000;
  return base * (1 + 0.01 * (run % 3));
}

function capture(change: (page: string, metric: string, value: number) => number | null = (_p, _m, v) => v): PageResult[] {
  return BENCHMARK_MATRIX.map((contract) => ({
    page: contract.fixture,
    runs: [0, 1, 2, 3, 4, 5, 6].map((run) => ({
      run: run + 1,
      metrics: Object.fromEntries(
        contract.metrics.map((metric) => [
          metric,
          change(contract.fixture, metric, reading(metric, isMetricExact(contract.fixture, metric), run)),
        ]),
      ),
    })),
  }));
}

function baselineOf(results: PageResult[], overrides: Partial<BaselineData> = {}): BaselineData {
  const pages: BaselineData["pages"] = {};
  for (const p of results) {
    pages[p.page] = {};
    for (const metric of Object.keys(p.runs[0].metrics)) {
      pages[p.page][metric] = computeStats(p.runs.map((r) => r.metrics[metric] as number));
    }
  }
  const now = new Date().toISOString();
  return {
    schema: "perfsense-baseline-v2",
    schemaVersion: 2,
    createdAt: now,
    generatedAt: now,
    runs: 7,
    source: "test",
    harness: { ref: REF, source: "PERFSENSE_REF" },
    env: computeEnvironmentFingerprint(),
    pages,
    ...overrides,
  };
}

const fingerprints = BENCHMARK_MATRIX.flatMap((c) =>
  c.metrics
    .filter((m) => isMetricExact(c.fixture, m) && isMetricRequired(c.fixture, m))
    .map((metric) => ({ page: c.fixture, metric })),
);
const tripled = (p: string, m: string, v: number) => (isMetricExact(p, m) ? v : v * 3);
const statusOf = (r: ReturnType<typeof evaluate>, page: string, metric: string) =>
  r.results.find((x) => x.page === page && x.metric === metric)?.status;

describe("evaluate: never a false success", () => {
  beforeEach(() => {
    process.env.PERFSENSE_REF = REF;
    configureMatrix({ matrix: "musicblocks" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    delete process.env.PERFSENSE_REF;
    vi.restoreAllMocks();
  });

  it("passes an identical capture", () => {
    const result = evaluate(baselineOf(capture()), capture(), { config });
    expect(result.outcome).toBe("pass");
    expect(exitCodeFor(result.outcome)).toBe(0);
  });

  it("reports every three-times-slower cell, warn-only cells included", () => {
    const result = evaluate(baselineOf(capture()), capture(tripled), { config });
    expect(exitCodeFor(result.outcome)).toBe(1);
    for (const c of BENCHMARK_MATRIX) {
      for (const m of c.metrics.filter((m) => !isMetricExact(c.fixture, m))) {
        expect(statusOf(result, c.fixture, m), `${c.fixture}/${m}`).toBe("REGRESSION");
      }
    }
  });

  it.each(fingerprints)("fails when only $page $metric breaks", ({ page, metric }) => {
    const broken = capture((p, m, v) => (p === page && m === metric ? v * 2 + 7000 : v));
    const result = evaluate(baselineOf(capture()), broken, { config });
    expect(statusOf(result, page, metric)).toBe("CHANGED");
    expect(exitCodeFor(result.outcome)).toBe(1);
  });

  it.each(fingerprints)("is not a pass when $page $metric has no reading", ({ page, metric }) => {
    const gone = capture((p, m, v) => (p === page && m === metric ? null : v));
    const result = evaluate(baselineOf(capture()), gone, { config });
    expect(exitCodeFor(result.outcome)).not.toBe(0);
  });

  it("withholds success from a baseline captured by another PerfSense revision", () => {
    const stale = baselineOf(capture(), { harness: { ref: "f41ae96", source: "PERFSENSE_REF" } });
    const worst = capture((p, m, v) => (isMetricExact(p, m) ? v * 2 + 7000 : v * 3));
    const result = evaluate(stale, worst, { config });
    expect(result.outcome).toBe("incomplete");
    expect(exitCodeFor(result.outcome)).toBe(2);
    expect(result.summary.pass).toBe(0);
    expect(result.summary.captureNeeded).toBe(true);
  });

  it.each([
    ["an old baseline", { createdAt: "2026-01-01T00:00:00.000Z", generatedAt: "2026-01-01T00:00:00.000Z" }],
    ["another machine", { env: { ...computeEnvironmentFingerprint(), cpuModel: "other", cpuCount: 999, os: "other" } }],
    ["a baseline with no revision", { harness: undefined }],
    ["a baseline with no environment", { env: undefined }],
  ])("does not certify timings against %s, but still reports a 3x slowdown", (_name, overrides) => {
    const baseline = baselineOf(capture(), overrides as Partial<BaselineData>);
    expect(evaluate(baseline, capture(), { config }).outcome).not.toBe("pass");
    expect(evaluate(baseline, capture(tripled), { config }).outcome).toBe("regression");
  });

  it("is not a pass when a page or a whole capture is missing", () => {
    const baseline = baselineOf(capture());
    expect(evaluate(baseline, capture().slice(1), { config }).outcome).not.toBe("pass");
    expect(evaluate(baseline, [], { config }).outcome).not.toBe("pass");
    expect(evaluate(baselineOf([]), [], { config }).outcome).toBe("incomplete");
  });

  it("detects a heap that is retained after export", () => {
    const leaking = capture((_p, m, v) => (m === "exportRetainedHeap" ? v * 2 : v));
    const result = evaluate(baselineOf(capture()), leaking, { config });
    expect(statusOf(result, "RainbowConnection.html", "exportRetainedHeap")).toBe("REGRESSION");
    expect(exitCodeFor(result.outcome)).toBe(1);
  });
});
