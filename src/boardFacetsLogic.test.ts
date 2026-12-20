import { describe, expect, it } from "vitest";
import { type Bead } from "./boardLogic";
import { anyFacet, hiddenByFacetsText, keptByFacets, NO_FACETS, readBoardFacets } from "./boardFacetsLogic";

const bead = (id: string, o: Partial<Bead> = {}): Bead => ({
  id, title: id, description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, ...o,
} as Bead);

describe("Board filters for size, priority and risk", () => {
  const s = bead("s", { labels: ["size:S", "risk:medium"], priority: 1 });
  const m = bead("m", { labels: ["size:m", "risk:high"], priority: 2 });
  const none = bead("none", { priority: null });
  const epic = bead("e", { issue_type: "epic", priority: 1 });
  const child = bead("e.1", { parent: "e", labels: ["risk:medium"] });
  const all = [s, m, none, epic, child];
  const kept = (f: Partial<typeof NO_FACETS>) => all.filter((b) => keptByFacets(b, { ...NO_FACETS, ...f }, all)).map((b) => b.id);

  it("keeps every card with no filter", () => {
    expect(kept({})).toEqual(["s", "m", "none", "e", "e.1"]);
  });
  it("keeps the cards with the chosen size, case aside", () => {
    expect(kept({ size: "S" })).toEqual(["s"]);
    expect(kept({ size: "M" })).toEqual(["m"]);
  });
  it("keeps the cards with the chosen priority", () => {
    expect(kept({ priority: 1 })).toEqual(["s", "e"]);
  });
  it("keeps an epic by its tasks' highest risk, and combines filters", () => {
    expect(kept({ risk: "medium" })).toEqual(["s", "e", "e.1"]);
    expect(kept({ risk: "medium", priority: 1 })).toEqual(["s", "e"]);
    expect(kept({ risk: "medium", size: "M" })).toEqual([]);
  });
  it("never hides a card waiting on its person", () => {
    const waits = bead("w", { labels: ["needs-you"], priority: 4 });
    expect(keptByFacets(waits, { ...NO_FACETS, size: "XL", priority: 0, risk: "low" }, [waits])).toBe(true);
  });
  it("reads a saved choice, dropping what it doesn't know", () => {
    expect(readBoardFacets({ size: "S", priority: 1, risk: "very-high" })).toEqual({ size: "S", priority: 1, risk: "very-high" });
    expect(readBoardFacets({ size: "huge", priority: 9, risk: "constructor" })).toEqual(NO_FACETS);
    expect(readBoardFacets(null)).toEqual(NO_FACETS);
    expect(anyFacet(NO_FACETS)).toBe(false);
    expect(anyFacet({ ...NO_FACETS, priority: 0 })).toBe(true);
  });
  it("says how many the filters hide", () => {
    expect(hiddenByFacetsText(0)).toBeNull();
    expect(hiddenByFacetsText(3)).toBe("3 hidden by the filters");
  });
});
