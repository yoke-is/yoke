import { describe, expect, it } from "vitest";
import type { Bead } from "./boardLogic";
import { beadFinder, categoryOf, creatorsIn, passes, type Item, kindLabel, kindsIn, passesKind, keptKey, savedItems, splitMemoryKeys, headline, graphOf, memoryItems, sourceOf, type Moment, chatKey, creditLine, missingNote } from "./memoryLogic";

const bead = (id: string, title: string, issue_type = "task", parent: string | null = null): Bead => ({
  id, title, issue_type, parent, description: "", status: "open", priority: 2, assignee: null, labels: [], dependencies: [], created_at: null, updated_at: null, closed_at: null,
});
const moment = (id: string, kind: string, text: string, key: string, name: string, at = 0): Moment => ({ id, kind, title: null, text, speaker: { key, name }, at, turn_ids: [] });

describe("what the Memory view keeps from Sparkle's moments", () => {
  it("files decisions and memories, and drops work, which is the Board's, and the rest", () => {
    expect(categoryOf("decision")).toBe("decision");
    expect(categoryOf("memory")).toBe("memory");
    for (const k of ["request.do", "work_item", "next_steps", "blocker", "bug_report", "feature_request", "approval_needed", "risky_action_flagged"]) expect(categoryOf(k)).toBeNull();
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

  it("shows a find without the markup Yoke put in the line it came from", () => {
    const m = moment("1", "decision", "", "agent:ranker", "ranker");
    for (const [found, shown] of [
      ["<!-- yoke:quiet --> Ship at 5% tonight", "Ship at 5% tonight"],
      ["Ship at 5% tonight <!-- yoke:needs-ans", "Ship at 5% tonight"],
      ["_Shown before review._ Ship at 5% tonight", "Ship at 5% tonight"],
      ["_Unreviewed: reply review is paused._\n\nShip at 5% tonight", "Ship at 5% tonight"],
      ["_Reviewer edit: names the wrong_file._ Ship at 5% tonight", "Ship at 5% tonight"],
      ["Ship at 5% tonight\n\n_Reviewer edit: wrong number._\n\n**Original reply**\n\nShip at 50%", "Ship at 5% tonight"],
      ["<!-- todo --> _Reviewer_ says no", "<!-- todo --> _Reviewer_ says no"],
    ]) {
      expect(headline({ ...m, text: found })).toBe(shown);
      expect(headline({ ...m, title: `ranker · ${found}` })).toBe(shown);
      expect(memoryItems([{ ...m, title: found }], new Set(), "all")[0].text).toBe(shown);
    }
    // Markup shown as code stays, and so does everything a person wrote.
    for (const code of ["Start with `<!-- yoke:quiet -->` to hide it", "```html\n<!-- yoke:quiet -->\n_Reviewer edit: x_\n```"])
      expect(headline({ ...m, text: code })).toBe(code);
    const typed = "When typing <!-- yoke: keep the following sentence.";
    expect(headline(moment("2", "memory", typed, "person:Ada", "Ada"))).toBe(typed);
    // A title that is only markup gives way to the words, and a find that is only markup says so.
    expect(headline({ ...m, title: "<!-- yoke:quiet -->", text: "Ship it" })).toBe("Ship it");
    expect(headline({ ...m, text: "<!-- yoke:quiet -->" })).toBe("Found moment");
  });

  it("carries a found memory's Library source into its timeline item", () => {
    const m = moment("1", "memory", "Ship on Tuesday", "person:Lena Ortiz", "Lena Ortiz");
    const library_item = "01JFDEMQ000000000000000002";
    expect(memoryItems([{ ...m, library_item }], new Set(), "people")[0]).toMatchObject({ libraryItem: library_item, message: null });
    expect(memoryItems([m], new Set(), "all")[0]).not.toHaveProperty("libraryItem");
  });

  it("finds only bead ids this project has, once each", () => {
    const known = new Set(["srch-44", "srch-42.1"]);
    expect(beadFinder(known)("Raise srch-44 now; srch-44 again, and srch-42.1 and srch-99 and e-mail")).toEqual(["srch-44", "srch-42.1"]);
    // Ids with more than one hyphen, in any case; not a prefix of a longer id.
    const ids = new Set(["my-app-3f2", "srch-42.1"]);
    expect(beadFinder(ids)("Ship MY-APP-3F2 today")).toEqual(["my-app-3f2"]);
    expect(beadFinder(ids)("see my-app-3f2x and srch-42.12")).toEqual([]);
  });

  it("filters by the human who defined each item and orders the timeline newest first", () => {
    const traced = (m: Moment, human: string | null, message: string): Moment => ({ ...m, human, message });
    const ms = [
      traced(moment("1", "decision", "Ship srch-45", "person:Lena Ortiz", "Lena Ortiz", 10), "Lena Ortiz", "m1"),
      // An agent's answer is the asker's: Dev defined it, the tests agent put it in words.
      traced(moment("2", "decision", "I'll write srch-43", "agent:tests", "tests", 30), "Dev Okafor", "m2"),
      // An agent writing unasked has no human behind it.
      traced(moment("3", "memory", "Crawls stall on Fridays", "agent:crawler", "crawler", 35), null, "o1"),
      moment("4", "question.open", "Why?", "person:Dev Okafor", "Dev Okafor", 40),
      // A read the core couldn't trace: nobody on record, so it shows only under All.
      moment("5", "decision", "Freeze on Friday", "agent:review", "review", 50),
    ];
    const known = new Set(["srch-45", "srch-43"]);
    expect(memoryItems(ms, known, "all").map((i) => i.id)).toEqual(["5", "3", "2", "1"]);
    expect(memoryItems(ms, known, "people").map((i) => [i.id, creditLine(i)])).toEqual([
      ["2", "Dev Okafor via tests"],
      ["1", "Lena Ortiz"],
    ]);
    expect(memoryItems(ms, known, "agents").map((i) => [i.id, creditLine(i), i.message])).toEqual([["3", "crawler, unasked", "o1"]]);
    expect(creditLine(memoryItems(ms, known, "all")[0])).toBe("Not recorded");
  });

  it("shows a memory or decision once when the agent's reply in the same message only confirms it", () => {
    const traced = (m: Moment, human: string | null, message: string): Moment => ({ ...m, human, message });
    const lena = (id: string, kind: string, text: string, at: number) => traced(moment(id, kind, text, "person:Lena Ortiz", "Lena Ortiz", at), "Lena Ortiz", "m1");
    const concierge = (id: string, kind: string, text: string, at: number, message = "m1") => traced(moment(id, kind, text, "agent:Concierge", "Concierge", at), "Lena Ortiz", message);
    const ms = [
      lena("1", "memory", "Staging resets every Sunday night", 10),
      concierge("2", "memory", "Saved as mem:staging-resets-sunday", 20),
      lena("3", "decision", "Postgres for the job queue", 11),
      concierge("4", "decision", "Noted: the job queue moves to Postgres", 21),
      // A memory the agent puts in words for a message with no memory of the person's own stays.
      concierge("7", "memory", "Lena prefers short replies", 30, "m2"),
      // So does a different memory the agent notes in the same message as the person's.
      concierge("8", "memory", "Also noting: Dev reviews schemas on Mondays", 23),
    ];
    const all = memoryItems(ms, new Set(), "all");
    expect(all.map((i) => [i.id, i.category, creditLine(i)])).toEqual([
      ["7", "memory", "Lena Ortiz via Concierge"],
      ["8", "memory", "Lena Ortiz via Concierge"],
      ["3", "decision", "Lena Ortiz"],
      ["1", "memory", "Lena Ortiz"],
    ]);
    // Counts match under every filter: the echo is gone from People too.
    expect(memoryItems(ms, new Set(), "people").map((i) => i.id)).toEqual(["7", "8", "3", "1"]);
  });

  it("links an item back to the line it came from in the chat, or to nothing once the thread has lost it", () => {
    const turn = (id: string, at: number, replies: number[], posted = false) =>
      ({ id, at, text: "", to: "p", label: "", answered: true, posted, author: { name: "", role: "host" }, replies: replies.map((r) => ({ at: r, text: "x", isFinal: true })) }) as never;
    const turns = [turn("m1", 100, [200, 300]), turn("o1", 400, [400], true)];
    expect(chatKey(turns, "m1", 100)).toBe("m1");
    expect(chatKey(turns, "m1", 300)).toBe("m1#1");
    expect(chatKey(turns, "m1")).toBe("m1");
    // A posted note's line is its first reply, though it shares the turn's time.
    expect(chatKey(turns, "o1", 400)).toBe("o1#0");
    expect(chatKey(turns, "gone", 1)).toBeNull();
    expect(chatKey(turns, null)).toBeNull();
  });
});

it("keys a kept find so a memory pill can link it", () => {
  expect(keptKey("mom_01ABcd")).toBe("find-mom-01abcd");
  expect(keptKey("_a:b_")).toBe("find-a-b");
  expect(splitMemoryKeys(`see mem:${keptKey("mom_01ABcd")}`).at(-1)?.key).toBe("find-mom-01abcd");
  expect(keptKey("x".repeat(200))).toHaveLength(100);
});

describe("the relationship graph", () => {
  const beads = [bead("srch-41", "Fresher search results", "epic"), bead("srch-44", "Raise the crawl rate", "task", "srch-41"), bead("srch-43", "Tests for the flag", "task", "srch-41"), bead("srch-50", "Loose task")];
  const known = new Set(beads.map((b) => b.id));
  const items = memoryItems(
    [
      moment("d", "decision", "Start srch-44 with 500 sites", "person:Marcus Webb", "Marcus Webb", 1),
      moment("a", "decision", "I'll cover srch-43 and srch-44", "agent:tests", "tests", 2),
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
    const said = { by: "DROdio", at: 1_797_124_800_000, message: "m7" };
    const saved = [
      { key: "crawl-cap", text: "Cap srch-44 at 4x", priority: 1, said },
      { key: "idle", text: "Never idle", priority: null, said: null },
    ];
    const items = savedItems(saved, new Set(["srch-44"]));
    expect(items.map((i) => [i.id, i.origin, i.category, i.key, i.priority, i.beads])).toEqual([
      ["mem:crawl-cap", "saved", "memory", "crawl-cap", 1, ["srch-44"]],
      ["mem:idle", "saved", "memory", "idle", null, []],
    ]);
    // Each names the human it came from, when, and its message; one saved without that says so.
    expect(items.map((i) => [creditLine(i), i.at, i.message, i.source])).toEqual([
      ["DROdio", 1_797_124_800_000, "m7", "person"],
      ["Not recorded", 0, null, "unknown"],
    ]);
    expect(savedItems(saved, new Set(), "people").map((i) => i.key)).toEqual(["crawl-cap"]);
    expect(savedItems(saved, new Set(), "agents")).toEqual([]);
    const found = memoryItems([moment("1", "memory", "x", "person:Lena Ortiz", "Lena Ortiz")], new Set(), "all");
    expect(found[0].origin).toBe("found");
  });
});

describe("a moment kind Sparkle's organization doesn't define", () => {
  it("says nothing when every kind is defined", () => {
    expect(missingNote(undefined)).toBeNull();
    expect(missingNote([])).toBeNull();
  });

  it("names every missing moment without directing people to an organization manager", () => {
    const note = missingNote(["memory", "coding_rule", "gotcha"]);
    expect(note).toContain('has no "Memory", "Coding rule", or "Gotcha" finder switched on');
    expect(missingNote(["memory"])).toContain('has no "Memory" finder switched on');
    expect(note).not.toContain("Whoever manages");
    expect(note).not.toContain("only decisions and actions");
    // Plain words: Sparkle's setup terms meant nothing to the person reading it.
    expect(note).not.toContain("custom moments");
    expect(note).not.toContain("organization");
  });
});

it("links hyphen memory aliases only for known saved keys and leaves lookalikes alone", () => {
 const known=(key:string)=>key==="release-rule";
 expect(splitMemoryKeys("mem-release-rule.",known)).toEqual([{text:"mem:release-rule",key:"release-rule"},{text:"."}]);
 for(const text of ["mem-leak", "item-mem-x", "mem-"]) expect(splitMemoryKeys(text,known)).toEqual([{text}]);
});

describe("moment kinds", () => {
  it("shows the catalog's starter moments, each under its own label", () => {
    const ms = [
      moment("g", "gotcha", "The crawler ignores robots.txt on retries", "person:Lena Ortiz", "Lena Ortiz", 3),
      moment("b", "blocker", "Waiting on Marcus for the crawl rate", "agent:crawler", "crawler", 2),
      moment("c", "coding_rule", "Every ranking change ships behind a flag", "person:Priya Raman", "Priya Raman", 1),
      moment("r", "request.do", "Add a freshness test", "person:Lena Ortiz", "Lena Ortiz", 0),
    ];
    const items = memoryItems(ms, new Set(), "all");
    expect(items.map((i) => [i.id, i.kind, i.category, kindLabel(i.kind)])).toEqual([
      ["g", "gotcha", "memory", "Gotcha"],
      ["c", "coding_rule", "memory", "Coding rule"],
    ]);
    expect(kindsIn(items)).toEqual([
      { key: "gotcha", label: "Gotcha" },
      { key: "coding_rule", label: "Coding rule" },
    ]);
    expect(items.filter((i) => passesKind(i, "gotcha")).map((i) => i.id)).toEqual(["g"]);
    expect(items.filter((i) => passesKind(i, null))).toHaveLength(2);
  });

  it("keeps a kind the catalog has switched off out of Memory", () => {
    expect(categoryOf("rejected_option")).toBeNull();
    expect(memoryItems([moment("f", "rejected_option", "x", "person:A", "A")], new Set(), "all")).toEqual([]);
  });

  it("gives saved memories the memory kind", () => {
    const [it] = savedItems([{ key: "k", text: "Staging resets on Sunday", priority: null, said: null }], new Set(), "all");
    expect([it.kind, kindLabel(it.kind)]).toEqual(["memory", "Memory"]);
  });
});

it("spells who a memory is credited to as they do", () => {
  expect(creditLine({ human: "drodio", via: null, source: "person" })).toBe("DROdio");
  expect(creditLine({ human: "drodio", via: "ranker", source: "person" })).toBe("DROdio via ranker");
});

it("offers a person once, spelled as they do, and finds what every spelling of them recorded", () => {
  const by = (human: string) => ({ human, via: null, source: "person" }) as Item;
  const items = [by("drodio"), by("DROdio"), by("Pat")];
  expect(creatorsIn(items).people).toEqual(["DROdio", "Pat"]);
  expect(items.filter((it) => passes(it, "person:DROdio"))).toHaveLength(2);
});
