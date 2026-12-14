import type http from "http";
import path from "path";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import type {
  MetricPlugin,
  BenchmarkConfig,
  BenchmarkRun,
  PageResult,
} from "@perfsense/core";
import { runScenario, isScenario, Scenario, callWithArg } from "./scenarios";
import type { ScenarioName } from "./scenarios";
import { startStaticServer } from "./server";
import { isMetricApproved } from "@perfsense/benchmark-matrix";

export function isUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

export function pageNameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const proj = u.searchParams.get("perfsenseProject");
    if (proj) {
      const seg = proj.split("/").filter(Boolean).pop();
      if (seg) return seg;
    }
    return u.pathname.split("/").filter(Boolean).pop() || "index";
  } catch {
    return url;
  }
}

const RUN_TIMEOUT_MS = 120000;

/**
 * Ordered interaction phases for a page. The per-page `scenarios` map wins when
 * it names that page; otherwise a single global scenario applies. Unknown phase
 * names are filtered out so bad config degrades to a no-op run, not a crash.
 */
function stagePhases(
  scenariosForPage: string[] | undefined,
  globalScenario: string | undefined,
): ScenarioName[] {
  if (scenariosForPage && scenariosForPage.length > 0) {
    return scenariosForPage.filter(isScenario);
  }
  if (globalScenario && isScenario(globalScenario)) {
    return [globalScenario];
  }
  return [];
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`run exceeded ${ms}ms timeout, skipping`)),
      ms,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The wall-clock budget for one page: its own `runTimeouts` entry, else the
 * global `runTimeoutMs`, else the built-in default.
 *
 * The precedence is the whole point and is easy to get wrong by accident.
 * musical-tree runs its program twelve times (twice inside playToCompletion,
 * then `repeatRuns`), which measures ~289s of scenario work against a 300s
 * global budget, so every run was being discarded as a timeout. Raising the
 * global figure would hand that slack to every other page as well, where it
 * could only mask a genuine hang.
 *
 * Exported for the same reason `openProjectGateSnippet` is: a rule that
 * decides whether a run is measured at all should not be verifiable only by
 * spending 20 minutes on a capture.
 */
export function resolveRunTimeout(
  config: Pick<BenchmarkConfig, "runTimeoutMs" | "runTimeouts">,
  pageName: string,
): number {
  return config.runTimeouts?.[pageName] ?? config.runTimeoutMs ?? RUN_TIMEOUT_MS;
}

/**
 * Readiness gate for the open-project phase, as a page-evaluated snippet.
 *
 * Exported for the same reason `openProjectSnippet` is: it is the only thing
 * standing between the fixture drop and a silently swallowed change event, and
 * a rule that load-bearing should not be verifiable only by a full capture.
 *
 * The mock rule is the load-bearing part. The mock bridge
 * (examples/music-blocks/pages/fast-project.html) has `ui` but no `blocks`: it
 * fakes the workspace by writing DOM into #blocks. The real bridge assigns its
 * properties one at a time (js/activity.js:2865-2896) and sets `blocks` before
 * `ui`, so `ui` without `blocks` is unreachable there -- which is what makes
 * the rule sound rather than a guess. Testing `ui` alone used to classify the
 * REAL app as a mock, because setupPostNav's waitForStageBridge had already
 * made the bridge appear before this gate ran -- which then took the
 * `bridged || booted` branch, skipped waiting for `bridged`, and disabled the
 * phantom-load guard, on the very pages that need it.
 */
export const openProjectGateSnippet = `
(function (timeoutMs) {
  var start = Date.now();
  var mb0 = (window).__mb;
  var isMock = !!(mb0 && mb0.ui && !mb0.blocks);
  return (async function () {
    for (;;) {
      var perf = (window).__mbPerf;
      var measures = (perf && perf.measures) ? perf.measures : {};
      var booted = Object.keys(measures).some(function (k) {
        return typeof measures[k] === "number";
      });
      var mb = (window).__mb;
      var bridged = !!(mb && mb.ui && mb.blocks);
      if (isMock ? (bridged || booted) : bridged) {
        return { ready: true, isMock: isMock };
      }
      if (Date.now() - start > timeoutMs) {
        return { ready: false, isMock: isMock };
      }
      await new Promise(function (r) { setTimeout(r, 100); });
    }
  })();
})
`;

