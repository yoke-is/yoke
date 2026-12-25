import { describe, expect, it } from "vitest";
import { mapGraph, neighborhood } from "./memoryMapLogic";
import { memoryItems, savedItems } from "./memoryLogic";
import { turns, type ChatEvent } from "./thread";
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
  it("credits an answer that doesn't say who it is from to whoever the caller names, and a signed one to its signer", () => {
    const answer = (file: string, at: number, from?: string) => ({ type: "reply" as const, id: "b", at, file, seq: null, is_final: true, text: "Ship it", ...(from ? { from } : {}) });
    const events: ChatEvent[] = [{ type: "sent", id: "b", at: 1, text: "Ready?", to: "birch", label: "Birch" }, answer("1.md", 2), answer("2.md", 3, "otter")];
    const item = { ...build().items[0], message: null, turnIds: ["reply-b-1.md", "reply-b-2.md"] };
    const graph = mapGraph([item], [], turns(events), events, "Search", "p", () => "Concierge (Birch)");
    expect([graph.nodes.get("chat:b#0")!.credit, graph.nodes.get("chat:b#1")!.credit]).toEqual(["Concierge (Birch)", "otter"]);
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
