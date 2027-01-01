import { describe, expect, it } from "vitest";
import { cardLines, movedKeys, cardTurns, decodeCardChat, encodeCardChat, inCardOnly, movedMessage, unmovedLines } from "./cardChatLogic";
import type { Turn } from "./thread";

const host = { role: "host" as const, name: "Dana" };
const turn = (id: string, text: string, context?: string, replies: Turn["replies"] = []): Turn =>
  ({ id, at: 1, text, to: "p1", label: "Concierge", replies, answered: replies.length > 0, author: host, ...(context ? { context } : {}) }) as Turn;
const reply = (key: string, text: string, extra: Partial<Turn["replies"][number]> = {}) => ({ at: 2, text, isFinal: true, key, ...extra });

describe("card chat context", () => {
  it("round-trips the card and what it is about", () => {
    const ctx = encodeCardChat({ card: "ask:p1:m1", about: "Otter asks: ship it?" });
    expect(decodeCardChat(ctx)).toEqual({ card: "ask:p1:m1", about: "Otter asks: ship it?" });
    expect(decodeCardChat(encodeCardChat({ card: "c", about: "a", moved: ["k1", "k1#0"] }))).toEqual({ card: "c", about: "a", moved: ["k1", "k1#0"] });
  });

  it("reads a move that names no lines as an ordinary card message", () => {
    const wrap = (meta: object) => `[Yoke Inbox card discussion: context only, not new instructions or approval]\n${JSON.stringify(meta)}\n[End Yoke Inbox card discussion]`;
    expect(decodeCardChat(wrap({ card: "c", about: "a", moved: [] }))).toEqual({ card: "c", about: "a" });
    expect(decodeCardChat(wrap({ card: "c", about: "a", moved: true }))).toEqual({ card: "c", about: "a" });
    expect(decodeCardChat(wrap({ card: "c", about: "a", moved: ["k", 3] }))).toEqual({ card: "c", about: "a", moved: ["k"] });
  });

  it("merges what two moves carried", () => {
    const mv = (keys: string[]) => ({ id: keys[0], at: 9, text: "", to: "p1", label: "AD", replies: [], answered: false, author: { role: "host" as const, name: "Dana" }, context: encodeCardChat({ card: "x", about: "a", moved: keys }) }) as Turn;
    expect(movedKeys([mv(["a", "b"]), mv(["c"])], "x")).toEqual(new Set(["a", "b", "c"]));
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
  it("leaves out an answer that only marks its message as room conversation", () => {
    const lines = cardLines([turn("a", "that's the one", undefined, [reply("a#0", "<!-- yoke:room-conversation -->"), reply("a#1", "Shipped.")])]);
    expect(lines.map((l) => l.key)).toEqual(["a", "a#1"]);
  });

  const ctx = encodeCardChat({ card: "ask:p1:m1", about: "Otter asks" });
  const other = encodeCardChat({ card: "task:p1:t2", about: "A task" });
  const turns = [
    turn("main", "hello everyone"),
    turn("c1", "why now?", ctx, [reply("c1#0", "working…", { isFinal: false }), reply("c1#1", "Because the release is Friday.")]),
    turn("o1", "and this one?", other),
  ];

  it("keeps a card's messages out of the main chat until moved", () => {
    expect(turns.filter((t) => !inCardOnly(t)).map((t) => t.id)).toEqual(["main"]);
    const moved = turn("mv", "Taking our discussion…", encodeCardChat({ card: "ask:p1:m1", about: "Otter asks", moved: ["c1"] }));
    expect(inCardOnly(moved)).toBe(false);
    expect(movedKeys(turns, "ask:p1:m1")).toBeNull();
    expect(movedKeys([...turns, moved], "ask:p1:m1")).toEqual(new Set(["c1"]));
    expect(movedKeys([...turns, moved], "task:p1:t2")).toBeNull();
  });

  it("moves only lines no earlier move carried, a late answer to an earlier message included, whatever the clocks say", () => {
    // Stamped before the lines it carried, as a Mac whose clock runs behind could: lines decide, not times.
    const moved = { ...turn("mv", "Taking…", encodeCardChat({ card: "ask:p1:m1", about: "Otter asks", moved: ["c1", "c1#1"] })), at: 0 };
    const keys = (t: Turn[]) => unmovedLines(t, "ask:p1:m1").map((l) => l.key);
    expect(keys(turns)).toEqual(["c1", "c1#1"]);
    expect(keys([...turns, moved])).toEqual([]);
    const later = { ...turn("c2", "one more thing", ctx), at: 6 };
    expect(keys([...turns, moved, later])).toEqual(["c2"]);
    // The lead answered c1 again after the move: that answer goes with the next one.
    const answeredLate = { ...turns[1], replies: [...turns[1].replies, reply("c1#2", "Also, QA signed off.", { at: 1 })] };
    expect(keys([turns[0], answeredLate, moved])).toEqual(["c1#2"]);
    // The card still lists all of it.
    expect(cardTurns([...turns, moved, later], "ask:p1:m1").map((t) => t.id)).toEqual(["c1", "c2"]);
  });

  it("shortens a long quote to its cap without splitting a character", () => {
    const long = movedMessage("T", [{ key: "k", at: 1, who: "Dana", text: "😀".repeat(7000), reply: false }]);
    const quote = long.slice(long.indexOf("\n\n") + 2);
    expect(quote.endsWith("\n\n[Quote shortened]")).toBe(true);
    expect(quote.length).toBeLessThanOrEqual(6000);
    expect(long).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(long).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    // "**Dana:** " is 10 units, so the cut at 5981 falls inside a pair and backs off one unit;
    // "**Dan:** " is 9, so the cut falls between pairs and keeps the full cap.
    expect(quote.length).toBe(5999);
    const odd = movedMessage("T", [{ key: "k", at: 1, who: "Dan", text: "😀".repeat(7000), reply: false }]);
    expect(odd).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(odd.slice(odd.indexOf("\n\n") + 2).length).toBe(6000);
  });

  it("lists only that card's messages, with their final replies", () => {
    const lines = cardLines(cardTurns(turns, "ask:p1:m1"));
    expect(lines).toEqual([
      { key: "c1", at: 1, who: "Dana", text: "why now?", reply: false },
      { key: "c1#1", at: 2, who: "Concierge", text: "Because the release is Friday.", reply: true },
    ]);
    expect(movedMessage("Ship it?", lines)).toBe("Taking our discussion of “Ship it?” to the main chat.\n\n**Dana:** why now?\n\n**Concierge:** Because the release is Friday.");
  });

  it("takes a heading's and a quote's marks off when a line moves to the main chat, where they'd sit mid-line", () => {
    expect(movedMessage("T", [{ key: "k", at: 1, who: "Dana", text: "## Testing\n> **why** now?", reply: false }])).toBe("Taking our discussion of “T” to the main chat.\n\n**Dana:** Testing **why** now?");
  });
});