/**
 * Runs the open-project drop, separating the two kinds of failure.
 *
 * A missing file input is an environment problem: the run still measures
 * whatever the page shows, so it warns and carries on. A guard firing means the
 * workspace is not the one the metrics describe, which is not recoverable --
 * and letting it through is how a phantom load becomes a baseline that looks
 * fine. `fail()` marks the latter.
 */
export async function withOpenProjectGuard(
  body: (fail: () => void) => Promise<void>,
  onEnvironmentError: (message: string) => void,
): Promise<void> {
  let guardFailed = false;
  try {
    await body(() => {
      guardFailed = true;
    });
  } catch (e) {
    if (guardFailed) throw e;
    onEnvironmentError((e as Error).message);
  }
}

/** One page to measure: the name results are filed under, and where it is served. */
export interface PageTarget {
  name: string;
  url: string;
}

/** Fixed CPU work, timed. A change in it between runs means the host changed. */
const HOST_PROBE = `(() => {
  const t = performance.now();
  let x = 0;
  for (let i = 0; i < 3e7; i++) x = (x + i) | 0;
  return x === 0.5 ? 0 : performance.now() - t;
})()`;

export class BenchmarkDriver {
  private config: BenchmarkConfig;

  constructor(config: BenchmarkConfig) {
    this.config = config;
  }

  private launch(): Promise<Browser> {
    // Headless Chromium blocks AudioContext autoplay by default, which stalls
    // Tone.js scheduling. --expose-gc and --enable-precise-memory-info are both
    // required for heap reads: without the second, usedJSHeapSize is served from
    // a coarse cache and every heap delta reads exactly 0.
    return chromium.launch({
      args: [
        "--autoplay-policy=no-user-gesture-required",
        "--js-flags=--expose-gc",
        "--enable-precise-memory-info",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
      ],
    });
  }

  private pluginsFor(pageName: string, plugins: MetricPlugin[]): MetricPlugin[] {
    const approved = plugins.filter((p) => isMetricApproved(pageName, p.name));
    const skipped = plugins.filter((p) => !approved.includes(p)).map((p) => p.name);
    if (skipped.length > 0) {
      console.log(
        `    ${pageName}: skipping metrics not in Benchmark Matrix: ${skipped.join(", ")}`,
      );
    }
    return approved;
  }

