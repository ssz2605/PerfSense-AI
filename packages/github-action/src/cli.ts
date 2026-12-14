import { spawnSync } from 'child_process';

/**
 * Runs a PerfSense CLI command and returns its stdout.
 *
 * `report` and `check` exit 1 to say "regression found", which is a result, not
 * a failure: treating it as one failed warn-only workflows and lost the PR
 * comment. No shell is involved, so inputs are passed through literally.
 */
export function captureCli(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf-8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (result.error) throw result.error;
  const finished = result.status === 0 || (result.status === 1 && result.stdout.trim() !== '');
  if (!finished) {
    throw new Error(`${command} ${args[0]} failed with exit code ${result.status}`);
  }
  return result.stdout;
}
