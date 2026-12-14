import type { MetricPlugin } from '@perfsense/core';
import { TTFB } from './TTFB';
import { FCP } from './FCP';
import { LCP } from './LCP';
import { LoadTime, PageCounter, PageHeap, UserTimingMeasure } from './userland';

/**
 * Every metric the core package can measure, keyed by lowercase name so lookups
 * are case-insensitive. Shared by the benchmark, check, and report commands so
 * the set of known metrics lives in one place.
 */
export const CORE_PLUGIN_REGISTRY: Record<string, new () => MetricPlugin> = {
  ttfb: TTFB,
  fcp: FCP,
  lcp: LCP,
  loadtime: LoadTime,
  pageheap: PageHeap
};

/** Builds `measure:<name>` and `count:<name>` plugins; null for any other name. */
export function createNamedPlugin(metric: string): MetricPlugin | null {
  const match = /^(measure|count):(.+)$/.exec(metric);
  if (!match) return null;
  return match[1] === 'measure'
    ? new UserTimingMeasure(metric, match[2])
    : new PageCounter(metric, match[2]);
}
