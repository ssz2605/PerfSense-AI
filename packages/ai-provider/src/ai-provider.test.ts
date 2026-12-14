import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { buildSystemPrompt, parseAIResponse, generateAIAnalysis, buildEvidenceBriefing, buildOllamaUserMessage, analyzeRegression } from './index';
import type { CorrelationResult } from '@perfsense/correlation-engine';

const mockCorrelation: CorrelationResult = {
  metrics: {
    playbackLatency: {
      regression: { metric: 'playbackLatency', baselineMedian: 2.8, currentMedian: 38.9, deltaPercent: 1289, pValue: 0.0001, effectSize: 1.0, confidenceInterval: [35, 42] },
      evidence: [],
      likelyCause: { description: 'Main thread blocked 42ms', source: 'audio-engine.js:87', confidence: 'direct' as any, evidenceIds: ['trace-1'] },
      filteredEvidence: 0,
    },
  },
  crossMetricCauses: [],
  summary: { totalRegressions: 1, metricsWithCause: 1, metricsInconclusive: 0 },
};

/** A regression the correlation engine could not attribute to any changed file. */
const unattributedCorrelation: CorrelationResult = {
  metrics: {
    projectLoadTime: {
      regression: { metric: 'projectLoadTime', baselineMedian: 11696.8, currentMedian: 13997.2, deltaPercent: 19.7, pValue: 0.009, effectSize: 0.4, confidenceInterval: [11000, 14000] },
      evidence: [],
      likelyCause: null,
      filteredEvidence: 0,
    },
  },
  crossMetricCauses: [],
  summary: { totalRegressions: 1, metricsWithCause: 0, metricsInconclusive: 1 },
};

describe('buildSystemPrompt', () => {
  it('returns a string with correlation data embedded', () => {
    const prompt = buildSystemPrompt(mockCorrelation, { commit: 'abc123', message: 'fix', author: 'dev', filesChanged: ['a.ts'] });
    expect(prompt).toContain('playbackLatency');
    expect(prompt).toContain('abc123');
  });
});

describe('evidence briefing', () => {
  it('reports the attribution tier and location when a cause was found', () => {
    const briefing = buildEvidenceBriefing(mockCorrelation);
    expect(briefing).toContain('playbackLatency');
    expect(briefing).toContain('direct');
    expect(briefing).toContain('audio-engine.js');
    expect(briefing).not.toContain('none established');
  });

  it('states plainly that no code-path evidence exists when there is no cause', () => {
    const briefing = buildEvidenceBriefing(unattributedCorrelation);
    expect(briefing).toContain('projectLoadTime');
    expect(briefing).toContain('`none`');
    expect(briefing).toContain('no changed file was found on the measured code path');
  });

  it('forbids inventing a cause and separates significance from causation', () => {
    const prompt = buildSystemPrompt(unattributedCorrelation, { commit: 'abc', message: '', author: '', filesChanged: ['js/loader.js'] });
    // The absence of evidence must be stated as an input, not inferred.
    expect(prompt).toContain('`none`');
    expect(prompt).toContain('no direct code-path correlation was established');
    expect(prompt).toContain('do NOT invent a root cause');
    expect(prompt).toContain('do NOT claim or imply that this PR caused the regression');
    expect(prompt).toContain('measurement or environment differences are possible');
    expect(prompt).toContain('Statistical significance is NOT causal evidence');
    expect(prompt).toContain('Mann-Whitney');
    // The changed-files list is still supplied, but is not enough on its own.
    expect(prompt).toContain('js/loader.js');
  });

  it('permits naming the file when direct evidence exists', () => {
    const prompt = buildSystemPrompt(mockCorrelation, { commit: 'abc', message: '', author: '', filesChanged: ['js/loader.js'] });
    expect(prompt).toContain('Evidence Level');
    expect(prompt).toContain('you may name the attributed file/line');
  });

  it('carries the tier and the rules into the ollama user turn', () => {
    const message = buildOllamaUserMessage({
      correlation: unattributedCorrelation,
      gitContext: { commit: 'abc', message: '', author: '', filesChanged: [] },
      systemPrompt: '',
    });
    expect(message).toContain('`none`');
    expect(message).toContain('Statistical significance is NOT causal evidence');
  });

  it('still carries the rules when the prompt template is unavailable', () => {
    // `build` must copy src/prompts into dist; if that ever regresses, the
    // template silently disappears at runtime. The fallback must not silently
    // drop the evidence level with it.
    const resolved = path.resolve(__dirname, 'prompts', 'regression-analysis.md');
    const backup = fs.readFileSync(resolved);
    fs.rmSync(resolved);
    try {
      const prompt = buildSystemPrompt(unattributedCorrelation, {
        commit: 'abc',
        message: '',
        author: '',
        filesChanged: ['js/loader.js'],
      });
      expect(prompt).toContain('`none`');
      expect(prompt).toContain('Statistical significance is NOT causal evidence');
      expect(prompt).toContain('do NOT invent a root cause');
      expect(prompt).toContain('projectLoadTime');
    } finally {
      fs.writeFileSync(resolved, backup);
    }
  });
});

