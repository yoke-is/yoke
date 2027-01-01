import { describe, expect, it } from "vitest";
import { answerLine, askIn, choiceRefusal, markedBead, readingCard, readingMarker, readingsIn, type BeadFacts, type ReadingAnswer } from "./readingLogic";
import type { ChatEvent } from "./thread";

const A = "01MA2R7PVQZH4EQDN36ZJBBQ8H";
const B = "01MA2R7PVQZH4EQDN36ZJBBQ8J";
const POST = "01MA2R7PVQZH4EQDN36ZJBBQ8K";
const marker = (fields: string) => `<!-- yoke:one-reading ${fields} -->\nI propose a CSV with a one-page PDF summary. I recommend Agree.`;
const ok = marker(`bead=task-7k2.6 a=msg-${A} b=msg-${B}`);

const facts = (over: Partial<BeadFacts> = {}): BeadFacts => ({
  ids: new Set(["yoke-7k2", "yoke-7k2.6"]),
  epic: (id) => (id === "yoke-7k2" ? true : id === "yoke-7k2.6" ? false : undefined),
  held: new Set(["yoke-7k2.6"]),
  column: () => "blocked",
  owner: () => undefined,
  ...over,
});
const thread: ChatEvent[] = [
  { type: "sent", id: A, at: 1_000, text: "Make the export a CSV", to: "p", label: "AD", author: { id: "m1", name: "Ana", role: "guest" } },
  { type: "sent", id: B, at: 2_000, text: "The export should be a PDF summary", to: "p", label: "AD" },
  { type: "posted", id: POST, at: 3_000, file: "reading.md", text: ok },
];

describe("readingMarker", () => {
  it("reads the bead and both asks", () => {
    expect(readingMarker(ok)).toEqual({ bead: "task-7k2.6", a: A, b: B });
    expect(readingMarker(marker(`b=msg-${B} a=msg-${A} bead=yoke-7k2.6`))).toEqual({ bead: "yoke-7k2.6", a: A, b: B });
    // Asks read from the project's server, sent from a Mac and from the web app.
    const web = "s-3f2b9c1a-7d4e-4b8a-9c2f-1a2b3c4d5e6f";
    expect(readingMarker(marker(`bead=task-7k2.6 a=msg-s-${A} b=msg-${web}`))).toEqual({ bead: "task-7k2.6", a: `s-${A}`, b: web });
  });
  it("is undefined for words with no marker, and for one in code", () => {
    expect(readingMarker("Plain reply")).toBeUndefined();
    expect(readingMarker("`<!-- yoke:one-reading bead=task-1 -->`")).toBeUndefined();
    expect(readingMarker(`\`\`\`\n${ok}\n\`\`\``)).toBeUndefined();
  });
  it("is null for a marker Yoke can't read", () => {
    expect(readingMarker(marker(`bead=task-7k2.6 a=msg-${A}`))).toBeNull();
    expect(readingMarker(marker(`a=msg-${A} b=msg-${B}`))).toBeNull();
    expect(readingMarker(marker(`bead=task-7k2.6 a=msg-${A} b=msg-${A}`))).toBeNull();
    expect(readingMarker(marker(`bead=task-7k2.6 a=${A} b=msg-${B}`))).toBeNull();
    expect(readingMarker(marker(`bead=task-7k2.6 a=msg-${A} b=msg-${B} c=msg-${POST}`))).toBeNull();
    expect(readingMarker(marker(`bead=task-7k2.6 bead=task-1 a=msg-${A} b=msg-${B}`))).toBeNull();
    expect(readingMarker("<!-- yoke:one-reading -->")).toBeNull();
    expect(readingMarker(`${ok}\n${ok}`)).toBeNull();
  });
});

describe("markedBead", () => {
  it("finds the bead by id or by its task-/epic- name, and the kind must match", () => {
    expect(markedBead("task-7k2.6", facts())).toBe("yoke-7k2.6");
    expect(markedBead("epic-7k2", facts())).toBe("yoke-7k2");
    expect(markedBead("yoke-7k2.6", facts())).toBe("yoke-7k2.6");
    expect(markedBead("epic-7k2.6", facts())).toBeUndefined();
    expect(markedBead("task-9zz", facts())).toBeUndefined();
  });
});

