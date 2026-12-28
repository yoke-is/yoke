import { describe, expect, it } from "vitest";
import { clockKey, foundWaiting, loadAutoRetire, observe, optIn, retireCount, retireText, retiresIn, saveAutoRetire, setDelay, shortTime, standBy, type AutoRetire } from "./autoRetire";
import type { AgentState } from "./logic";

const H = 3600_000;
const M = 60_000;
const fresh = (): AutoRetire => ({ on: true, delayMs: 2 * H, idleSince: new Map(), kept: new Set(), projects: new Set(["p", "a", "b"]) });
const agent = (name: string, extra: Partial<AgentState> = {}): AgentState => ({ name, role: "eng", state: "idle", active: null, ...extra });
/** Read the kitchen every minute from `from` to `to`, as the sweep does; what came due at the last reading. */
function watch(s: AutoRetire, list: AgentState[], from: number, to: number, project = "p", improving = false) {
  let due: string[] = [];
  for (let t = from; t <= to; t += M) due = observe(s, project, list, t, improving);
  return due;
}

describe("auto-retire", () => {
  it("retires an idle agent once it has been idle for the whole delay, not before", () => {
    const s = fresh();
    expect(watch(s, [agent("rev")], 0, 80 * M)).toEqual([]);
    expect(retiresIn(s, "p", "rev", 80 * M)).toBe(40 * M);
    expect(watch(s, [agent("rev")], 81 * M, 2 * H - M)).toEqual([]);
    expect(observe(s, "p", [agent("rev")], 2 * H)).toEqual(["rev"]);
  });

  it("starts the clock over on any work: busy, a ticket, a queue or a hold", () => {
    for (const work of [{ state: "busy" }, { active: "t1" }, { queued: 1 }, { blocked: "login" }, { state: "paused" }]) {
      const s = fresh();
      watch(s, [agent("rev")], 0, H);
      expect(observe(s, "p", [agent("rev", work)], H + M)).toEqual([]);
      expect(retiresIn(s, "p", "rev", H + M)).toBeNull();
      expect(watch(s, [agent("rev")], H + 2 * M, 3 * H + M)).toEqual([]);
      expect(observe(s, "p", [agent("rev")], 3 * H + 2 * M)).toEqual(["rev"]);
    }
  });

  it("starts over after a gap in readings that could hide work (asleep, host unreachable)", () => {
    const s = fresh();
    watch(s, [agent("rev")], 0, H);
    expect(watch(s, [agent("rev")], 3 * H, 3 * H)).toEqual([]);
    expect(retiresIn(s, "p", "rev", 3 * H)).toBe(2 * H);
  });

  it("gives a cook that left and came back under the same name a whole new delay", () => {
    const s = fresh();
    watch(s, [agent("rev")], 0, 2 * H - M);
    observe(s, "p", [], 2 * H);
    expect(watch(s, [agent("rev")], 2 * H + M, 2 * H + 2 * M)).toEqual([]);
    expect(retiresIn(s, "p", "rev", 2 * H + 2 * M)).toBe(2 * H - M);
  });

  it("never retires the Concierge or a kept agent, nor anything while off, and gives the whole delay after", () => {
    const s = fresh();
    s.kept.add(clockKey("p", "pinned"));
    s.on = false;
    const list = [agent("sous", { role: "sous" }), agent("pinned"), agent("rev")];
    expect(watch(s, list, 0, 3 * H)).toEqual([]);
    expect(retiresIn(s, "p", "sous", 3 * H)).toBeNull();
    expect(retiresIn(s, "p", "rev", 3 * H)).toBeNull();
    s.on = true;
    s.kept.delete(clockKey("p", "pinned"));
    expect(observe(s, "p", list, 3 * H + M)).toEqual([]);
    expect(retiresIn(s, "p", "pinned", 3 * H + M)).toBe(2 * H - M);
    expect(watch(s, list, 3 * H + 2 * M, 5 * H + M)).toEqual(["pinned", "rev"]);
    expect(watch(s, list, 5 * H + 2 * M, 9 * H)).toContain("rev");
    expect(observe(s, "p", list, 9 * H + M)).not.toContain("sous");
  });

  it("starts every clock over on a new delay, so a shorter one retires nobody at once", () => {
    const s = fresh();
    watch(s, [agent("rev")], 0, 90 * M);
    setDelay(s, H);
    expect(observe(s, "p", [agent("rev")], 91 * M)).toEqual([]);
    expect(retiresIn(s, "p", "rev", 91 * M)).toBe(H);
  });

  it("never retires from a project that hasn't opted in, and gives the whole delay once it does", () => {
    const s = fresh();
    s.projects = null;
    expect(watch(s, [agent("rev")], 0, 9 * H)).toEqual([]);
    s.projects = new Set(["a"]);
    expect(watch(s, [agent("rev")], 9 * H + M, 18 * H)).toEqual([]);
    expect([retiresIn(s, "p", "rev", 18 * H), foundWaiting(s, "p", "rev")]).toEqual([null, false]);
    s.projects.add("p");
    expect(watch(s, [agent("rev")], 18 * H + M, 20 * H - M)).toEqual([]);
    expect(observe(s, "p", [agent("rev")], 20 * H)).toEqual(["rev"]);
  });

  it("opts in the projects already on this Mac once, and leaves another Mac's and later ones to the person", () => {
    const store = new Map<string, string>();
    const disk = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    const here = { id: "here", kitchen: { host: "local" } }, away = { id: "away", kitchen: { host: "imac" } }, later = { id: "later", kitchen: { host: "local" } };
    const s = loadAutoRetire(disk);
    expect([...optIn(s, [here, away], disk)]).toEqual(["here"]);
    const next = loadAutoRetire(disk);
    expect([...optIn(next, [here, away, later], disk)]).toEqual(["here"]);
    next.projects!.add("away");
    next.projects!.delete("here");
    saveAutoRetire(next, disk);
    expect([...optIn(loadAutoRetire(disk), [here, away, later], disk)]).toEqual(["away"]);
  });

  it("keeps clocks per project", () => {
    const s = fresh();
    watch(s, [agent("rev")], 0, H, "a");
    watch(s, [agent("rev")], H, 2 * H, "b");
    watch(s, [agent("rev")], H + M, 2 * H - M, "a");
    expect(observe(s, "a", [agent("rev")], 2 * H)).toEqual(["rev"]);
    expect(observe(s, "b", [agent("rev")], 2 * H + M)).toEqual([]);
  });

  it("defaults to on after 2 minutes, and reads saved settings and pins", () => {
    expect(loadAutoRetire(undefined)).toMatchObject({ on: true, delayMs: 120_000 });
    const saved: Record<string, string> = { "yoke.autoRetire": '{"on":false,"delayMs":3600000}', "yoke.kept": '["p:rev"]' };
    const s = loadAutoRetire({ getItem: (k) => saved[k] ?? null });
    expect([s.on, s.delayMs, s.kept.has("p:rev")]).toEqual([false, H, true]);
  });

  it("reads the old default, which any Keep saved, as no choice, and keeps a choice of 2 h made since", () => {
    const store = new Map([["yoke.autoRetire", '{"on":true,"delayMs":7200000}']]);
    const disk = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    const s = loadAutoRetire(disk);
    expect(s.delayMs).toBe(120_000);
    setDelay(s, 7_200_000);
    saveAutoRetire(s, disk);
    expect(loadAutoRetire(disk).delayMs).toBe(7_200_000);
  });

  it("shows no countdown for one found waiting, and looks at it again every 10 minutes", () => {
    const s = fresh();
    s.delayMs = 2 * M;
    const list = [agent("waits")];
    expect(watch(s, list, 0, 2 * M)).toEqual(["waits"]);
    standBy(s, clockKey("p", "waits"), 2 * M);
    expect(watch(s, list, 3 * M, 11 * M)).toEqual([]);
    expect([retiresIn(s, "p", "waits", 11 * M), foundWaiting(s, "p", "waits")]).toEqual([null, true]);
    expect(observe(s, "p", list, 12 * M)).toEqual(["waits"]);
  });

  it("gives a reviewer, and an agent told to stand by, 2 hours however short the delay", () => {
    const s = fresh();
    s.delayMs = 2 * M;
    const list = [agent("rev", { role: "reviewer" }), agent("waits"), agent("done")];
    expect(watch(s, list, 0, M)).toEqual([]);
    expect(observe(s, "p", list, 2 * M)).toEqual(["waits", "done"]);
    standBy(s, clockKey("p", "waits"));
    expect(observe(s, "p", list, 3 * M)).toEqual(["done"]);
    expect([retiresIn(s, "p", "waits", 3 * M), retiresIn(s, "p", "rev", 3 * M)]).toEqual([117 * M, 117 * M]);
    expect(watch(s, list, 4 * M, 2 * H - M)).toEqual(["done"]);
    expect(observe(s, "p", list, 2 * H)).toEqual(["rev", "waits", "done"]);
    // Work ends the long wait: the next idle spell gets the usual delay.
    observe(s, "p", [agent("waits", { state: "busy" })], 2 * H + M);
    observe(s, "p", list, 2 * H + 2 * M);
    expect(retiresIn(s, "p", "waits", 2 * H + 2 * M)).toBe(2 * M);
    // A longer choice holds for them too.
    setDelay(s, 4 * H);
    observe(s, "p", list, 2 * H + 3 * M);
    expect(retiresIn(s, "p", "rev", 2 * H + 3 * M)).toBe(4 * H);
  });

  it("gives an agent whose role is bare a reviewer's 2 hours", () => {
    const s = fresh();
    s.delayMs = 2 * M;
    const list = [agent("sable", { role: "bare" }), agent("done")];
    expect(watch(s, list, 0, 2 * H - M)).toEqual(["done"]);
    expect(observe(s, "p", list, 2 * H)).toEqual(["sable", "done"]);
    // Kept, it is never retired.
    s.kept.add(clockKey("p", "sable"));
    expect(watch(s, list, 2 * H + M, 5 * H)).toEqual(["done"]);
  });

  it("says the time left in hours and minutes, rounding up", () => {
    expect([shortTime(80 * M), shortTime(2 * H), shortTime(9 * M - 1), shortTime(M), shortTime(35_200), shortTime(0)]).toEqual(["1h 20m", "2h", "9m", "1m", "36s", "1s"]);
  });

  it("counts down in hours to one decimal, then minutes in the last hour, then seconds", () => {
    const [M, H] = [60_000, 3600_000];
    expect([2 * H, 1.96 * H, H, H - 1, 36 * M + 59_000, M, M - 1, 35_200, 1].map((ms) => retireText(ms, false))).toEqual([
      "2.0 h until retired", "1.9 h until retired", "1.0 h until retired", "59 min until retired", "36 min until retired",
      "1 min until retired", "60 sec until retired", "36 sec until retired", "1 sec until retired",
    ]);
    expect([retireText(1.96 * H, true), retireCount(36 * M).unit]).toEqual(["1.9", "min"]);
  });
});

