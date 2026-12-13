import { describe, expect, it } from "vitest";
import { mapGraph, neighborhood, visit, goBack } from "./memoryMapLogic";
import { memoryItems, savedItems } from "./memoryLogic";
import { turns } from "./thread";
import { HOOLI_BEADS, SAVED_MEMORIES, hooliMoments, hooliThread } from "../dev/memoryFixture";
import type { Bead } from "./boardLogic";

const build = () => {
  const beads = HOOLI_BEADS as Bead[];
  const known = new Set(beads.map((b) => b.id));
  const items = [...savedItems(SAVED_MEMORIES, known), ...memoryItems(hooliMoments(), known, "all")];
  const events = hooliThread("p");
  return mapGraph(items, beads, turns(events), events);
};

describe("focused Memory connections", () => {
  it("keeps task membership and source provenance distinct, with no guessed memory edges", () => {
    const graph = build();
    const view = neighborhood(graph, "item:mem:crawl-rate-cap")!;
    expect(view.context.map((n) => n.bead).sort()).toEqual(["srch-41", "srch-44"]);
    expect(view.sources.map((n) => n.message)).toEqual(["hooli-m06"]);
    expect(view.sources[0].title).toBe("Infra can take up to 4x today's crawl rate");
    expect(view.related.map((n) => n.item?.id).sort()).toEqual(["m06", "m07", "m08", "m09"]);
    expect(graph.edges.every((e) => !(e.from.startsWith("item:") && e.to.startsWith("item:")))).toBe(true);
    expect(graph.edges.every((e) => graph.nodes.has(e.from) && graph.nodes.has(e.to))).toBe(true);
  });
  it("focuses a task or chat and keeps unlinked items in the full chronological history", () => {
    const graph = build();
    expect(neighborhood(graph, "bead:srch-44")!.related.map((n) => n.item?.id)).toContain("mem:crawl-rate-cap");
    expect(neighborhood(graph, "chat:hooli-m06")!.related.map((n) => n.item?.id)).toContain("m06");
    expect(graph.items.some((it) => it.id === "m15")).toBe(true);
    expect(neighborhood(graph, "bead:srch-44")!.visible.has("item:m15")).toBe(false);
    expect(graph.items.every((it, i) => !i || graph.items[i - 1].at >= it.at)).toBe(true);
  });
  it("supports multiple task contexts without duplicating thoughts", () => {
    const graph = build();
    expect(neighborhood(graph, "item:m02")!.context.map((n) => n.bead).sort()).toEqual(["srch-41", "srch-42", "srch-43"]);
    expect([...graph.nodes.values()].filter((n) => n.item?.id === "m02")).toHaveLength(1);
  });
  it("retraces visits, ignores repeat focus, and skips records no longer available", () => {
    const graph = build();
    const nav = { focus: "item:mem:crawl-rate-cap", history: [] as string[], contextOnly: false };
    visit(nav, "bead:srch-44");
    visit(nav, "bead:srch-44");
    visit(nav, "chat:hooli-m06");
    expect(nav.history).toEqual(["item:mem:crawl-rate-cap", "bead:srch-44"]);
    goBack(nav, graph);
    expect(nav.focus).toBe("bead:srch-44");
    graph.nodes.delete("item:mem:crawl-rate-cap");
    goBack(nav, graph);
    expect(nav.focus).toBe("bead:srch-44");
    expect(nav.history).toHaveLength(0);
  });
});


it("orders undated records last and bounds cyclic task ancestry", () => {
  const graph = build();
  const reference = graph.items[0];
  const odd = mapGraph([{ ...reference, id: "a-undated", at: NaN }, { ...reference, id: "z-dated", at: 123 }], [], [], []);
  expect(odd.items.map((item) => item.id)).toEqual(["z-dated", "a-undated"]);
  const cyclic = mapGraph([{ ...reference, beads: ["a"] }], [{ id: "a", title: "A", issue_type: "task", parent: "b" }, { id: "b", title: "B", issue_type: "epic", parent: "a" }] as Bead[], [], []);
  expect(neighborhood(cyclic, `item:${reference.id}`)!.context.map((node) => node.bead).sort()).toEqual(["a", "b"]);
});
