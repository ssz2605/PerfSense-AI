import { describe, it, expect } from 'vitest';
import { gitBlame } from './index';
import path from 'path';

describe('gitBlame', () => {
  it('returns null for non-existent file', () => {
    const result = gitBlame('nonexistent.ts', 1, process.cwd());
    expect(result).toBeNull();
  });

  it('can blame itself in the perfsense repo', () => {
    const thisFile = path.join(__dirname, 'index.ts');
    const result = gitBlame(thisFile, 1, process.cwd());
    if (result) {
      expect(result).toHaveProperty('commit');
      expect(result).toHaveProperty('author');
      expect(result).toHaveProperty('line');
      expect(result.confidence).toBe('exact');
    }
  });
});

describe('gitBlame commit message', () => {
  it('reports the commit subject, not the blamed line of source', () => {
    const fs = require('fs');
    const os = require('os');
    const { execFileSync } = require('child_process');
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'perfsense-blame-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    try {
      git('init', '-q');
      fs.writeFileSync(path.join(repo, 'a.js'), 'const x = 1;\n');
      git('add', 'a.js');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'add constant');
      expect(gitBlame('a.js', 1, repo)!.message).toBe('add constant');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