describe("askIn", () => {
  it("is the person's own message, or says it can't be found", () => {
    expect(askIn(thread, A)).toEqual({ id: A, found: true, author: { id: "m1", name: "Ana", role: "guest" }, at: 1_000, text: "Make the export a CSV" });
    expect(askIn(thread, B)).toMatchObject({ found: true, author: { name: "", role: "host" } });
    expect(askIn(thread, "01MA2R7PVQZH4EQDN36ZJBBQ8Z")).toEqual({ id: "01MA2R7PVQZH4EQDN36ZJBBQ8Z", found: false });
  });
});

describe("readingCard", () => {
  it("shows both asks in their own words, held, under a bead the chat knows", () => {
    const card = readingCard(ok, POST, 3_000, thread, facts({ owner: () => "eng1" }))!;
    expect(card.bead).toBe("yoke-7k2.6");
    expect([card.a, card.b].map((x) => x.found && x.text)).toEqual(["Make the export a CSV", "The export should be a PDF summary"]);
    expect([card.held, card.owner, card.closed]).toEqual([true, "eng1", null]);
  });
  it("shows a side whose message isn't in the thread as missing, not the agent's words", () => {
    const card = readingCard(ok, POST, 3_000, thread.filter((e) => e.id !== A), facts())!;
    expect(card.a).toEqual({ id: A, found: false });
    expect(card.b.found).toBe(true);
  });
  it("says agents aren't held when the bead has no label", () => {
    expect(readingCard(ok, POST, 3_000, thread, facts({ held: new Set() }))!.held).toBe(false);
  });
  it("draws no card for a marker it can't read or a bead the chat doesn't know", () => {
    expect(readingCard(marker(`bead=task-7k2.6 a=msg-${A}`), POST, 3_000, thread, facts())).toBeNull();
    expect(readingCard(marker(`bead=task-9zz a=msg-${A} b=msg-${B}`), POST, 3_000, thread, facts())).toBeNull();
    expect(readingCard("No marker here", POST, 3_000, thread, facts())).toBeNull();
  });
  it("closes once the agent resolves it, or once the bead is done", () => {
    const resolved: ChatEvent[] = [...thread, { type: "posted", id: "01MA2R7PVQZH4EQDN36ZJBBQ8M", at: 4_000, file: "r.md", text: `Agreed.\n<!-- yoke:resolved msg-${POST} -->` }];
    expect(readingCard(ok, POST, 3_000, resolved, facts())!.closed).toBe("resolved");
    expect(readingCard(ok, POST, 3_000, thread, facts({ column: () => "done" }))!.closed).toBe("done");
    // A progress note doesn't settle it either.
    const noted: ChatEvent[] = [...thread, { type: "reply", id: B, at: 4_000, file: "n.md", seq: 2, is_final: false, text: `<!-- yoke:resolved msg-${POST} -->` }];
    expect(readingCard(ok, POST, 3_000, noted, facts())!.closed).toBeNull();
    // A person can't close it by typing the marker.
    const typed: ChatEvent[] = [...thread, { type: "sent", id: "01MA2R7PVQZH4EQDN36ZJBBQ8N", at: 4_000, text: `<!-- yoke:resolved msg-${POST} -->`, to: "p", label: "AD" }];
    expect(readingCard(ok, POST, 3_000, typed, facts())!.closed).toBeNull();
  });
});

