import { describe, expect, it } from "vitest";
import { agentsFor, badgeText, equalShares, moveDivider, parseShare, placeLabels, segmentText, setShare, sharesFor } from "./allocationLogic";

const sum = (s: Record<string, number>) => Object.values(s).reduce((a, b) => a + b, 0);

describe("allocation", () => {
  it("splits equally and always adds up to 100", () => {
    expect(equalShares(["a", "b"])).toEqual({ a: 50, b: 50 });
    expect(equalShares(["a", "b", "c"])).toEqual({ a: 34, b: 33, c: 33 });
    for (let n = 1; n <= 12; n++) expect(sum(equalShares(Array.from({ length: n }, (_, i) => `p${i}`)))).toBe(100);
  });

  it("keeps a saved split only while it fits the same projects", () => {
    expect(sharesFor(["a", "b"], { a: 70, b: 30 })).toEqual({ a: 70, b: 30 });
    expect(sharesFor(["a", "b", "c"], { a: 70, b: 30 })).toEqual(equalShares(["a", "b", "c"]));
    expect(sharesFor(["a"], { a: 70, b: 30 })).toEqual({ a: 100 });
    expect(sharesFor(["a", "b"], { a: 70, b: 20 })).toEqual({ a: 50, b: 50 });
    expect(sharesFor(["a", "b"], undefined)).toEqual({ a: 50, b: 50 });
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

  it("always shows the share, and how many agents it is once the total is known", () => {
    expect(badgeText(0)).toBe("0%");
    expect(badgeText(25)).toBe("25%");
    expect(agentsFor(25, 10)).toBe(3);
    expect(agentsFor(25, null)).toBeNull();
    expect(segmentText(79, 100)).toBe("79% (79 agents)");
    expect(segmentText(2, 51)).toBe("2% (1 agent)");
    expect(segmentText(0, 51)).toBe("0% (0 agents)");
    expect(segmentText(60, null)).toBe("60%");
  });

  it("reads a typed share, with or without the % sign", () => {
    expect(parseShare(" 12 ")).toBe(12);
    expect(parseShare("40%")).toBe(40);
    expect(parseShare("0")).toBe(0);
    for (const bad of ["", "101", "-1", "2.5", "many"]) expect(parseShare(bad)).toBeNull();
  });

  it("gives a typed share exactly and splits the rest in proportion, keeping 100", () => {
    const ids = ["a", "b", "c", "d"];
    const s = { a: 79, b: 10, c: 9, d: 2 };
    expect(setShare(ids, s, "a", 50)).toEqual({ a: 50, b: 24, c: 21, d: 5 });
    expect(setShare(ids, s, "d", 100)).toEqual({ a: 0, b: 0, c: 0, d: 100 });
    // The others had nothing: they share the rest equally.
    expect(setShare(ids, { a: 0, b: 0, c: 0, d: 100 }, "d", 70)).toEqual({ a: 10, b: 10, c: 10, d: 70 });
    for (let n = 0; n <= 100; n += 7) {
      const out = setShare(ids, s, "b", n);
      expect(out.b).toBe(n);
      expect(sum(out)).toBe(100);
      expect(Object.values(out).every((v) => v >= 0)).toBe(true);
    }
    expect(setShare(ids, s, "zz", 50)).toBe(s);
  });

  it("puts a label in its segment when it fits, else under the bar without overlapping", () => {
    // A 500px bar: 79% is 395px, 10% is 50px, 9% is 45px, 2% is 10px.
    const out = placeLabels([{ share: 79, need: 100 }, { share: 10, need: 90 }, { share: 9, need: 90 }, { share: 2, need: 90 }], 500);
    expect(out[0]).toEqual({ inside: true });
    expect(out.slice(1).every((p) => !p.inside)).toBe(true);
    // One row, moved left as a whole to end inside the bar, 10px apart.
    expect(out.slice(1)).toEqual([
      { inside: false, left: 210, row: 0 },
      { inside: false, left: 310, row: 0 },
      { inside: false, left: 410, row: 0 },
    ]);
    // Inside, a label needs only its text's width, not the dot it has under the bar.
    expect(placeLabels([{ share: 24, need: 130, inner: 100 }, { share: 76, need: 40 }], 500)[0]).toEqual({ inside: true });
    // Alone, a small slice's label is centred on it.
    expect(placeLabels([{ share: 50, need: 40 }, { share: 10, need: 90 }, { share: 40, need: 40 }], 500)[1]).toEqual({ inside: false, left: 230, row: 0 });
    // Labels that can't share the bar's width wrap, and still never leave it or overlap.
    const many = placeLabels(Array.from({ length: 10 }, () => ({ share: 10, need: 90 })), 500) as { left: number; row: number }[];
    expect(new Set(many.map((p) => p.row)).size).toBeGreaterThan(1);
    for (const p of many) expect(p.left >= 0 && p.left + 90 <= 500).toBe(true);
    for (const p of many) for (const q of many) if (p !== q && p.row === q.row) expect(p.left + 90 <= q.left || q.left + 90 <= p.left).toBe(true);
  });
});
