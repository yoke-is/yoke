import { describe, expect, it } from "vitest";
import { agentsFor, badgeText, equalShares, moveDivider, nextCapacity, parseShare, placeLabels, setShare, shareText, sharesFor } from "./allocationLogic";

const sum = (s: Record<string, number>) => Object.values(s).reduce((a, b) => a + b, 0);

describe("allocation", () => {
  it("splits equally and always adds up to 100", () => {
    expect(equalShares(["a", "b"])).toEqual({ a: 50, b: 50 });
    expect(equalShares(["a", "b", "c"])).toEqual({ a: 34, b: 33, c: 33 });
    for (let n = 1; n <= 12; n++) expect(sum(equalShares(Array.from({ length: n }, (_, i) => `p${i}`)))).toBe(100);
  });

  it("keeps a saved split, and splits equally only when nothing usable was saved", () => {
    expect(sharesFor(["a", "b"], { a: 70, b: 30 })).toEqual({ a: 70, b: 30 });
    expect(sharesFor(["a", "b"], undefined)).toEqual({ a: 50, b: 50 });
    expect(sharesFor(["a", "b"], {})).toEqual({ a: 50, b: 50 });
    expect(sharesFor(["a", "b"], { a: 70, b: 40 })).toEqual({ a: 50, b: 50 });
  });

  it("starts a new project at 1%, taken from the largest share, and changes nothing else", () => {
    const was = { a: 88, b: 5, c: 4, d: 3 };
    expect(sharesFor(["a", "b", "c", "d", "e"], was)).toEqual({ a: 87, b: 5, c: 4, d: 3, e: 1 });
    // The largest wherever it sits in the sidebar; the first of two equal ones.
    expect(sharesFor(["a", "b", "c"], { a: 30, b: 70 })).toEqual({ a: 30, b: 69, c: 1 });
    expect(sharesFor(["a", "b", "c"], { a: 50, b: 50 })).toEqual({ a: 49, b: 50, c: 1 });
    // Two at once: each takes 1 from whichever is largest then.
    expect(sharesFor(["a", "b", "c", "d"], { a: 50, b: 50 })).toEqual({ a: 49, b: 49, c: 1, d: 1 });
    // In the sidebar's order, wherever the new one is listed.
    expect(Object.keys(sharesFor(["n", "a", "b"], { a: 60, b: 40 }))).toEqual(["n", "a", "b"]);
  });

  it("gives a new project unallocated room first, and the rest of the room to the largest", () => {
    expect(sharesFor(["a", "b", "c"], { a: 70, b: 20 })).toEqual({ a: 79, b: 20, c: 1 });
    expect(sharesFor(["a", "b", "c"], { a: 70, b: 29 })).toEqual({ a: 70, b: 29, c: 1 });
    // A share saved as something other than a whole number counts as a project added since.
    expect(sharesFor(["a", "b", "c"], { a: 60, b: -1, c: 40 })).toEqual({ a: 59, b: 1, c: 40 });
    expect(sharesFor(["constructor", "a"], { a: 100 })).toEqual({ constructor: 1, a: 99 });
  });

  it("hands a removed project's share to the largest, and lowers no one", () => {
    expect(sharesFor(["a"], { a: 70, b: 30 })).toEqual({ a: 100 });
    expect(sharesFor(["a", "c"], { a: 60, b: 30, c: 10 })).toEqual({ a: 90, c: 10 });
    expect(sharesFor(["a", "b"], { a: 70, b: 20 })).toEqual({ a: 80, b: 20 });
    for (const ids of [["a"], ["a", "c"], ["a", "c", "x", "y"]]) expect(sum(sharesFor(ids, { a: 60, b: 30, c: 10 }))).toBe(100);
  });

  it("moves only the two projects beside a divider, clamped at 0", () => {
    const ids = ["a", "b", "c"];
    const s = { a: 34, b: 33, c: 33 };
    expect(moveDivider(ids, s, 0, 50)).toEqual({ a: 50, b: 17, c: 33 });
    expect(moveDivider(ids, s, 1, 90)).toEqual({ a: 34, b: 56, c: 10 });
    expect(moveDivider(ids, s, 0, 95)).toEqual({ a: 67, b: 0, c: 33 });
    expect(moveDivider(ids, s, 1, 10)).toEqual({ a: 34, b: 0, c: 66 });
    expect(moveDivider(ids, s, 2, 10)).toBe(s);
    for (const at of [-5, 0, 12.4, 50, 99.6, 140]) expect(sum(moveDivider(ids, s, 0, at))).toBe(100);
  });

  it("always shows the share, and with a total about how many agents it is", () => {
    expect(badgeText(0)).toBe("0%");
    expect(badgeText(25)).toBe("25%");
    expect(agentsFor(25, 10)).toBe(3);
    expect(agentsFor(25, null)).toBeNull();
    expect(shareText(79, 100)).toEqual({ percent: "79%", agents: " (79 agents)" });
    expect(shareText(3, 36)).toEqual({ percent: "3%", agents: " (1 agent)" });
    expect(shareText(0, 36)).toEqual({ percent: "0%", agents: " (0 agents)" });
    expect(shareText(40, null)).toEqual({ percent: "40%", agents: "" });
  });

  it("reads a typed share", () => {
    expect(parseShare(" 79 ")).toBe(79);
    expect(parseShare("79%")).toBe(79);
    expect(parseShare("0")).toBe(0);
    expect(parseShare("100")).toBe(100);
    for (const bad of ["", "%", "101", "-1", "2.5", "many"]) expect(parseShare(bad)).toBeNull();
  });

  it("sets one share and splits the rest by the others' shares", () => {
    const ids = ["a", "b", "c", "d"];
    const s = { a: 25, b: 25, c: 25, d: 25 };
    expect(setShare(ids, s, "a", 79)).toEqual({ a: 79, b: 7, c: 7, d: 7 });
    expect(setShare(ids, { a: 40, b: 30, c: 20, d: 10 }, "a", 70)).toEqual({ a: 70, b: 15, c: 10, d: 5 });
    expect(setShare(ids, { a: 100, b: 0, c: 0, d: 0 }, "a", 40)).toEqual({ a: 40, b: 20, c: 20, d: 20 });
    expect(setShare(ids, s, "a", 100)).toEqual({ a: 100, b: 0, c: 0, d: 0 });
    expect(setShare(ids, s, "x", 50)).toBe(s);
    for (let n = 0; n <= 100; n += 7) expect(sum(setShare(ids, { a: 13, b: 41, c: 9, d: 37 }, "c", n))).toBe(100);
  });

  it("centres names under their segments, nudges a close one, and drops a crowded one a row", () => {
    // 79/10/9/2: Yoke, DROdio and Arcanist fit side by side, Arcanist nudged right; Sparkle's 2% slice can't.
    const places = placeLabels([
      { center: 39.5, width: 6 },
      { center: 84, width: 8 },
      { center: 93.5, width: 9 },
      { center: 99, width: 20 },
    ]);
    expect(places.map((p) => p.row)).toEqual([0, 0, 0, 1]);
    expect(places[0].left).toBeCloseTo(36.5);
    expect(places[2].left).toBeCloseTo(89.5);
    // Kept inside the bar at both ends.
    expect(places[3].left).toBe(80);
    expect(placeLabels([{ center: 1, width: 10 }])[0].left).toBe(0);
    // Fractional widths at the right edge still find a row.
    const odd = placeLabels(Array.from({ length: 5 }, () => ({ center: 99.9, width: 100 / 3 + 1e-12 })));
    expect(odd.map((p) => p.row)).toEqual([0, 1, 2, 3, 4]);
  });

  it("keeps the saved capacity unless every Mac gave a whole-number capacity", () => {
    const mac = (c: number | null) => ({ capacity: c });
    const saved = { agents: 48, macs: 2 };
    // Nothing saved yet (still in flight): the first usable answer is taken, partial or not.
    expect(nextCapacity({ agents: null }, { capacity: 36, hosts: [mac(36), mac(null)] })).toEqual({ agents: 36, macs: 1 });
    // Failed, empty or malformed reads keep what's saved.
    for (const bad of [null, undefined, {}, { capacity: 0, hosts: [mac(null)] }, { capacity: 36.5, hosts: [mac(36.5)] }, { capacity: Number.NaN, hosts: [mac(1)] }, { capacity: 5, hosts: [] }, { capacity: 5, hosts: [mac(-1)] }])
      expect(nextCapacity(saved, bad)).toBeNull();
    // A Mac without a capacity keeps the saved total and count unless the rest add up to more.
    expect(nextCapacity(saved, { capacity: 36, hosts: [mac(36), mac(null)] })).toBeNull();
    expect(nextCapacity(saved, { capacity: 48, hosts: [mac(48), mac(null)] })).toBeNull();
    expect(nextCapacity(saved, { capacity: 60, hosts: [mac(60), mac(null)] })).toEqual({ agents: 60, macs: 2 });
    expect(nextCapacity(saved, { capacity: 70, hosts: [mac(30), mac(40), mac(null)] })).toEqual({ agents: 70, macs: 2 });
    // Every Mac answering replaces it, lower included (a Mac lost memory or left the set).
    expect(nextCapacity(saved, { capacity: 36, hosts: [mac(36)] })).toEqual({ agents: 36, macs: 1 });
    expect(nextCapacity(saved, { capacity: 40, hosts: [mac(30), mac(10)] })).toEqual({ agents: 40, macs: 2 });
    // The same answer again changes nothing, so nothing is re-sent.
    expect(nextCapacity(saved, { capacity: 48, hosts: [mac(36), mac(12)] })).toBeNull();
  });
});
