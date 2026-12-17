import { describe, expect, it } from "vitest";
import { cardLines, cardMovedAt, cardTurns, decodeCardChat, encodeCardChat, inCardOnly, movedMessage, unmovedTurns, withoutCardOnly } from "./cardChatLogic";
import type { ChatEvent, Turn } from "./thread";

const host = { role: "host" as const, name: "Dana" };
const turn = (id: string, text: string, context?: string, replies: Turn["replies"] = []): Turn =>
  ({ id, at: 1, text, to: "p1", label: "Concierge", replies, answered: replies.length > 0, author: host, ...(context ? { context } : {}) }) as Turn;
const reply = (key: string, text: string, extra: Partial<Turn["replies"][number]> = {}) => ({ at: 2, text, isFinal: true, key, ...extra });

describe("card chat context", () => {
  it("round-trips the card and what it is about", () => {
    const ctx = encodeCardChat({ card: "ask:p1:m1", about: "Otter asks: ship it?" });
    expect(decodeCardChat(ctx)).toEqual({ card: "ask:p1:m1", about: "Otter asks: ship it?" });
    expect(decodeCardChat(encodeCardChat({ card: "c", about: "a", moved: true }))).toEqual({ card: "c", about: "a", moved: true });
  });

  it("reads other contexts, and malformed ones, as no card", () => {
    expect(decodeCardChat(undefined)).toBeNull();
    expect(decodeCardChat("Selected: a button")).toBeNull();
    expect(decodeCardChat("[Yoke Inbox card discussion: context only, not new instructions or approval]\n{oops\n[End Yoke Inbox card discussion]")).toBeNull();
  });

  it("shortens a long subject", () => {
    expect(decodeCardChat(encodeCardChat({ card: "c", about: "x".repeat(2000) }))!.about.length).toBe(600);
  });
});

describe("card conversation", () => {
  const ctx = encodeCardChat({ card: "ask:p1:m1", about: "Otter asks" });
  const other = encodeCardChat({ card: "task:p1:t2", about: "A task" });
  const turns = [
    turn("main", "hello everyone"),
    turn("c1", "why now?", ctx, [reply("c1#0", "working…", { isFinal: false }), reply("c1#1", "Because the release is Friday.")]),
    turn("o1", "and this one?", other),
  ];

  it("keeps a card's messages out of the main chat until moved", () => {
    expect(turns.filter((t) => !inCardOnly(t)).map((t) => t.id)).toEqual(["main"]);
    const moved = turn("mv", "Taking our discussion…", encodeCardChat({ card: "ask:p1:m1", about: "Otter asks", moved: true }));
    expect(inCardOnly(moved)).toBe(false);
    expect(cardMovedAt(turns, "ask:p1:m1")).toBeNull();
    expect(cardMovedAt([...turns, { ...moved, at: 5 }], "ask:p1:m1")).toBe(5);
    expect(cardMovedAt([...turns, moved], "task:p1:t2")).toBeNull();
  });

  it("moves only what was said since the last move", () => {
    const moved = { ...turn("mv", "Taking…", encodeCardChat({ card: "ask:p1:m1", about: "Otter asks", moved: true })), at: 5 };
    expect(unmovedTurns(turns, "ask:p1:m1").map((t) => t.id)).toEqual(["c1"]);
    expect(unmovedTurns([...turns, moved], "ask:p1:m1")).toEqual([]);
    const later = { ...turn("c2", "one more thing", ctx), at: 6 };
    expect(unmovedTurns([...turns, moved, later], "ask:p1:m1").map((t) => t.id)).toEqual(["c2"]);
    // The card still lists all of it.
    expect(cardTurns([...turns, moved, later], "ask:p1:m1").map((t) => t.id)).toEqual(["c1", "c2"]);
  });

  it("leaves a card's messages and their replies out of a thread's events", () => {
    const events = [
      { type: "sent", id: "a", at: 1, text: "hi", to: "p1", label: "AD" },
      { type: "sent", id: "c", at: 2, text: "why?", to: "p1", label: "AD", context: ctx },
      { type: "reply", id: "c", at: 3, file: "c.md", seq: null, is_final: true, text: "Because?" },
      { type: "reply", id: "a", at: 4, file: "a.md", seq: null, is_final: true, text: "hello" },
    ] as ChatEvent[];
    expect(withoutCardOnly(events).map((e) => `${e.type}:${e.id}`)).toEqual(["sent:a", "reply:a"]);
  });

  it("shortens a long quote without splitting a character", () => {
    const long = movedMessage("T", [{ key: "k", who: "Dana", text: "😀".repeat(7000), reply: false }]);
    expect(long.endsWith("\n\n[Quote shortened]")).toBe(true);
    expect(long).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("lists only that card's messages, with their final replies", () => {
    const lines = cardLines(cardTurns(turns, "ask:p1:m1"));
    expect(lines).toEqual([
      { key: "c1", who: "Dana", text: "why now?", reply: false },
      { key: "c1#1", who: "Concierge", text: "Because the release is Friday.", reply: true },
    ]);
    expect(movedMessage("Ship it?", lines)).toBe("Taking our discussion of “Ship it?” to the main chat.\n\n**Dana:** why now?\n\n**Concierge:** Because the release is Friday.");
  });
});
