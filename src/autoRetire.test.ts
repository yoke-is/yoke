import { describe, expect, it } from "vitest";
import { DEFAULT_DELAY_MS, clockKey, loadAutoRetire, observe, retiresIn, shortTime, type AutoRetire } from "./autoRetire";
import type { AgentState } from "./logic";

const H = 3600_000;
const fresh = (): AutoRetire => ({ on: true, delayMs: 2 * H, idleSince: new Map(), kept: new Set() });
const agent = (name: string, extra: Partial<AgentState> = {}): AgentState => ({ name, role: "eng", state: "idle", active: null, ...extra });

describe("auto-retire", () => {
  it("retires an idle agent once it has been idle for the whole delay, not before", () => {
    const s = fresh();
    expect(observe(s, "p", [agent("rev")], 0)).toEqual([]);
    expect(retiresIn(s, "p", "rev", 80 * 60_000)).toBe(40 * 60_000);
    expect(observe(s, "p", [agent("rev")], 2 * H - 1)).toEqual([]);
    expect(observe(s, "p", [agent("rev")], 2 * H)).toEqual(["rev"]);
  });

  it("starts the clock over on any work: busy, a ticket, a queue or a hold", () => {
    for (const work of [{ state: "busy" }, { active: "t1" }, { queued: 1 }, { blocked: "login" }, { state: "paused" }]) {
      const s = fresh();
      observe(s, "p", [agent("rev")], 0);
      expect(observe(s, "p", [agent("rev", work)], H)).toEqual([]);
      expect(retiresIn(s, "p", "rev", H)).toBeNull();
      observe(s, "p", [agent("rev")], H + 1);
      expect(observe(s, "p", [agent("rev")], 3 * H)).toEqual([]);
      expect(observe(s, "p", [agent("rev")], 3 * H + 1)).toEqual(["rev"]);
    }
  });

  it("never retires the Concierge or a kept agent, and nothing when it's off", () => {
    const s = fresh();
    s.kept.add(clockKey("p", "pinned"));
    const list = [agent("sous", { role: "sous" }), agent("pinned")];
    observe(s, "p", list, 0);
    expect(observe(s, "p", list, 10 * H)).toEqual([]);
    expect(retiresIn(s, "p", "sous", H)).toBeNull();
    expect(retiresIn(s, "p", "pinned", H)).toBeNull();
    const off = { ...fresh(), on: false };
    observe(off, "p", [agent("rev")], 0);
    expect(observe(off, "p", [agent("rev")], 10 * H)).toEqual([]);
    expect(retiresIn(off, "p", "rev", H)).toBeNull();
  });

  it("keeps clocks per project", () => {
    const s = fresh();
    observe(s, "a", [agent("rev")], 0);
    observe(s, "b", [agent("rev")], H);
    expect(observe(s, "a", [agent("rev")], 2 * H)).toEqual(["rev"]);
    expect(observe(s, "b", [agent("rev")], 2 * H)).toEqual([]);
  });

  it("defaults to on after 2 h, and reads saved settings and pins", () => {
    expect(loadAutoRetire(undefined)).toMatchObject({ on: true, delayMs: DEFAULT_DELAY_MS });
    const saved: Record<string, string> = { "yoke.autoRetire": '{"on":false,"delayMs":3600000}', "yoke.kept": '["p:rev"]' };
    const s = loadAutoRetire({ getItem: (k) => saved[k] ?? null });
    expect([s.on, s.delayMs, s.kept.has("p:rev")]).toEqual([false, H, true]);
  });

  it("says the time left in hours and minutes, rounding up", () => {
    expect([shortTime(80 * 60_000), shortTime(2 * H), shortTime(9 * 60_000 - 1), shortTime(1)]).toEqual(["1h 20m", "2h", "9m", "1m"]);
  });
});
