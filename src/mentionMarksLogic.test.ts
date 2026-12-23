import { describe, expect, it } from "vitest";
import { KEPT, MARK_DAYS, markOpened, mentionMarks, openedIn, withMentionMarks } from "./mentionMarksLogic";
import type { Inbox, InboxItem } from "./inboxLogic";
import { personMentions } from "./peopleMentionLogic";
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
    expect(mentionMarks(turns, HOST, me, new Set(), new Set(), NOW, []).map((t) => t.id)).toEqual(["a"]);
  });

  it("marks the viewer's own message that names them, a reminder to themself, but not one to everyone", () => {
    const turns = [turn("r", "@dan renew the domain on Friday", HOST), turn("g", "@all-people standup moved", HOST), turn("o", "@all-people from Mark")];
    const handles = ["dan", "all-people"];
    expect(mentionMarks(turns, HOST, handles, new Set(), new Set(), NOW, ["dan"]).map((t) => t.id)).toEqual(["r", "o"]);
    // Opened, it is done with, as any mention.
    expect(mentionMarks(turns, HOST, handles, new Set(["r"]), new Set(), NOW, ["dan"]).map((t) => t.id)).toEqual(["o"]);
  });

  it("marks a whole name written with a space for that person, not for who shares their first name", () => {
    const people = personMentions("p", [{ name: "Sam Rivera", self: true }, { name: "Sam Lee" }], []);
    const turns = [turn("mine", "@Sam Rivera can you look?"), turn("other", "@Sam Lee can you look?")];
    expect(mentionMarks(turns, HOST, ["Sam-Rivera"], new Set(), new Set(), NOW, [], people).map((t) => t.id)).toEqual(["mine"]);
  });

  it("drops a mention once opened, and leaves it red when it also waits on the viewer's answer", () => {
    const turns = [turn("a", "@dan one"), turn("b", "@dan two")];
    expect(mentionMarks(turns, HOST, me, new Set(["a"]), new Set(), NOW, []).map((t) => t.id)).toEqual(["b"]);
    expect(mentionMarks(turns, HOST, me, new Set(), new Set(["b"]), NOW, []).map((t) => t.id)).toEqual(["a"]);
  });

  it("counts one message sent to several recipients once, and skips posted and cancelled ones", () => {
    const turns = [turn("a1", "@dan both", mark, { group_id: "g" }), turn("a2", "@dan both", mark, { group_id: "g" }), turn("p", "@dan", mark, { posted: true }), turn("x", "@dan", mark, { cancelled: true })];
    expect(mentionMarks(turns, HOST, me, new Set(), new Set(), NOW, []).map((t) => t.id)).toEqual(["a1"]);
    expect(mentionMarks(turns, HOST, me, new Set(["g"]), new Set(), NOW, [])).toEqual([]);
  });

  it("leaves a multi-recipient message red when a later delivery waits on the viewer's answer", () => {
    const turns = [turn("a1", "@dan both", mark, { group_id: "g" }), turn("a2", "@dan both", mark, { group_id: "g" })];
    expect(mentionMarks(turns, HOST, me, new Set(), new Set(["a2"]), NOW, [])).toEqual([]);
  });

  it("marks only mentions from the last week", () => {
    const turns = [turn("old", "@dan long ago", mark, { at: NOW - (MARK_DAYS * 86_400_000 + 1) }), turn("new", "@dan today")];
    expect(mentionMarks(turns, HOST, me, new Set(), new Set(), NOW, []).map((t) => t.id)).toEqual(["new"]);
  });

  it("marks nothing when the viewer has no handles", () => {
    expect(mentionMarks([turn("a", "@dan")], HOST, [], new Set(), new Set(), NOW, [])).toEqual([]);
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

describe("withMentionMarks", () => {
  const item = (key: string, at: number, extra: Partial<InboxItem> = {}): InboxItem => ({ project: "p", projectName: "Site", key, at, who: "Mark Lee", text: "@dan", ...extra });
  const empty = (): Inbox => ({ answer: [], mentions: [], replies: [] });

  it("marks a listed mention blue, keyed to open it, and leaves the rest as they were", () => {
    const a = turn("a", "@dan one", mark, { at: 5 });
    const inbox = { ...empty(), mentions: [item("a", 5), item("z", 9)] };
    const out = withMentionMarks(inbox, [{ project: "p", projectName: "Site", turns: [a], unread: [a] }]);
    expect(out.mentions.map((i) => [i.key, i.mention ?? null])).toEqual([["z", null], ["a", "a"]]);
    expect(inbox.mentions[0].mention).toBeUndefined();
  });

  it("adds an unopened mention the inbox doesn't list, newest first, named by its author", () => {
    const old = turn("old", "@dan earlier", mark, { at: 3 });
    const out = withMentionMarks({ ...empty(), mentions: [item("z", 9)] }, [{ project: "p", projectName: "Site", turns: [old], unread: [old] }]);
    expect(out.mentions).toEqual([item("z", 9), { project: "p", projectName: "Site", key: "old", at: 3, who: "Mark Lee", text: "@dan earlier", mention: "old" }]);
  });

  it("marks every delivery of a message sent to several recipients, and adds none of them twice", () => {
    const a1 = turn("a1", "@dan both", mark, { group_id: "g", at: 4 }), a2 = turn("a2", "@dan both", mark, { group_id: "g", at: 4 });
    const listed = withMentionMarks({ ...empty(), mentions: [item("a2", 4)] }, [{ project: "p", projectName: "Site", turns: [a1, a2], unread: [a1] }]);
    expect(listed.mentions.map((i) => [i.key, i.mention])).toEqual([["a2", "g"]]);
    const added = withMentionMarks(empty(), [{ project: "p", projectName: "Site", turns: [a1, a2], unread: [a1] }]);
    expect(added.mentions.map((i) => [i.key, i.mention])).toEqual([["a1", "g"]]);
  });

  it("keeps projects apart and returns the same inbox when nothing is unread", () => {
    const a = turn("a", "@dan", mark, { at: 5 });
    const inbox = { ...empty(), mentions: [item("a", 6, { project: "q", projectName: "Other" })] };
    const out = withMentionMarks(inbox, [{ project: "p", projectName: "Site", turns: [a], unread: [a] }]);
    expect(out.mentions.map((i) => [i.project, i.mention ?? null])).toEqual([["q", null], ["p", "a"]]);
    expect(withMentionMarks(inbox, [{ project: "p", projectName: "Site", turns: [a], unread: [] }])).toBe(inbox);
  });
});
