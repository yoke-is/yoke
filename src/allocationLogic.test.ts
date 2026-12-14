import { describe, expect, it } from "vitest";
import { agentsFor, badgeText, equalShares, moveDivider, parseAgents, segmentNote, sharesFor } from "./allocationLogic";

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

  it("always shows the share, and says a 0% project gets no agents", () => {
    expect(badgeText(0)).toBe("0%");
    expect(badgeText(25)).toBe("25%");
    expect(agentsFor(25, 10)).toBe(3);
    expect(agentsFor(25, null)).toBeNull();
    expect(segmentNote(0, 10)).toBe("no agents");
    expect(segmentNote(0, null)).toBe("no agents");
    expect(segmentNote(10, 10)).toBe("about 1 agent");
    expect(segmentNote(60, 10)).toBe("about 6 agents");
    expect(segmentNote(60, null)).toBe("");
  });

  it("reads a typed agent total", () => {
    expect(parseAgents(" 12 ")).toBe(12);
    expect(parseAgents("")).toBeNull();
    expect(parseAgents("0")).toBe("invalid");
    expect(parseAgents("2.5")).toBe("invalid");
    expect(parseAgents("many")).toBe("invalid");
  });
});
