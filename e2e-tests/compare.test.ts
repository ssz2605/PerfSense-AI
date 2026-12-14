/**
 * The whole pipeline against a project that knows nothing about Music Blocks:
 * real Chromium, the built CLI, a base directory and a head directory.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const cli = path.resolve(__dirname, "../packages/cli/dist/index.js");
let root: string;

interface Variant {
  work?: number;
  renders?: number;
  body?: string;
}

/** A tiny app: one timed task, one render counter. */
function app({ work = 30, renders = 3, body }: Variant = {}): string {
  return `<!DOCTYPE html><title>sample</title><body><h1>sample</h1><script>
function busy(ms) { const end = performance.now() + ms; while (performance.now() < end) {} }
window.__perfsenseCounters = { renders: 0 };
function render() { window.__perfsenseCounters.renders++; }
performance.mark("s");
busy(${work});
for (let i = 0; i < ${renders}; i++) render();
performance.measure("startup", "s");
${body ?? ""}
</script></body>`;
}

function side(name: string, variant: Variant): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), app(variant));
  return dir;
}

function compare(base: string, head: string, extra: string[] = []) {
  const out = fs.mkdtempSync(path.join(root, "out-"));
  return new Promise<{ code: number | null; log: string; report: any }>((resolve) => {
    const child = spawn(
      process.execPath,
      [cli, "compare", "--config", path.join(root, "perfsense.config.json"),
        "--base-dir", base, "--head-dir", head, "--out", out, ...extra],
      { cwd: root },
    );
    let log = "";
    child.stdout.on("data", (d) => (log += d));
    child.stderr.on("data", (d) => (log += d));
    child.on("close", (code) => {
      const file = path.join(out, "report.json");
      resolve({ code, log, report: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf-8")) : null });
    });
  });
}

const cell = (report: any, metric: string) =>
  report.check.results.find((r: any) => r.metric === metric);

describe("compare on an external project", () => {
  let base: string;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "perfsense-ext-"));
    fs.writeFileSync(
      path.join(root, "perfsense.config.json"),
      JSON.stringify({
        pages: ["index.html"],
        metrics: ["measure:startup", "count:renders"],
        exactMetrics: ["count:renders"],
        runs: 7,
        settleMs: 100,
        runTimeoutMs: 15000,
        thresholds: { "measure:startup": { warning: 15, fail: 30, minAbsDelta: 5 } },
      }),
    );
    base = side("base", {});
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("passes identical code", async () => {
    const r = await compare(base, side("same", {}));
    expect(r.code, r.log).toBe(0);
  }, 90000);

  it("passes a benign refactor", async () => {
    const r = await compare(base, side("benign", { body: "const unused = [1,2,3].map(x => x * 2);" }));
    expect(r.code, r.log).toBe(0);
  }, 90000);

  it("fails a three times slower startup", async () => {
    const r = await compare(base, side("slow", { work: 90 }));
    expect(r.code, r.log).toBe(1);
    expect(cell(r.report, "measure:startup").status).toBe("REGRESSION");
  }, 120000);

  it("fails a reverted render guard", async () => {
    const r = await compare(base, side("unguarded", { renders: 40 }));
    expect(r.code, r.log).toBe(1);
    expect(cell(r.report, "count:renders").status).toBe("CHANGED");
  }, 90000);

  it("is not a pass when the head page hangs", async () => {
    const r = await compare(base, side("hung", { body: "for (;;) {}" }), ["--runs", "6", "--warmup", "0"]);
    expect(r.code, r.log).toBe(2);
    expect(r.log).toContain("timeout");
    // An external project is not measured against the Music Blocks contract.
    expect(r.report.check.contract.expected).toBe(2);
  }, 240000);

  it("is not a pass when the head page no longer reports the metric", async () => {
    const r = await compare(base, side("silent", { body: "delete window.__perfsenseCounters;" }));
    expect([1, 2], r.log).toContain(r.code);
  }, 90000);

  it("rejects a comparison with a missing side", async () => {
    const r = await compare(base, path.join(root, "does-not-exist"));
    expect(r.code, r.log).toBe(2);
  }, 30000);
});