describe("automatic staffing owns its own retirement clocks", () => {
  it("does not show or execute the separate idle-retire timer for staffed agents", () => {
    const s = fresh(); s.staffed = new Set([clockKey("p", "Atlas")]);
    expect(watch(s, [agent("Atlas"), agent("manual")], 0, 2 * H)).toEqual(["manual"]);
    expect(retiresIn(s, "p", "Atlas", 2 * H)).toBeNull();
  });

  it("passes over a project's improver while Keep improving is on, and only then", () => {
    const s = fresh();
    expect(watch(s, [agent("improver")], 0, 3 * H, "p", true)).toEqual([]);
    expect(retiresIn(s, "p", "improver", 3 * H, true)).toBeNull();
    // Another idle agent in the same project still goes.
    expect(watch(s, [agent("improver"), agent("rev")], 3 * H + M, 5 * H + M, "p", true)).toEqual(["rev"]);
    // Switched off, its clock runs the whole delay from its last reading while spared, as a kept agent's does.
    expect(watch(s, [agent("improver")], 5 * H + 2 * M, 7 * H)).toEqual([]);
    expect(observe(s, "p", [agent("improver")], 7 * H + M)).toEqual(["improver"]);
    // Only the cook kitchen's improve check looks for, by its exact name.
    expect(watch(fresh(), [agent("Improver")], 0, 2 * H, "p", true)).toEqual(["Improver"]);
  });
});

