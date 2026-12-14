import type { Page } from 'playwright';
import type { MetricPlugin, MetricMeta, MetricValue } from '@perfsense/core';
import { waitForRunEnd, readPerfsense } from './runtime';

const meta: MetricMeta = { unit: 'B', lowerIsBetter: true, type: 'count' };

/**
 * Heap still held after exporting three times, measured with garbage collected
 * on both sides. peakHeapDuringExport cannot see this: memory that is allocated
 * and then kept barely moves the peak.
 */
export class ExportRetainedHeap implements MetricPlugin {
  readonly name = 'exportRetainedHeap';
  readonly meta = meta;

  async setupPage(page: Page): Promise<void> {
    await page.addInitScript(() => {
      (window as any).__perfsense = (window as any).__perfsense || {};
    });
  }

  async extractMetric(page: Page): Promise<MetricValue> {
    await waitForRunEnd(page);
    const ps = await readPerfsense(page);
    return { name: this.name, value: ps.exportRetainedHeap, meta: this.meta };
  }
}
