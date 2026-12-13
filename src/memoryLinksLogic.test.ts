import { describe, expect, it } from "vitest";
import { memoryLinks } from "./memoryLinksLogic";
import { memoryItems, savedItems } from "./memoryLogic";
import { turns, type ChatEvent } from "./thread";
import type { Bead } from "./boardLogic";

const beads = [
  { id: "demo-1", issue_type: "epic", parent: null },
  { id: "demo-2", issue_type: "task", parent: "demo-1" },
] as Bead[];
const events: ChatEvent[] = [
  { type: "sent", id: "m1", at: 1000, text: "Work on demo-2", to: "p", label: "AD" },
  { type: "reply", id: "m1", at: 1200, file: "one.md", seq: null, is_final: true, text: "Noted" },
  { type: "sent", id: "m2", at: 2000, text: "Keep that limit", to: "p", label: "AD" },
];
const item = () => savedItems([{ key: "limit", text: "Keep the demo-2 limit", priority: null, said: { by: "Pat", at: 1000, message: "m1" } }], new Set(["demo-2"]))[0];

describe("memory provenance", () => {
  it("uses the memory's named task and includes the ancestor epic, once", () => {
    expect(memoryLinks(item(), beads, turns(events), events)).toEqual({ beads: ["demo-2", "demo-1"], chats: ["m1"] });
  });
  it("retains every recorded Sparkle line, including exact replies and multiple chats", () => {
    const found = memoryItems([{ id: "found", kind: "memory", title: null, text: "Keep it", speaker: { key: "person:Pat", name: "Pat" }, at: 1200, message: "m1", turn_ids: ["reply-m1-one.md", "sent-m2", "sent-gone"] }], new Set(), "all")[0];
    expect(memoryLinks(found, beads, turns(events), events)).toEqual({ beads: [], chats: ["m1#0", "m2"] });
  });
  it("never invents chat links or task ids when their source is gone", () => {
    const missing = { ...item(), message: "gone", beads: ["demo-missing"] };
    expect(memoryLinks(missing, beads, turns(events), events)).toEqual({ beads: [], chats: [] });
  });
  it("does not turn unrelated tasks in source prose into memory provenance", () => {
    expect(memoryLinks({ ...item(), beads: [] }, beads, turns(events), events).beads).toEqual([]);
  });
  it("terminates cyclic parent data and does not repeat pills", () => {
    const cyclic = [{ ...beads[0], parent: "demo-2" }, beads[1]];
    expect(memoryLinks({ ...item(), beads: ["demo-2", "demo-2"] }, cyclic, turns(events), events).beads).toEqual(["demo-2", "demo-1"]);
  });
});
