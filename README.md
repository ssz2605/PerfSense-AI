# PerfSense

Did this change make the application slower, heavier, or undo an optimization?

PerfSense loads a web app in Chromium, measures it repeatedly, and compares the change with its
base revision. AI is optional and never decides a verdict.

> **Status (December 2026): pre-release, not production ready.** It is tested on Windows against
> local projects and Music Blocks. The GitHub Action and CI workflow have **not yet run on
> GitHub**. See [Known limitations](#known-limitations) and
> [the audit](docs/AUDIT-2026-12.md).

## Verdicts

| Verdict | Exit code | Meaning |
|---|---:|---|
| `pass` | 0 | Every approved cell was compared and none regressed |
| `regression` | 1 | A cell is `REGRESSION` or `CHANGED` |
| `incomplete` | 2 | Something could not be compared. **This is not a pass** |

`incomplete` covers a missing measurement, a failed or timed-out run, no baseline, a baseline from
another PerfSense revision or machine, and a baseline older than 30 days. Timing cells that fail
to certify for those reasons still report a regression when they are clearly worse.

`compare`, `report` and `check` share one comparison, so they cannot disagree.

## Quick start

Requires Node 22 and pnpm 12.

```bash
pnpm install
pnpm build
pnpm --filter @perfsense/driver-playwright exec playwright install chromium
```

PerfSense is not published to npm. Run the CLI as `node packages/cli/dist/index.js`, shown below
as `perfsense`.

```bash
# Compare two checkouts of your app (recommended)
perfsense compare --config perfsense.config.json --base-dir ../base --head-dir . --out report

# Or two servers you already run
perfsense compare --config perfsense.config.json --base-url http://localhost:3000 --head-url http://localhost:3001
```

## Configuration

```json
{
  "pages": ["index.html"],
  "metrics": ["loadTime", "lcp", "measure:startup", "count:renders", "pageHeap"],
  "exactMetrics": ["count:renders"],
  "runs": 7,
  "runTimeoutMs": 60000,
  "thresholds": {
    "measure:startup": { "warning": 15, "fail": 30, "minAbsDelta": 5 }
  }
}
```

| Key | Meaning |
|---|---|
| `pages` | Paths relative to the served directory, or URLs |
| `metrics` | See below |
| `exactMetrics` | Deterministic counters. Any movement is `CHANGED` |
| `exactTolerance` | Allowed difference per exact metric (default 0) |
| `runs` | Pairs per page. Default 7; `compare` raises anything below 6 |
| `warmup` | Discarded runs per side (default 1 in `compare`) |
| `settleMs`, `runTimeoutMs`, `runTimeouts` | Waiting and time limits |
| `thresholds` | Percent `warning` and `fail`; optional `minAbsDelta` in the metric's unit, `maxStatus`, `severe` |
| `matrix` | `"musicblocks"`, `"none"`, or a list of fixture contracts. Defaults to Music Blocks only for `?mbPerf=1` pages |
| `fixtures`, `scenarios` | Files to open and phases to run (Music Blocks) |

Default thresholds are 10% warning and 25% fail; TTFB 10/30; FCP and LCP 5/10.

### Metrics

| Name | Measures |
|---|---|
| `ttfb`, `fcp`, `lcp` | Standard web timings (ms) |
| `loadTime` | Navigation start to end of the load event (ms) |
| `pageHeap` | JS heap after garbage collection (bytes) |
| `measure:<name>` | Your `performance.measure("<name>", ...)` (ms) |
| `count:<name>` | `window.__perfsenseCounters["<name>"]`; pair it with `exactMetrics` to guard an optimization |

Music Blocks metrics come from `@perfsense/metrics-musicblocks` through the app's `window.__mb`
bridge. Its latency cells measure how late a scheduled callback fired, and `exportRetainedHeap`
measures heap still held after two further exports.

## How a comparison works

1. Base and head are served and measured **in the same job, in alternating pairs**, so a slow or
   throttled host affects both sides.
2. Timing and memory cells use a paired signed-rank test plus the percentage threshold and a
   per-metric noise floor. A change that is large but not significant is a warning.
3. Exact cells compare values.
4. A timing regression must reproduce in a second set of pairs (`--no-confirm` disables this).
5. The report warns when the host's own speed varied by 1.5x or more.

Failed runs are recorded with their error. A metric that the base produced and the head did not
never counts as unchanged.

## Stored baselines

`compare` is preferred. A stored baseline is measured on one day and machine and compared on
another, so it can show that something got worse but often cannot certify that nothing did.

```bash
export PERFSENSE_REF=$(git -C /path/to/perfsense rev-parse --short HEAD)
perfsense benchmark --config perfsense.config.json --out results.json
perfsense baseline save --from results.json --out baseline.json --config perfsense.config.json
perfsense baseline validate --baseline baseline.json

# later, after changing the app
perfsense benchmark --config perfsense.config.json --out results.json
perfsense report --baseline baseline.json --current results.json --config perfsense.config.json
perfsense check  --baseline baseline.json --current results.json --config perfsense.config.json
```

A baseline is compatible when `PERFSENSE_REF` matches (without it every result is `incomplete`),
the machine matches, and it is under 30 days old. After upgrading PerfSense, change the pinned
revision and recapture the baseline **in the same change**.

`check --tripwire-only` asks only whether Music Blocks' audio scheduler seam is still alive.

## GitHub Action

```yaml
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  perf:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: ssz2605/PerfSense-AI/packages/github-action@<commit-sha>
        with:
          config: perfsense.config.json
          fail-on-regression: 'false'
```

The action builds PerfSense from its own checkout, checks out the pull request base beside the
head, runs `compare`, writes the job summary, posts or updates one comment, and uploads the report
and raw runs as an artifact. No stored baseline is involved. Pin to a commit SHA.

| Input | Default | Meaning |
|---|---|---|
| `config` | `perfsense.config.json` | Read from the head checkout |
| `base-ref` | PR base, else `HEAD~1` | Revision to compare against |
| `build-command` | | Run in both checkouts before measuring |
| `serve-dir` | `.` | Directory served from each checkout |
| `runs` | from config | Pairs per page |
| `fail-on-regression` | `false` | See below |
| `api-key`, `ai-provider`, `ai-model` | | Optional AI text |

Outputs: `verdict`, `report-dir`.

| | `pass` | `regression` | `incomplete` |
|---|---|---|---|
| warn-only | success | success + warning | success + warning |
| `fail-on-regression: 'true'` | success | **failure** | **failure** |

If PerfSense cannot produce a report at all, the job fails in both modes. Pull requests from forks
get a read-only token, so no comment is posted; the job summary still has the report. The action
runs the pull request's code and `build-command`, so do not use it with `pull_request_target`.

## AI analysis (optional)

`--ai-provider openai|anthropic|ollama` with `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`. Each provider
reads only its own key. Without a key, detection and reporting work unchanged. Requests time out
after 60 s and retry twice on 429 or 5xx. Empty answers are rejected, and file names the evidence
never mentioned are flagged. The text is labelled unverified; it can still be wrong.

Evidence is the git diff from the merge base, source maps when `--source-maps` is given, and git
blame. Overlap between a change and a slow metric is a lead, not proof of cause.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Everything `incomplete`, "Not compared" | Baseline and run used different `PERFSENSE_REF`. Recapture, or use `compare` |
| `NO_BASELINE` on every cell | Baseline was saved without `--config` |
| "No measurements for: page" | The page failed, timed out, or emits none of the configured metrics. Read the run errors above it |
| Host-speed warning, noisy timings | Plug in the laptop, close other load, or raise `runs` |
| "unknown metric" | See the metric table; custom names need `measure:` or `count:` |
| Base revision "not available" in CI | Use `fetch-depth: 0` |

## Known limitations

- The action and CI workflow have not been executed on GitHub; Linux is unverified.
- Chromium only. Timings from shared runners are noisy, and there is no correction for testing
  many metrics at once, so expect occasional warnings on unchanged code.
- Small timing regressions, roughly under the threshold or noise floor, are not detected.
- An optimization is only protected if some metric observes its effect.
- `compare` serves static files. Apps with a backend need `--base-url` and `--head-url`.
- The Music Blocks contract is built in and depends on its `?mbPerf=1` bridge.

## Development

```bash
pnpm build && pnpm lint && pnpm test
```

Packages: `core`, `statistics`, `metrics-core`, `metrics-musicblocks`, `benchmark-matrix`,
`driver-playwright`, `evidence-git-diff`, `correlation-engine`, `source-mapper`, `git-blame`,
`ai-provider`, `reporter-github`, `github-action`, `cli`.

A custom metric is a `MetricPlugin` (`setupPage`, `extractMetric`) added to a registry; most apps
need only `measure:` and `count:`.
