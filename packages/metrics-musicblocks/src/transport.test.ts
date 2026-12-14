/**
 * The latency cells are named for lateness. They used to read the note's
 * duration, so a slower scheduler was invisible and a longer note "regressed".
 */
import { describe, it, expect } from "vitest";
import { TRANSPORT_COLLECTOR } from "./runtime";

function page() {
  let wall = 0;
  const queue = new Map<number, (t: number) => void>();
  let next = 0;
  const transport = {
    seconds: 10,
    schedule(cb: (t: number) => void, _time: number) {
      queue.set(++next, cb);
      return next;
    },
    clear(id: number) {
      queue.delete(id);
    },
    cancel() {
      queue.clear();
    },
  };
  const window: any = { __mb: { logo: { synth: { transport } } } };
  const performance = { now: () => wall };
  const Tone = { context: { lookAhead: 0.1 } };
  new Function("window", "performance", "Tone", TRANSPORT_COLLECTOR)(window, performance, Tone);
  const fire = (id: number, atMs: number) => {
    wall = atMs;
    queue.get(id)!(0);
  };
  return { transport, fire, ps: window.__perfsense };
}

describe("transport latency", () => {
  it.each([0.25, 2, 8])("is zero for an on-time note scheduled %s s ahead", (ahead) => {
    const p = page();
    const id = p.transport.schedule(() => {}, 10 + ahead);
    p.fire(id, ahead * 1000 - 100);
    expect(p.ps.transport.latencies).toEqual([0]);
  });

  it("is the time past the due moment for a late callback", () => {
    const p = page();
    const first = p.transport.schedule(() => {}, 11);
    const second = p.transport.schedule(() => {}, 12);
    p.fire(first, 900 + 35);
    p.fire(second, 1900 + 250);
    expect(p.ps.transport.latencies).toEqual([35, 250]);
    expect(p.ps.transport.onset).toBe(35);
    expect(p.ps.transport.pending).toBe(0);
  });

  it("stops waiting for cleared and cancelled notes", () => {
    const p = page();
    const first = p.transport.schedule(() => {}, 11);
    p.transport.schedule(() => {}, 12);
    p.transport.clear(first);
    expect(p.ps.transport.pending).toBe(1);
    p.transport.cancel();
    expect(p.ps.transport.pending).toBe(0);
  });
});