  /** One run in a fresh context. A failure is returned, never thrown. */
  private async measure(
    browser: Browser,
    target: PageTarget,
    plugins: MetricPlugin[],
    index: number,
  ): Promise<BenchmarkRun> {
    const pageName = target.name;
    const url = target.url;
    const settleMs = this.config.settleMs;
    const runTimeout = resolveRunTimeout(this.config, pageName);
    const pagePhases: ScenarioName[] = stagePhases(
      this.config.scenarios ? this.config.scenarios[pageName] : undefined,
      this.config.scenario,
    );
    const context = await browser.newContext();
    let hostProbeMs: number | undefined;
    try {
      const work = (async () => {
        const page: Page = await context.newPage();
        const runStartT0 = Date.now();
        page.on("pageerror", (e) => {
          console.warn(`    [pageerror] ${(e as Error).message.slice(0, 200)}`);
        });
        page.on("console", (m) => {
          if (m.type() === "error") {
            console.warn(`    [console.error] ${m.text().slice(0, 200)}`);
          }
        });
        const probed = await page.evaluate(HOST_PROBE);
        if (typeof probed === "number") hostProbeMs = Math.round(probed);

        for (const plugin of plugins) {
          await plugin.setupPage(page);
        }
        await page.goto(url, { waitUntil: "load" });
        for (const plugin of plugins) {
          if (plugin.setupPostNav) await plugin.setupPostNav(page);
        }

                const fixtureAbs = this.config.fixtures
                  ? this.config.fixtures[pageName]
                  : undefined;
                for (const phase of pagePhases) {
                  const phaseStart = Date.now();
                  if (phase === Scenario.OpenProject && fixtureAbs) {
                    // The app attaches the file input's 'change' handler during
                    // activity init, which finishes seconds AFTER the page 'load'
                    // event. Dropping the file before the handler exists silently
                    // does nothing, so the project never opens and the phase's
                    // stability wait burns the whole run budget. `window.__mb` is
                    // only created at the END of init, so absence of the bridge
                    // at this point does NOT mean the page is a static mock.
                    // Static mocks set window.__mb synchronously at parse time; the real
                    // Music Blocks app creates the bridge only at the END of
                    // activity init (seconds after "load"), carrying both `ui`
                    // and `blocks` -- which is how the gate tells them apart. The
                    // real app must wait for `bridged` (mb.ui && mb.blocks) so the
                    // fixture drop cannot race the change handler and get silently
                    // swallowed (phantom projectLoadTime).
                    await withOpenProjectGuard(
                      async (fail) => {
                        const gate = (await callWithArg(
                        page,
                        openProjectGateSnippet,
                        120000,
                      )) as { ready: boolean; isMock: boolean };
                      const ready = gate.ready;
                      const isMockPage = gate.isMock;
                      if (ready) {
                        await page.setInputFiles("#myOpenFile", fixtureAbs);
                        console.log(
                          `    file dropped at +${Date.now() - runStartT0}ms`,
                        );
                        // Verify the fixture actually opened. The app's change
                        // listener records perfMarks.openStart the moment the
                        // file input fires, so its presence proves the drop was
                        // not swallowed. Fail the run loudly instead of letting
                        // a phantom load produce a fake constant projectLoadTime.
                        // Mocks have no perfMarks seam, so verify real app
                        // pages only.
                        const opened = isMockPage
                          ? true
                          : await page.evaluate(
                          async (timeoutMs: number) => {
                            const start = Date.now();
                            for (;;) {
                              const mb = (window as any).__mb;
                              if (
                                mb &&
                                mb.perfMarks &&
                                typeof mb.perfMarks.openStart === "number"
                              ) {
                                return true;
                              }
                              if (Date.now() - start > timeoutMs) return false;
                              await new Promise((r) => setTimeout(r, 100));
                            }
                          },
                          30000,
                        );
                        if (!opened) {
                          fail();
                          throw new Error(
                            `fixture ${fixtureAbs} never opened: #myOpenFile change handler did not fire within 30s`,
                          );
                        }
                        // Do not add a block-count wait here. openProjectSnippet
                        // already holds the count steady across 7 samples before
                        // it reports ready, and it is the phase that owns
                        // projectLoadTime -- a second wait would inflate that
                        // number by its own duration.
                      } else {
                        fail();
                        throw new Error(
                          "[openProject] app never became init-complete, so the fixture was not opened",
                        );
                      }
                      },
                      (message) => {
                        // The fixture IS the workload. Measuring whatever else
                        // is on screen would report numbers for the wrong thing.
                        throw new Error(`[openProject] no file input (${message})`);
                      },
                    );
                  }
                  try {
                    await runScenario(phase, page, {
                      fixtureName: fixtureAbs
                        ? path.basename(fixtureAbs)
                        : undefined,
                      // Honor the running budget; the per-run timeout stays in charge.
                      timeoutMs: runTimeout,
                      panSteps: this.config.panSteps,
                      panSettleMs: this.config.panSettleMs,
                      repeatRuns: this.config.repeatRuns,
                    });
                    console.log(
                      `    ${phase} done in ${Date.now() - phaseStart}ms`,
                    );
                  } catch (e) {
                    // A later phase would run against whatever state the failed
                    // one left behind, so the whole run is discarded.
                    throw new Error(
                      `[${phase}] scenario failed (${(e as Error).message})`,
                    );
                  }
                }

                await page.waitForTimeout(settleMs);

        const metrics: Record<string, number | null> = {};
        for (const plugin of plugins) {
          metrics[plugin.name] = (await plugin.extractMetric(page)).value;
        }
        const errors = (await page.evaluate(
          "(window.__perfsense && window.__perfsense.errors) || []",
        )) as unknown;
        return {
          metrics,
          error: Array.isArray(errors) && errors.length > 0 ? errors.join("; ") : undefined,
        };
      })();
      // Closing the context on timeout rejects whatever was still in flight.
      work.catch(() => undefined);
      const { metrics, error } = await withTimeout(work, runTimeout);
      return { run: index, metrics, hostProbeMs, ...(error ? { error } : {}) };
    } catch (e) {
      return { run: index, metrics: {}, hostProbeMs, error: (e as Error).message };
    } finally {
      await context.close().catch(() => undefined);
    }
  }

