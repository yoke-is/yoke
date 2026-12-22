import { describe, expect, it } from "vitest";
import { mapGraph, neighborhood } from "./memoryMapLogic";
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
  it("connects a memory to its source message, with no task and no guessed memory edges", () => {
    const graph = build();
    const view = neighborhood(graph, "item:mem:crawl-rate-cap")!;
    expect(view.sources.map((n) => n.message)).toEqual(["hooli-m06"]);
    expect(view.sources[0].title).toBe("Infra can take up to 4x today's crawl rate");
    expect(view.related.map((n) => n.item?.id)).toContain("m06");
    expect([...graph.nodes.keys()].some((id) => id.startsWith("bead:") || id === "group:work")).toBe(false);
    expect(graph.edges.every((e) => !(e.from.startsWith("item:") && e.to.startsWith("item:")))).toBe(true);
    expect(graph.edges.every((e) => graph.nodes.has(e.from) && graph.nodes.has(e.to))).toBe(true);
  });
  it("focuses a chat message and keeps unlinked items in the full chronological history", () => {
    const graph = build();
    const view = neighborhood(graph, "chat:hooli-m06")!;
    expect(view.related.map((n) => n.item?.id)).toContain("m06");
    expect(graph.items.some((it) => it.id === "m15")).toBe(true);
    expect(view.visible.has("item:m15")).toBe(false);
    expect(graph.items.every((it, i) => !i || graph.items[i - 1].at >= it.at)).toBe(true);
  });
});


it("orders undated records last", () => {
  const graph = build();
  const reference = graph.items[0];
  const odd = mapGraph([{ ...reference, id: "a-undated", at: NaN }, { ...reference, id: "z-dated", at: 123 }], [], [], []);
  expect(odd.items.map((item) => item.id)).toEqual(["z-dated", "a-undated"]);
});