describe("an answered card", () => {
  const given = (over: Partial<ReadingAnswer> = {}): ReadingAnswer => ({
    id: "r1", message: POST, card_at: 3_000, bead: "yoke-7k2.6", a: A, b: B, choice: "pick_a", by: "Dan", at: 5_000, undone: null, waits: null, ...over,
  });
  const resolvedAt = (at: number): ChatEvent[] => [...thread, { type: "posted", id: "01MA2R7PVQZH4EQDN36ZJBBQ8M", at, file: "r.md", text: `<!-- yoke:resolved msg-${POST} -->` }];
  const draw = (answers: ReadingAnswer[], events = thread, at = 3_000) => readingCard(ok, POST, at, events, facts(), answers)!;

  it("is closed by its answer, and open again once that is taken back", () => {
    expect(draw([given()]).closed).toBe("answered");
    const undone = given({ undone: ["Dan", 7_000] });
    expect([draw([undone]).closed, draw([undone]).answer?.id]).toEqual([null, "r1"]);
    // The Concierge settled the card for that answer; only a later word settles it again.
    expect(draw([undone], resolvedAt(6_000)).closed).toBeNull();
    expect(draw([undone], resolvedAt(8_000)).closed).toBe("resolved");
    expect(draw([undone, given({ id: "r2", at: 9_000 })]).closed).toBe("answered");
  });
  it("isn't answered by one for other asks, or by one from before it was flagged", () => {
    expect(draw([given({ b: POST })]).answer).toBeNull();
    expect(draw([given({ bead: "yoke-7k2" })]).answer).toBeNull();
    expect(draw([given()], thread, 6_000).answer).toBeNull();
  });
  it("says what still waits, and never that agents know before they do", () => {
    expect(answerLine(given(), false)).toBe("Dan chose Pick A. The Concierge was told.");
    expect(answerLine(given({ waits: "notice" }), true)).toBe("Dan chose Pick A. Agents are told after Resume.");
    expect(answerLine(given({ waits: "notice" }), false)).toBe("Dan chose Pick A. The Concierge hasn't been told yet.");
    expect(answerLine(given({ waits: "label" }), false)).toContain("still held");
    expect(answerLine(given({ undone: ["Dan", 6_000] }), false)).toBe("Dan took back Pick A. Work already done under it isn't undone.");
    expect(answerLine(given({ undone: ["Dan", 6_000], waits: "notice" }), true)).toBe("Dan took back Pick A. Agents are told after Resume. Work already done under it isn't undone.");
  });
  it("never says anyone was told of an answer given while the project had no agents", () => {
    expect(answerLine(given({ untold: true }), false)).toBe("Dan chose Pick A.");
    expect(answerLine(given({ untold: true, waits: "label" }), false)).toBe("Dan chose Pick A. It isn't finished yet.");
    expect(answerLine(given({ untold: true, undone: ["Dan", 6_000], waits: "label" }), false)).toBe("Dan took back Pick A. It isn't finished yet. Work already done under it isn't undone.");
  });
  it("can't pick an ask whose words aren't in the chat", () => {
    const card = draw([], thread.filter((e) => e.id !== A));
    expect(choiceRefusal(card, "pick_a", "x")).toBeTruthy();
    expect([choiceRefusal(card, "pick_b", "x"), choiceRefusal(card, "agree", "x"), choiceRefusal(card, "keep_both", "")]).toEqual([undefined, undefined, undefined]);
    expect(choiceRefusal(card, "agree", " ")).toBeTruthy();
  });
});

describe("readingsIn", () => {
  it("names the beads an agent's readable marker holds a card for", () => {
    expect(readingsIn(thread, facts(), "p")).toEqual(new Set(["yoke-7k2.6"]));
    // A person's message quoting a marker isn't the Concierge's card.
    const quoted: ChatEvent[] = [{ type: "sent", id: A, at: 1, text: ok, to: "p", label: "AD" }];
    expect(readingsIn(quoted, facts(), "p")).toEqual(new Set());
    const unread: ChatEvent[] = [{ type: "posted", id: POST, at: 1, file: "r.md", text: marker(`bead=task-7k2.6 a=msg-${A}`) }];
    expect(readingsIn(unread, facts(), "p")).toEqual(new Set());
    // A progress note isn't the agent's word to people, as the chat draws no card for it.
    const progress: ChatEvent[] = [{ type: "reply", id: POST, at: 1, file: "r.md", seq: 1, is_final: false, text: ok }];
    expect(readingsIn(progress, facts(), "p")).toEqual(new Set());
    // An answer on a message that went to another project's work isn't this chat's card.
    const elsewhere: ChatEvent[] = [
      { type: "sent", id: B, at: 1, text: "Ask there", to: "other", label: "Other" },
      { type: "reply", id: B, at: 2, file: "r.md", seq: null, is_final: true, text: ok },
    ];
    expect(readingsIn(elsewhere, facts(), "p")).toEqual(new Set());
    expect(readingsIn(elsewhere, facts(), "other")).toEqual(new Set(["yoke-7k2.6"]));
  });
});
