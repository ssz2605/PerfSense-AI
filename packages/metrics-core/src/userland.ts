import type { Page } from 'playwright';
import type { MetricPlugin, MetricMeta, MetricValue } from '@perfsense/core';

/**
 * Metrics any web app can publish with standard APIs, with no PerfSense-specific
 * code in the app.
 */

/** `measure:<name>` — total duration of the User Timing measures with that name. */
export class UserTimingMeasure implements MetricPlugin {
  readonly meta: MetricMeta = { unit: 'ms', lowerIsBetter: true, type: 'duration' };
  constructor(readonly name: string, private readonly measure: string) {}

  async setupPage(): Promise<void> {}

  async extractMetric(page: Page): Promise<MetricValue> {
    const value = await page.evaluate((measure: string) => {
      const entries = performance.getEntriesByName(measure, 'measure');
      return entries.length === 0 ? null : entries.reduce((sum, e) => sum + e.duration, 0);
    }, this.measure);
    return { name: this.name, value, meta: this.meta };
  }
}

/**
 * `count:<name>` — `window.__perfsenseCounters[name]`. A deterministic counter
 * for fingerprinting an optimization: list it under `exactMetrics`.
 */
export class PageCounter implements MetricPlugin {
  readonly meta: MetricMeta = { unit: '', lowerIsBetter: true, type: 'count' };
  constructor(readonly name: string, private readonly counter: string) {}

  async setupPage(): Promise<void> {}

  async extractMetric(page: Page): Promise<MetricValue> {
    const value = await page.evaluate((counter: string) => {
      const v = (window as any).__perfsenseCounters?.[counter];
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    }, this.counter);
    return { name: this.name, value, meta: this.meta };
  }
}

/** `loadTime` — navigation start to the end of the load event. */
export class LoadTime implements MetricPlugin {
  readonly name = 'loadTime';
  readonly meta: MetricMeta = { unit: 'ms', lowerIsBetter: true, type: 'duration' };

  async setupPage(): Promise<void> {}

  async extractMetric(page: Page): Promise<MetricValue> {
    const value = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      return nav && nav.loadEventEnd > 0 ? nav.loadEventEnd - nav.startTime : null;
    });
    return { name: this.name, value, meta: this.meta };
  }
}

/** `pageHeap` — JS heap after garbage collection, once the page has settled. */
export class PageHeap implements MetricPlugin {
  readonly name = 'pageHeap';
  readonly meta: MetricMeta = { unit: 'B', lowerIsBetter: true, type: 'count' };

  async setupPage(): Promise<void> {}

  async extractMetric(page: Page): Promise<MetricValue> {
    const value = await page.evaluate(async () => {
      const w = window as any;
      const memory = (performance as any).memory;
      if (!memory || typeof w.gc !== 'function') return null;
      for (let i = 0; i < 3; i++) {
        w.gc();
        await new Promise((r) => setTimeout(r, 100));
      }
      return (performance as any).memory.usedJSHeapSize as number;
    });
    return { name: this.name, value, meta: this.meta };
  }
}
