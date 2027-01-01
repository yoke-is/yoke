import { describe, expect, it } from "vitest";
import { overlaps, placeCard, type Box } from "./personCardLogic";

const screen = { width: 1000, height: 700 };
const size = { width: 220, height: 160 };
const name = (left: number, top: number): Box => ({ left, top, right: left + 80, bottom: top + 20 });
const boxAt = (p: { left: number; top: number }): Box => ({ left: p.left, top: p.top, right: p.left + size.width, bottom: p.top + size.height });

describe("where a person's card goes", () => {
  it("is above the name, from its left edge", () => {
    expect(placeCard(name(300, 400), size, screen, [])).toEqual({ left: 300, top: 234 });
  });
  it("is below a name near the top", () => {
    expect(placeCard(name(300, 60), size, screen, [])).toEqual({ left: 300, top: 86 });
  });
  it("stays on screen at the right edge", () => {
    expect(placeCard(name(900, 400), size, screen, [])!.left).toBe(772);
  });
  it("goes above when what is written in is below, and beside when that takes both", () => {
    const composer: Box = { left: 200, top: 130, right: 1000, bottom: 700 };
    expect(placeCard(name(300, 60), size, screen, [composer])).toBeNull();
    const narrow: Box = { left: 200, top: 90, right: 380, bottom: 700 };
    expect(placeCard(name(300, 60), size, screen, [narrow])).toEqual({ left: 386, top: 60 });
  });
  it("never covers the name, the screen's edge or what is written in, wherever they are", () => {
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    let placed = 0;
    for (let i = 0; i < 3000; i++) {
      const at = name(next(920), next(680));
      const left = next(900), top = next(600);
      const writing: Box = { left, top, right: left + 50 + next(600), bottom: top + 30 + next(300) };
      const p = placeCard(at, size, screen, [writing]);
      if (!p) continue;
      placed++;
      const card = boxAt(p);
      expect(overlaps(card, at) || overlaps(card, writing), JSON.stringify({ at, writing, p })).toBe(false);
      expect(card.left >= 0 && card.top >= 0 && card.right <= screen.width && card.bottom <= screen.height).toBe(true);
    }
    expect(placed).toBeGreaterThan(1500);
  });
});