  private describeRun(run: BenchmarkRun, plugins: MetricPlugin[]): string {
    if (run.error && Object.keys(run.metrics).length === 0) return `failed: ${run.error}`;
    const values = plugins
      .map((p) => {
        const v = run.metrics[p.name];
        const unit = p.meta.unit === "blocks/s" ? "blk/s" : p.meta.unit;
        return `${p.name}: ${v !== null && v !== undefined ? v.toFixed(1) : "null"}${unit}`;
      })
      .join(", ");
    return run.error ? `${values} (error: ${run.error})` : values;
  }

  async run(plugins: MetricPlugin[]): Promise<PageResult[]> {
    const { pages, runs, port } = this.config;
    const warmup = this.config.warmup ?? 0;
    const hasLocalPages = pages.some((p) => !isUrl(p));
    let server: http.Server | null = null;
    if (hasLocalPages) server = await startStaticServer(process.cwd(), port);
    const browser = await this.launch();
    const results: PageResult[] = [];
    try {
      for (const input of pages) {
        const name = isUrl(input) ? pageNameFromUrl(input) : path.basename(input);
        const url = isUrl(input)
          ? input
          : `http://127.0.0.1:${port}/${input.split(path.sep).join("/")}`;
        const approved = this.pluginsFor(name, plugins);
        console.log(`\nBenchmarking ${name} (${runs} runs) ...`);
        const pageRuns: BenchmarkRun[] = [];
        for (let i = -warmup; i < runs; i++) {
          const run = await this.measure(browser, { name, url }, approved, i + 1);
          if (i < 0) continue;
          console.log(`  run ${i + 1}/${runs} -> ${this.describeRun(run, approved)}`);
          pageRuns.push(run);
        }
        results.push({ page: name, runs: pageRuns });
      }
    } finally {
      await browser.close();
      server?.close();
    }
    return results;
  }

  /**
   * Measures two builds back to back, alternating which goes first. base[i] and
   * head[i] of the same page are run i of one pair, so host drift affects both.
   */
  async runInterleaved(
    plugins: MetricPlugin[],
    targets: Array<{ name: string; baseUrl: string; headUrl: string }>,
  ): Promise<{ base: PageResult[]; head: PageResult[] }> {
    const { runs } = this.config;
    const warmup = this.config.warmup ?? 1;
    const browser = await this.launch();
    const base: PageResult[] = [];
    const head: PageResult[] = [];
    try {
      for (const target of targets) {
        const approved = this.pluginsFor(target.name, plugins);
        console.log(`\nComparing ${target.name} (${runs} pairs, ${warmup} warm-up) ...`);
        const baseRuns: BenchmarkRun[] = [];
        const headRuns: BenchmarkRun[] = [];
        const sides = [
          { side: "base", url: target.baseUrl, out: baseRuns },
          { side: "head", url: target.headUrl, out: headRuns },
        ];
        for (let i = -warmup; i < runs; i++) {
          const order = Math.abs(i) % 2 === 0 ? sides : [sides[1], sides[0]];
          for (const { side, url, out } of order) {
            const run = await this.measure(browser, { name: target.name, url }, approved, i + 1);
            if (i < 0) continue;
            console.log(`  pair ${i + 1}/${runs} ${side} -> ${this.describeRun(run, approved)}`);
            out.push(run);
          }
        }
        base.push({ page: target.name, runs: baseRuns });
        head.push({ page: target.name, runs: headRuns });
      }
    } finally {
      await browser.close();
    }
    return { base, head };
  }
}
