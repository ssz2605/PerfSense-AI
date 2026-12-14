import type { MetricPlugin } from "@perfsense/core";
import { CORE_PLUGIN_REGISTRY, createNamedPlugin } from "@perfsense/metrics-core";
import { MUSICBLOCKS_PLUGIN_REGISTRY } from "@perfsense/metrics-musicblocks";
import { getFixtureContract } from "@perfsense/benchmark-matrix";
import { isUrl, pageNameFromUrl } from "@perfsense/driver-playwright";

const REGISTRY: Record<string, new () => MetricPlugin> = {
  ...CORE_PLUGIN_REGISTRY,
  ...MUSICBLOCKS_PLUGIN_REGISTRY,
};

export function pageNameOf(page: string): string {
  return isUrl(page) ? pageNameFromUrl(page) : page.split(/[\\/]/).pop() ?? page;
}

/**
 * The plugins a capture needs: the configured metrics, plus every metric the
 * matrix requires for the configured pages. A required cell must not go missing
 * only because a config file predates it.
 */
export function resolvePlugins(metrics: string[], pages: string[]): MetricPlugin[] {
  const wanted = new Map(metrics.map((m) => [m.toLowerCase(), m]));
  for (const page of pages) {
    for (const metric of getFixtureContract(pageNameOf(page))?.requiredMetrics ?? []) {
      if (!wanted.has(metric.toLowerCase())) wanted.set(metric.toLowerCase(), metric);
    }
  }
  return [...wanted.values()].map((name) => {
    const Cls = REGISTRY[name.toLowerCase()];
    const plugin = Cls ? new Cls() : createNamedPlugin(name);
    if (!plugin) {
      throw new Error(
        `unknown metric "${name}". Available: ${Object.keys(REGISTRY).join(", ")}, measure:<name>, count:<name>`,
      );
    }
    return plugin;
  });
}
