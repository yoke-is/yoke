import { describe, expect, it } from "vitest";
import { inboxCount, inboxOf, mentions, startCursors } from "./inboxLogic";
import { HOST, NEEDS_ANSWER_MARKER, type ChatEvent } from "./thread";

const ask = (text: string) => `${NEEDS_ANSWER_MARKER}\n${text}`;
const ana = { id: "m-ana", name: "Ana", role: "guest" as const };
const project = (id: string, reachable: string[] = []) => ({ id, name: id.toUpperCase(), concierge: "AD", reachable: new Set(reachable) });

const events: ChatEvent[] = [
  { type: "sent", id: "s1", at: 10, text: "Ship the build", to: "p", label: "AD" },
  { type: "reply", id: "s1", at: 20, file: "f", seq: 1, is_final: true, text: "Shipped it." },
  { type: "sent", id: "s2", at: 30, text: "@DROdio can you look at this?", to: "p", label: "AD", author: ana },
  { type: "sent", id: "s3", at: 31, text: "@DROdiox isn't you", to: "p", label: "AD", author: ana },
  { type: "posted", id: "p1", at: 40, file: "g", text: ask("Deploy to production now?") },
  { type: "agent_chat", id: "a1", at: 50, from: { name: "fern", project: "p" }, to: { name: "DROdio", project: "p" }, text: "Done, and @drodio the logs are in." },
];

describe("inboxOf", () => {
  it("lists questions waiting on you, mentions of you and replies in your threads after the cursor, newest first", () => {
    const inbox = inboxOf([project("p", ["fern"])], new Map([["p", events]]), HOST, ["DROdio"], { p: 5 });
    expect(inbox.answer.map((i) => [i.key, i.who])).toEqual([["p1", "AD"]]);
    expect(inbox.mentions.map((i) => [i.key, i.who])).toEqual([["a1", "fern"], ["s2", "Ana"]]);
    expect(inbox.replies.map((i) => [i.key, i.who, i.text])).toEqual([["s1", "AD", "Shipped it."]]);
    expect(inbox.answer[0].projectName).toBe("P");
    expect(inboxCount(inbox)).toBe(4);
  });

  it("what is at or before the cursor has been seen; a question still waits", () => {
    const inbox = inboxOf([project("p")], new Map([["p", events]]), HOST, ["DROdio"], { p: 50 });
    expect(inbox.mentions).toEqual([]);
    expect(inbox.replies).toEqual([]);
    expect(inbox.answer.map((i) => i.key)).toEqual(["p1"]);
  });

  it("an answered question leaves; your own messages never count as mentions", () => {
    const answered: ChatEvent[] = [...events, { type: "sent", id: "s4", at: 60, text: "Yes, deploy. @DROdio note to self", to: "p", label: "AD" }];
    const inbox = inboxOf([project("p")], new Map([["p", answered]]), HOST, ["DROdio"], { p: 0 });
    expect(inbox.answer).toEqual([]);
    expect(inbox.mentions.map((i) => i.key)).not.toContain("s4");
  });

  it("a project with no cursor shows no history, and one without a loaded thread shows nothing", () => {
    expect(inboxCount(inboxOf([project("p"), project("q")], new Map([["p", events.slice(0, 4)]]), HOST, ["DROdio"], {}))).toBe(0);
  });
});

it("a reply to a message sent to one agent comes from that agent", () => {
  const toAtlas: ChatEvent[] = [
    { type: "sent", id: "a1", at: 10, text: "@Atlas tidy the map", to: "p", label: "Atlas", cook: "Atlas" },
    { type: "reply", id: "a1", at: 20, file: "f", seq: null, is_final: true, text: "Tidied." },
  ];
  expect(inboxOf([project("p")], new Map([["p", toAtlas]]), HOST, [], { p: 0 }).replies.map((i) => i.who)).toEqual(["Atlas"]);
});

describe("mentions", () => {
  it("matches the whole @-name, any case, not a longer name or an email", () => {
    expect(mentions("hi @drodio.", ["DROdio"])).toBe(true);
    expect(mentions("@DROdio", ["DROdio"])).toBe(true);
    expect(mentions("hi @DROdiox", ["DROdio"])).toBe(false);
    expect(mentions("mail x@DROdio", ["DROdio"])).toBe(false);
    expect(mentions("hi @Ana", [" "])).toBe(false);
  });
});

it("startCursors starts a project with a loaded thread at its newest message, and leaves the rest", () => {
  expect(startCursors([{ id: "p" }, { id: "q" }, { id: "r" }], new Map([["p", events], ["r", []]]), { q: 3 }, 99)).toEqual({ p: 50, r: 99 });
  expect(startCursors([{ id: "q" }], new Map(), { q: 3 }, 99)).toBeNull();
});
