import { describe, expect, it } from "vitest";
import { blockedPeople, founderOf, mergePage, unreadSupport, type SupportConversation } from "./supportDmLogic";

const msg = (id: number, from: "me" | "them", body = `m${id}`) => ({ id, from, body, created_at: `2026-12-21T10:00:0${id % 10}.000Z` });
const conv = (id: number, messages: ReturnType<typeof msg>[], extra: Partial<SupportConversation> = {}): SupportConversation =>
  ({ id, as: "user", with: { handle: "cs_00000000000000d1", name: "DROdio" }, messages, ...extra });

describe("mergePage", () => {
  it("appends each new message once, in id order, and keeps the newest conversation first", () => {
    const known = [conv(1, [msg(1, "me"), msg(2, "them")]), conv(2, [msg(3, "them")], { as: "member", with: { name: "Bob" } })];
    const merged = mergePage(known, [conv(1, [msg(2, "them"), msg(5, "me"), msg(4, "them")])]);
    expect(merged.map((c) => c.id)).toEqual([1, 2]);
    expect(merged[0].messages.map((m) => m.id)).toEqual([1, 2, 4, 5]);
    expect(merged[1].messages.map((m) => m.id)).toEqual([3]);
    // What was known is left as it was.
    expect(known[0].messages.map((m) => m.id)).toEqual([1, 2]);
  });

  it("takes a conversation's other fields from the page, so a block shows", () => {
    const known = [conv(3, [msg(1, "them")], { as: "member", with: { name: "Bob" }, blocked: false })];
    expect(mergePage(known, [conv(3, [msg(2, "them")], { as: "member", with: { name: "Bob B" }, blocked: true })])[0])
      .toMatchObject({ blocked: true, with: { name: "Bob B" } });
  });
});

describe("unreadSupport", () => {
  it("lists the other person's messages after what was read, and after this person's own reply", () => {
    const convs = [conv(1, [msg(1, "them"), msg(2, "them"), msg(3, "them", "latest")]), conv(2, [msg(4, "them"), msg(5, "me")]), conv(3, [msg(6, "them")])];
    expect(unreadSupport(convs, { 1: 1, 3: 6 })).toEqual([{ conversation: 1, who: "DROdio", text: "latest", at: Date.parse("2026-12-21T10:00:03.000Z"), unread: 2 }]);
  });

  it("names the other person as they spell it", () => {
    const from = conv(1, [msg(1, "them")], { with: { handle: "cs_00000000000000d1", name: "drodio" } });
    expect(unreadSupport([from], {}).map((i) => i.who)).toEqual(["DROdio"]);
    expect(from.with.name).toBe("drodio");
  });

  it("counts nothing this person wrote", () => {
    expect(unreadSupport([conv(1, [msg(1, "me")])], {})).toEqual([]);
  });
});

describe("blockedPeople", () => {
  it("names each person as the open conversation does", () => {
    const from = conv(1, [msg(1, "them", "hello")], { as: "member", blocked: true, with: { name: "drodio" } });
    expect(blockedPeople([from, conv(2, [msg(2, "them")])])).toEqual([{ conversation: 1, who: "DROdio", text: "hello" }]);
  });
});

describe("founderOf", () => {
  it("is the member named DROdio, else no one: the offer's words name DROdio", () => {
    expect(founderOf([{ handle: "cs_a", name: "Noor Aziz" }, { handle: "cs_b", name: " drodio " }])).toEqual({ handle: "cs_b", name: " drodio " });
    expect(founderOf([{ handle: "cs_a", name: "Noor Aziz" }, { handle: "cs_b", name: "Tamsin" }])).toBeNull();
    expect(founderOf([])).toBeNull();
  });
});
