import { describe, it, expect } from 'vitest';
import { captureCli } from './cli';

const node = process.execPath;

describe('captureCli', () => {
  it('returns the report when the CLI exits 1 to signal a regression', () => {
    expect(captureCli(node, ['-e', 'process.stdout.write("report"); process.exit(1)'], '.')).toBe('report');
  });

  it('throws when the CLI crashes without producing output', () => {
    expect(() => captureCli(node, ['-e', 'process.exit(1)'], '.')).toThrow(/exit/);
  });

  it('passes arguments without a shell, so they cannot inject commands', () => {
    const arg = 'x" && echo injected "';
    expect(captureCli(node, ['-e', 'process.stdout.write(process.argv[1])', arg], '.')).toBe(arg);
  });
});
