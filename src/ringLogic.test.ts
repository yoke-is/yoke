import { describe, expect, it } from "vitest";
import { ringChoice } from "./ringChoice";
import { RING_COLOURS, ringFor } from "./ringLogic";

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
const light = (hex: string) => {
  const [r, g, b] = rgb(hex).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe("a person's colour", () => {
  it("comes from their account, whatever they are called there", () => {
    expect(ringFor({ id: "user_ana", name: "Ana" })).toBe(ringFor({ id: "user_ana", name: "Ana Silva" }));
    expect(ringFor({ id: null, name: " Ana " })).toBe(ringFor({ name: "ana" }));
  });

  it("is the one they chose, unless nobody could have chosen it", () => {
    const start = ringFor({ id: "user_ana", name: "Ana" });
    expect(ringFor({ id: "user_ana", name: "Ana", ring: "#A61B1B" })).toBe("#a61b1b");
    for (const ring of [null, "", "#2a8f52", "#ffffff", "red", "#a61b1b;background:url(//x)"]) expect(ringFor({ id: "user_ana", name: "Ana", ring })).toBe(start);
  });

  it("differs between people: accounts are spread over every colour", () => {
    const used = new Map<string, number>();
    for (let i = 0; i < 800; i++) {
      const c = ringFor({ id: `user_2abcDEF${i}`, name: "" });
      used.set(c, (used.get(c) ?? 0) + 1);
    }
    expect([...used.keys()].sort()).toEqual([...RING_COLOURS].sort());
    expect(Math.max(...used.values())).toBeLessThan(200);
  });

  it("is never green, and stands out on white and on the sidebar", () => {
    for (const c of RING_COLOURS) {
      expect(ringChoice(c), "can be chosen too").toBe(c);
      const [r, g, b] = rgb(c);
      expect(g < Math.max(r, b), c).toBe(true);
      expect(contrast(c, "#ffffff"), c).toBeGreaterThanOrEqual(3);
      expect(contrast(c, "#f1f0ec"), c).toBeGreaterThanOrEqual(3);
    }
  });
});
