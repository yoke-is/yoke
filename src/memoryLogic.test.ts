import { describe, expect, it } from "vitest";
import type { Bead } from "./boardLogic";
import { beadFinder, categoryOf, savedItems, splitMemoryKeys, headline, graphOf, memoryItems, sourceOf, type Moment } from "./memoryLogic";

const bead = (id: string, title: string, issue_type = "task", parent: string | null = null): Bead => ({
  id, title, issue_type, parent, description: "", status: "open", priority: 2, assignee: null, labels: [], dependencies: [], created_at: null, updated_at: null, closed_at: null,
});
const moment = (id: string, kind: string, text: string, key: string, name: string, at = 0): Moment => ({ id, kind, title: null, text, speaker: { key, name }, at, turn_ids: [] });

describe("what the Memory view keeps from Sparkle's moments", () => {
  it("files decisions, memories and the three action kinds, and drops the rest", () => {
    expect(categoryOf("decision")).toBe("decision");
    expect(categoryOf("memory")).toBe("memory");
    for (const k of ["request.do", "work_item", "next_steps"]) expect(categoryOf(k)).toBe("action");
    for (const k of ["question.open", "reference", "knowledge_gap", "ideas_wanted"]) expect(categoryOf(k)).toBeNull();
  });

  it("credits a moment to a person or an agent by the speaker key Yoke gave the turn", () => {
    expect(sourceOf("agent:ranker")).toBe("agent");
    expect(sourceOf("person:Marcus Webb")).toBe("person");
    // A key Yoke didn't write is taken as a person's: Yoke only marks its own agents.
    expect(sourceOf("spk_7")).toBe("person");
  });

  it("shows Sparkle's title without the speaker it starts with, or the words said when it has none", () => {
    const m = moment("1", "decision", "ok let's ship it", "person:Lena Ortiz", "Lena Ortiz");
    expect(headline({ ...m, title: "Lena Ortiz · Ship at 5% tonight" })).toBe("Ship at 5% tonight");
    expect(headline({ ...m, title: "Ship at 5% tonight" })).toBe("Ship at 5% tonight");
    expect(headline(m)).toBe("ok let's ship it");
  });

  it("finds only bead ids this project has, once each", () => {
    const known = new Set(["srch-44", "srch-42.1"]);
    expect(beadFinder(known)("Raise srch-44 now; srch-44 again, and srch-42.1 and srch-99 and e-mail")).toEqual(["srch-44", "srch-42.1"]);
    // Ids with more than one hyphen, in any case; not a prefix of a longer id.
    const ids = new Set(["my-app-3f2", "srch-42.1"]);
    expect(beadFinder(ids)("Ship MY-APP-3F2 today")).toEqual(["my-app-3f2"]);
    expect(beadFinder(ids)("see my-app-3f2x and srch-42.12")).toEqual([]);
  });

  it("filters by who said it and orders the timeline newest first", () => {
    const ms = [
      moment("1", "decision", "Ship srch-45", "person:Lena Ortiz", "Lena Ortiz", 10),
      moment("2", "request.do", "I'll write srch-43", "agent:tests", "tests", 30),
      moment("3", "question.open", "Why?", "person:Dev Okafor", "Dev Okafor", 40),
    ];
    const known = new Set(["srch-45", "srch-43"]);
    expect(memoryItems(ms, known, "all").map((i) => i.id)).toEqual(["2", "1"]);
    expect(memoryItems(ms, known, "people").map((i) => i.id)).toEqual(["1"]);
    expect(memoryItems(ms, known, "agents").map((i) => [i.id, i.by, i.source, i.beads])).toEqual([["2", "tests", "agent", ["srch-43"]]]);
  });
});

describe("the relationship graph", () => {
  const beads = [bead("srch-41", "Fresher search results", "epic"), bead("srch-44", "Raise the crawl rate", "task", "srch-41"), bead("srch-43", "Tests for the flag", "task", "srch-41"), bead("srch-50", "Loose task")];
  const known = new Set(beads.map((b) => b.id));
  const items = memoryItems(
    [
      moment("d", "decision", "Start srch-44 with 500 sites", "person:Marcus Webb", "Marcus Webb", 1),
      moment("a", "request.do", "I'll cover srch-43 and srch-44", "agent:tests", "tests", 2),
      moment("m", "memory", "Infra caps crawl at 4x", "person:Marcus Webb", "Marcus Webb", 3),
      moment("x", "decision", "Lunch at noon", "person:Lena Ortiz", "Lena Ortiz", 4),
    ],
    known,
    "all",
  );

  it("links each item to the beads it names, and each bead to its epic as the topic", () => {
    const g = graphOf(items, beads);
    expect(g.topics.map((t) => [t.id, t.title, t.beads.map((b) => b.id)])).toEqual([["srch-41", "Fresher search results", ["srch-44", "srch-43"]]]);
    expect(g.edges).toEqual(expect.arrayContaining([
      { from: "d", to: "srch-44" },
      { from: "a", to: "srch-43" },
      { from: "a", to: "srch-44" },
    ]));
    expect(g.edges).toHaveLength(3);
  });

  it("keeps items that name no bead, apart, rather than dropping them", () => {
    expect(graphOf(items, beads).loose.map((i) => i.id).sort()).toEqual(["m", "x"]);
  });

  it("puts a bead with no epic under its own topic", () => {
    const g = graphOf(memoryItems([moment("y", "decision", "Close srch-50", "person:Lena Ortiz", "Lena Ortiz")], known, "all"), beads);
    expect(g.topics.map((t) => [t.id, t.title])).toEqual([["srch-50", "Loose task"]]);
  });
});

describe("saved memories (bd remember)", () => {
  it("finds mem:<key> in a reply, leaving trailing punctuation and look-alikes as text", () => {
    expect(splitMemoryKeys("Got it, added to memory mem:deploys-no-approval. See mem:golden-rule-never-idle")).toEqual([
      { text: "Got it, added to memory " },
      { text: "mem:deploys-no-approval", key: "deploys-no-approval" },
      { text: ". See " },
      { text: "mem:golden-rule-never-idle", key: "golden-rule-never-idle" },
    ]);
    expect(splitMemoryKeys("item:mem:x, mem:, Mem:Up")).toEqual([{ text: "item:mem:x, mem:, Mem:Up" }]);
  });

  it("are memory items marked saved, linked to the beads they name, apart from what Sparkle found", () => {
    const items = savedItems([{ key: "crawl-cap", text: "Cap srch-44 at 4x", priority: 1 }, { key: "idle", text: "Never idle", priority: null }], new Set(["srch-44"]));
    expect(items.map((i) => [i.id, i.origin, i.category, i.key, i.priority, i.beads])).toEqual([
      ["mem:crawl-cap", "saved", "memory", "crawl-cap", 1, ["srch-44"]],
      ["mem:idle", "saved", "memory", "idle", null, []],
    ]);
    const found = memoryItems([moment("1", "memory", "x", "person:Lena Ortiz", "Lena Ortiz")], new Set(), "all");
    expect(found[0].origin).toBe("found");
  });
});
