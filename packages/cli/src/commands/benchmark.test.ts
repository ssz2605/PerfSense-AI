import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parseArgs } from './benchmark';

describe('benchmark config', () => {
  it('passes the scenario tuning options through to the driver', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'perfsense-cfg-')), 'c.json');
    fs.writeFileSync(file, JSON.stringify({ pages: ['a.html'], repeatRuns: 3, panSteps: 8, panSettleMs: 50 }));
    expect(parseArgs(['--config', file])).toMatchObject({ repeatRuns: 3, panSteps: 8, panSettleMs: 50 });
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });
});
