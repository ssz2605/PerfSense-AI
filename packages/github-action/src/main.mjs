/**
 * The action: check out the base revision beside the head, measure both in this
 * job, comment, and turn the verdict into the job's result.
 *
 * Plain Node with no dependencies, so it runs as checked out.
 */
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const MARKER = "<!-- perfsense-report -->";
const VERDICTS = { 0: "pass", 1: "regression", 2: "incomplete" };

/** Runs without a shell, so inputs are passed through literally. */
function git(cwd, ...args) {
  return spawnSync("git", args, { cwd, encoding: "utf-8" });
}

export function resolveBase(workspace, requested, event) {
  const wanted = requested || event?.pull_request?.base?.sha || "HEAD~1";
  if (wanted.startsWith("-")) throw new Error(`invalid base-ref "${wanted}"`);
  const find = (ref) => git(workspace, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
  let found = find(wanted);
  if (found.status !== 0) {
    // Shallow checkouts do not have the base commit yet.
    git(workspace, "fetch", "--no-tags", "--depth=1", "origin", wanted);
    found = find(wanted);
    if (found.status !== 0) found = find("FETCH_HEAD");
  }
  if (found.status !== 0) {
    throw new Error(`base revision "${wanted}" is not available; check out with fetch-depth: 0`);
  }
  return found.stdout.trim();
}

/**
 * Warn-only reports and succeeds. `fail-on-regression` fails on anything that
 * is not a pass, because an unmeasured change has not been shown to be safe.
 */
export function jobExitCode(verdict, failOnRegression) {
  return failOnRegression && verdict !== "pass" ? 1 : 0;
}

async function comment(env, event, body) {
  const number = event?.pull_request?.number;
  const token = env.INPUT_GITHUB_TOKEN;
  if (!number || !token) return;
  const api = `${env.GITHUB_API_URL || "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}`;
  const call = (url, method, payload) =>
    fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: payload && JSON.stringify(payload),
    });
  try {
    const list = await call(`${api}/issues/${number}/comments?per_page=100`, "GET");
    const previous = list.ok ? (await list.json()).find((c) => c.body?.startsWith(MARKER)) : undefined;
    const text = { body: `${MARKER}\n${body}`.slice(0, 65000) };
    const sent = previous
      ? await call(`${api}/issues/comments/${previous.id}`, "PATCH", text)
      : await call(`${api}/issues/${number}/comments`, "POST", text);
    // Forks get a read-only token. The report is still in the job summary.
    if (!sent.ok) console.log(`::warning::PerfSense could not post its comment (HTTP ${sent.status})`);
  } catch (err) {
    console.log(`::warning::PerfSense could not post its comment (${err.message})`);
  }
}

export async function main(env = process.env) {
  const workspace = path.resolve(env.GITHUB_WORKSPACE || process.cwd());
  const event =
    env.GITHUB_EVENT_PATH && fs.existsSync(env.GITHUB_EVENT_PATH)
      ? JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, "utf-8"))
      : null;
  const temp = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), "perfsense-"));
  const baseDir = path.join(temp, "base");
  const outDir = path.join(temp, "report");
  const cli =
    env.PERFSENSE_CLI ||
    fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));

  const base = resolveBase(workspace, env.INPUT_BASE_REF, event);
  const added = git(workspace, "worktree", "add", "--detach", baseDir, base);
  if (added.status !== 0) throw new Error(`could not check out ${base}: ${added.stderr}`);

  try {
    const serve = env.INPUT_SERVE_DIR || ".";
    const build = env.INPUT_BUILD_COMMAND;
    for (const dir of build ? [workspace, baseDir] : []) {
      const built = spawnSync(build, { cwd: dir, shell: true, stdio: "inherit" });
      if (built.status !== 0) throw new Error(`build-command failed in ${dir}`);
    }

    const args = [
      cli, "compare",
      "--config", path.resolve(workspace, env.INPUT_CONFIG || "perfsense.config.json"),
      "--base-dir", path.join(baseDir, serve),
      "--head-dir", path.join(workspace, serve),
      "--out", outDir,
      "--repository", workspace,
      "--base-ref", base,
    ];
    if (env.INPUT_RUNS) args.push("--runs", env.INPUT_RUNS);
    const childEnv = { ...env };
    if (env.INPUT_API_KEY) {
      const provider = env.INPUT_AI_PROVIDER || "openai";
      args.push("--ai-provider", provider);
      if (env.INPUT_AI_MODEL) args.push("--ai-model", env.INPUT_AI_MODEL);
      // In the environment, not in argv where process listings would show it.
      childEnv[provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"] = env.INPUT_API_KEY;
    }
    const run = spawnSync(process.execPath, args, { cwd: workspace, env: childEnv, stdio: "inherit" });

    const reportFile = path.join(outDir, "report.md");
    // No report means PerfSense itself did not work. That fails in either mode.
    if (!(run.status in VERDICTS) || !fs.existsSync(reportFile)) {
      throw new Error(`PerfSense did not produce a report (exit ${run.status})`);
    }
    const verdict = VERDICTS[run.status];
    const report = fs.readFileSync(reportFile, "utf-8");
    if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, report + "\n");
    if (env.GITHUB_OUTPUT) {
      fs.appendFileSync(env.GITHUB_OUTPUT, `verdict=${verdict}\nreport-dir=${outDir}\n`);
    }
    await comment(env, event, report);
    if (verdict !== "pass") console.log(`::warning::PerfSense verdict: ${verdict}`);
    return jobExitCode(verdict, env.INPUT_FAIL_ON_REGRESSION === "true");
  } finally {
    git(workspace, "worktree", "remove", "--force", baseDir);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => (process.exitCode = code),
    (err) => {
      console.log(`::error::PerfSense: ${err.message}`);
      process.exitCode = 1;
    },
  );
}
