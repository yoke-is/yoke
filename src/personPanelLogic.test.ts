import { describe, expect, it } from "vitest";
import { addedBy, asksFor, authorOf, sentBy } from "./personPanelLogic";
import type { LibraryItem } from "./libraryLogic";
import { personMentions } from "./peopleMentionLogic";
import { NEEDS_ANSWER_MARKER, type Author, type ChatEvent, type Turn } from "./thread";

const sam: Author = { id: "g1", name: "Sam", role: "guest" };
const host: Author = { name: "DROdio", role: "host" };
const turn = (id: string, at: number, author: Author, more: Partial<Turn> = {}): Turn =>
  ({ id, at, text: id, to: "p", label: "AP", replies: [], answered: false, author, ...more }) as Turn;

describe("sentBy", () => {
  it("lists only that person's messages, newest first, one per message sent to several agents", () => {
    const turns = [
      turn("a", 1, sam),
      turn("b", 2, host),
      turn("c", 3, sam, { group_id: "g" }),
      turn("d", 3, sam, { group_id: "g" }),
      turn("e", 4, { id: "g2", name: "Sam", role: "guest" }),
      turn("f", 5, sam, { posted: true } as Partial<Turn>),
    ];
    expect(sentBy(turns, sam).map((t) => t.id)).toEqual(["c", "a"]);
    expect(sentBy(turns, host).map((t) => t.id)).toEqual(["b"]);
  });
});

describe("addedBy", () => {
  const item = (id: string, by: string, at: number) => ({ id, added_by: by, added_at: at }) as LibraryItem;
  it("matches the adder's name whatever its case, newest first", () => {
    const items = [item("1", "Mark Ku", 1), item("2", "AD", 2), item("3", " mark ku", 3)];
    expect(addedBy(items, "Mark Ku").map((i) => i.id)).toEqual(["3", "1"]);
  });
  it("finds nothing for a name not yet known", () => {
    expect(addedBy([item("1", "", 1)], " ")).toEqual([]);
  });
});

describe("authorOf", () => {
  const person = (key: string, more: Partial<{ you: boolean; mac: string | null }> = {}) => ({ key, name: "N", you: false, mac: null, ...more });
  it("names the owner as the host, and members by their sign-in id", () => {
    expect(authorOf(person("you", { you: true }), true, null)).toEqual({ name: "N", role: "host" });
    expect(authorOf(person("id:g1"), false, null)).toEqual({ id: "g1", name: "N", role: "guest" });
    // An invited person's window: the owner by place, the viewer by their member id.
    expect(authorOf(person("id:h1"), true, { member: "me" })).toEqual({ name: "N", role: "host" });
    expect(authorOf(person("you", { you: true }), false, { member: "me" })).toEqual({ id: "me", name: "N", role: "guest" });
  });
  it("has no author for a Mac's account or a name without an account", () => {
    expect(authorOf(person("name:x", { mac: "this Mac" }), false, null)).toBeNull();
    expect(authorOf(person("name:x"), false, null)).toBeNull();
  });
});

describe("asksFor", () => {
  const ask = (text: string) => `${text}\n${NEEDS_ANSWER_MARKER}`;
  const events = [
    { type: "sent", id: "m1", at: 1, text: "Plan it", to: "p", label: "AP", cook: "ap", author: sam },
    { type: "sent", id: "m2", at: 2, text: "Ship it", to: "p", label: "AP", cook: "ap", author: host },
    { type: "reply", id: "m1", at: 3, file: "m1.md", is_final: true, seq: null, text: ask("Which plan, Sam?") },
    { type: "reply", id: "m2", at: 4, file: "m2.md", is_final: true, seq: null, text: ask("Ship today?") },
    { type: "posted", id: "m3", at: 5, text: ask("@Sam, can you check the copy?") },
  ] as unknown as ChatEvent[];
  it("gives an invited person the answers to their own messages and the lines that name them", () => {
    expect(asksFor(events, sam, new Set(["ap"]), ["Sam"], false).map((e) => e.at)).toEqual([5, 3]);
  });
  it("gives a line that names someone by whole name with a space to them, not to who shares their first name", () => {
    const people = personMentions("p", [{ name: "Sam Rivera" }, { name: "Sam Lee" }], []);
    const line = [{ type: "posted", id: "m4", at: 6, text: ask("@Sam Rivera, can you check the copy?") }] as unknown as ChatEvent[];
    expect(asksFor(line, sam, new Set(["ap"]), ["Sam-Rivera"], false, people).map((e) => e.at)).toEqual([6]);
    expect(asksFor(line, sam, new Set(["ap"]), ["Sam-Lee"], false, people)).toEqual([]);
  });
  it("gives the owner in their own window every question the Inbox says waits on their answer", () => {
    expect(asksFor(events, host, new Set(["ap"]), [], true).map((e) => e.at)).toEqual([5, 4, 3]);
  });
  it("in an invited person's window, gives the owner only what answers or names them", () => {
    // The answer to Sam's message waits on Sam, not on the owner.
    expect(asksFor(events, host, new Set(["ap"]), ["DROdio"], false).map((e) => e.at)).toEqual([4]);
  });
});
