/**
 * The action as an external repository would run it: a git project of its own,
 * two commits, the built CLI and a real browser. Only GitHub is absent.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
// @ts-expect-error plain JavaScript module
import { main, jobExitCode, resolveBase } from "./main.mjs";

let repo: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd: repo,
    encoding: "utf-8",
  }).trim();
const page = (renders: number) =>
  `<script>window.__perfsenseCounters={renders:${renders}}</script>`;

async function action(extra: Record<string, string>) {
  const output = path.join(repo, "..", `${path.basename(repo)}-output`);
  fs.writeFileSync(output, "");
  const code = await main({
    ...process.env,
    GITHUB_WORKSPACE: repo,
    GITHUB_EVENT_PATH: "",
    GITHUB_STEP_SUMMARY: "",
    GITHUB_OUTPUT: output,
    INPUT_SERVE_DIR: "site",
    ...extra,
  });
  return { code, output: fs.readFileSync(output, "utf-8") };
}

describe("job result", () => {
  it.each([
    ["pass", false, 0], ["pass", true, 0],
    ["regression", false, 0], ["regression", true, 1],
    ["incomplete", false, 0], ["incomplete", true, 1],
  ])("%s with fail-on-regression=%s exits %i", (verdict, fail, code) => {
    expect(jobExitCode(verdict, fail)).toBe(code);
  });
});

describe("action in an external repository", () => {
  beforeAll(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "perfsense-action-"));
    git("init", "-q");
    fs.mkdirSync(path.join(repo, "site"));
    fs.writeFileSync(path.join(repo, "site", "index.html"), page(3));
    fs.writeFileSync(
      path.join(repo, "perfsense.config.json"),
      JSON.stringify({
        pages: ["index.html"],
        metrics: ["count:renders"],
        exactMetrics: ["count:renders"],
        settleMs: 50,
      }),
    );
    git("add", "-A");
    git("commit", "-qm", "base");
  });

  afterAll(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("rejects a base-ref that could be read as an option", () => {
    expect(() => resolveBase(repo, "--upload-pack=x", null)).toThrow(/invalid/);
    expect(() => resolveBase(repo, "no-such-ref", null)).toThrow(/not available/);
  });

  it("passes an unchanged page, then warns or fails on a regression", async () => {
    git("commit", "-qm", "noop", "--allow-empty");
    const same = await action({ INPUT_FAIL_ON_REGRESSION: "true" });
    expect(same.code).toBe(0);
    expect(same.output).toContain("verdict=pass");

    fs.writeFileSync(path.join(repo, "site", "index.html"), page(40));
    git("commit", "-qam", "regress");
    const log = vi.spyOn(console, "log");
    const warn = await action({ INPUT_FAIL_ON_REGRESSION: "false" });
    expect(warn.code).toBe(0);
    expect(warn.output).toContain("verdict=regression");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("::warning::"));
    const fail = await action({ INPUT_FAIL_ON_REGRESSION: "true" });
    expect(fail.code).toBe(1);
    // The temporary base checkout is gone again.
    expect(git("worktree", "list").split("\n")).toHaveLength(1);
  }, 180000);

  it("fails in either mode when nothing could be run", async () => {
    await expect(action({ INPUT_CONFIG: "missing.json" })).rejects.toThrow(/did not produce a report/);
  }, 60000);
});
