import { describe, expect, it } from "vitest";
import { KEPT, MARK_DAYS, markOpened, mentionMarks, openedIn } from "./mentionMarksLogic";
import { HOST, type Author, type Turn } from "./thread";

const mark: Author = { id: "u-mark", name: "Mark Lee", role: "guest" };
const turn = (id: string, text: string, author: Author = mark, extra: Partial<Turn> = {}): Turn => ({ id, at: NOW - 1000, text, to: "p", label: "AD", replies: [], answered: false, author, ...extra });
const me = ["dan"];
const NOW = 10 * 86_400_000;

function memory() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

describe("mentionMarks", () => {
  it("marks someone else's message that @-mentions the viewer", () => {
    const turns = [turn("a", "@dan can you look?"), turn("b", "no mention here"), turn("c", "hi @dan", HOST)];
    expect(mentionMarks(turns, HOST, me, new Set(), new Set(), NOW).map((t) => t.id)).toEqual(["a"]);
  });

  it("drops a mention once opened, and leaves it red when it also waits on the viewer's answer", () => {
    const turns = [turn("a", "@dan one"), turn("b", "@dan two")];
    expect(mentionMarks(turns, HOST, me, new Set(["a"]), new Set(), NOW).map((t) => t.id)).toEqual(["b"]);
    expect(mentionMarks(turns, HOST, me, new Set(), new Set(["b"]), NOW).map((t) => t.id)).toEqual(["a"]);
  });

  it("counts one message sent to several recipients once, and skips posted and cancelled ones", () => {
    const turns = [turn("a1", "@dan both", mark, { group_id: "g" }), turn("a2", "@dan both", mark, { group_id: "g" }), turn("p", "@dan", mark, { posted: true }), turn("x", "@dan", mark, { cancelled: true })];
    expect(mentionMarks(turns, HOST, me, new Set(), new Set(), NOW).map((t) => t.id)).toEqual(["a1"]);
    expect(mentionMarks(turns, HOST, me, new Set(["g"]), new Set(), NOW)).toEqual([]);
  });

  it("leaves a multi-recipient message red when a later delivery waits on the viewer's answer", () => {
    const turns = [turn("a1", "@dan both", mark, { group_id: "g" }), turn("a2", "@dan both", mark, { group_id: "g" })];
    expect(mentionMarks(turns, HOST, me, new Set(), new Set(["a2"]), NOW)).toEqual([]);
  });

  it("marks only mentions from the last week", () => {
    const turns = [turn("old", "@dan long ago", mark, { at: NOW - (MARK_DAYS * 86_400_000 + 1) }), turn("new", "@dan today")];
    expect(mentionMarks(turns, HOST, me, new Set(), new Set(), NOW).map((t) => t.id)).toEqual(["new"]);
  });

  it("marks nothing when the viewer has no handles", () => {
    expect(mentionMarks([turn("a", "@dan")], HOST, [], new Set(), new Set(), NOW)).toEqual([]);
  });
});

describe("opened mentions", () => {
  it("remember a click per project, and keep only the newest", () => {
    const store = memory();
    markOpened(store, "p", "a");
    markOpened(store, "q", "b");
    expect([...openedIn(store, "p")]).toEqual(["a"]);
    expect([...openedIn(store, "q")]).toEqual(["b"]);
    for (let i = 0; i < KEPT + 5; i++) markOpened(store, "p", `m${i}`);
    const kept = openedIn(store, "p");
    expect(kept.size).toBe(KEPT);
    expect(kept.has("a")).toBe(false);
    expect(kept.has(`m${KEPT + 4}`)).toBe(true);
  });

  it("survive a store that refuses writes", () => {
    const refusing = { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); } };
    expect(() => markOpened(refusing, "p", "a")).not.toThrow();
    expect(openedIn(refusing, "p").size).toBe(0);
  });

  it("read a damaged store as nothing opened", () => {
    const store = memory();
    store.setItem("yoke.mentionsOpened", "{not json");
    expect(openedIn(store, "p").size).toBe(0);
    markOpened(store, "p", "a");
    expect([...openedIn(store, "p")]).toEqual(["a"]);
  });
});