describe('parseAIResponse', () => {
  it('parses explanation text', () => {
    const result = parseAIResponse('This is an analysis of the regression.');
    expect(result.explanation).toBe('This is an analysis of the regression.');
    expect(result.suggestions).toEqual([]);
  });

  it('extracts numbered suggestions', () => {
    const text = '## Suggestions\n1. Move layout calculation to rAF\n2. Pre-allocate audio buffers';
    const result = parseAIResponse(text);
    expect(result.suggestions.length).toBeGreaterThan(0);
  });
});

describe('generateAIAnalysis', () => {
  it('returns null when no API key and not ollama', async () => {
    const result = await generateAIAnalysis(mockCorrelation, { commit: 'abc', message: 'test', author: 'dev', filesChanged: [] }, { provider: 'openai', apiKey: '', model: 'gpt-4o-mini' });
    expect(result).toBeNull();
  });

  it('returns null when no API key via env fallback', async () => {
    const oldKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const result = await generateAIAnalysis(mockCorrelation, { commit: 'abc', message: 'test', author: 'dev', filesChanged: [] }, { provider: 'openai', model: 'gpt-4o-mini' });
    expect(result).toBeNull();
    if (oldKey) process.env.OPENAI_API_KEY = oldKey;
  });
});

describe('AI request failure reporting', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const ctx = { commit: 'abc', message: 'test', author: 'dev', filesChanged: ['a.ts'] };

  it('surfaces the HTTP status when the provider answers with an error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
    }));
    await expect(
      generateAIAnalysis(mockCorrelation, ctx, { provider: 'ollama', model: 'llama3.1:8b' }),
    ).rejects.toThrow('Ollama API error: HTTP 500 Internal Server Error');
  });

  it('reports a timeout as a timeout, not as a generic failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(
      Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }),
    ));
    await expect(
      generateAIAnalysis(mockCorrelation, ctx, { provider: 'ollama', model: 'llama3.1:8b' }),
    ).rejects.toThrow('AI request timed out after 60s');
  });

  it('passes an abort signal to every provider call', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        choices: [{ message: { content: 'explanation' } }],
        content: [{ text: 'explanation' }],
        message: { content: 'explanation' },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const configs: Array<Parameters<typeof generateAIAnalysis>[2]> = [
      { provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini' },
      { provider: 'anthropic', apiKey: 'sk-test', model: 'claude-3-haiku-20240307' },
      { provider: 'ollama', model: 'llama3.1:8b' },
    ];
    for (const config of configs) {
      await generateAIAnalysis(mockCorrelation, ctx, config);
      const call = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
      expect((call[1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
    }
  });
});

describe('provider key isolation', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('never sends one vendor\'s key to another', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('OPENAI_API_KEY', 'openai-secret');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    const result = await generateAIAnalysis(
      mockCorrelation,
      { commit: 'abc', message: 'test', author: 'dev', filesChanged: [] },
      { provider: 'anthropic', model: '' },
    );
    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('untrusted model output and transient failures', () => {
  const input = {
    correlation: { metrics: { LCP: { likelyCause: { source: 'src/render.ts' } } } },
    gitContext: { commit: '', message: '', author: '', filesChanged: ['src/app.ts'] },
    systemPrompt: 'x',
  } as never;
  const config = { provider: 'openai' as const, apiKey: 'k', model: 'm' };
  const reply = (status: number, content = '') =>
    new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status,
      headers: { 'retry-after': '0.001' },
    });

  it('rejects an empty answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(200, '   ')));
    await expect(analyzeRegression(input, config)).rejects.toThrow(/empty/);
    vi.unstubAllGlobals();
  });

  it('flags a file the evidence never mentioned', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(200, 'src/render.ts is fine, blame src/invented.ts')));
    const out = await analyzeRegression(input, config);
    expect(out.explanation).toContain('names src/invented.ts.');
    expect(out.confidence).toBe('low');
    vi.unstubAllGlobals();
  });

  it('retries a rate limit, then gives up with the status', async () => {
    const ok = vi.fn().mockResolvedValueOnce(reply(429)).mockResolvedValueOnce(reply(200, 'fine'));
    vi.stubGlobal('fetch', ok);
    expect((await analyzeRegression(input, config)).explanation).toBe('fine');
    const down = vi.fn(async () => reply(503));
    vi.stubGlobal('fetch', down);
    await expect(analyzeRegression(input, config)).rejects.toThrow(/503/);
    expect(down).toHaveBeenCalledTimes(3);
    vi.unstubAllGlobals();
  });
});
