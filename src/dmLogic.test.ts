import { describe, expect, it } from "vitest";
import { deliveryOf, firstSend, mayWrite, readUpTo, unreadDms, type DmList, type DmMessage } from "./dmLogic";

const msg = (from: string, when: number, delivered = false): DmMessage => ({ id: `dm-${from}-${when}`, from, to: from === "me" ? "ann" : "me", text: `from ${from} at ${when}`, at: when, delivered, when });

describe("direct messages", () => {
  it("says whether only this person's own messages arrived", () => {
    expect(deliveryOf(msg("me", 1, true), "me")).toBe("Delivered");
    expect(deliveryOf(msg("me", 1), "me")).toBe("Not delivered yet");
    expect(deliveryOf(msg("ann", 1, true), "me")).toBeNull();
    expect(deliveryOf(msg("me", 1), null)).toBeNull();
  });

  it("warns that a sent message can't be recalled until this person has sent one", () => {
    expect(firstSend([], "me")).toBe(true);
    expect(firstSend([msg("ann", 1)], "me")).toBe(true);
    expect(firstSend([msg("ann", 1), msg("me", 2)], "me")).toBe(false);
  });

  it("marks read up to the other person's newest message, once", () => {
    const ms = [msg("ann", 5), msg("me", 9), msg("ann", 7)];
    expect(readUpTo(ms, "me")).toBe(7);
    expect(readUpTo(ms, "me", 7)).toBeNull();
    expect(readUpTo([msg("me", 9)], "me")).toBeNull();
  });

  it("lets a Viewer answer but not start", () => {
    const list: DmList = { me: "me", conversations: [{ with: "ann", last: msg("ann", 1), unread: 1 }] };
    expect(mayWrite(false, undefined, "bo")).toBe(true);
    expect(mayWrite(true, list, "ann")).toBe(true);
    expect(mayWrite(true, list, "bo")).toBe(false);
    expect(mayWrite(true, undefined, "ann")).toBe(false);
  });

  it("lists conversations with unread messages across projects, newest first", () => {
    const lists = new Map<string, DmList>([
      ["p1", { me: "me", conversations: [{ with: "ann", last: msg("ann", 3), unread: 2 }, { with: "bo", last: msg("me", 9, true), unread: 0 }] }],
      ["p2", { me: "me", conversations: [{ with: "cy", last: msg("cy", 8), unread: 1 }] }],
    ]);
    const items = unreadDms(lists, [{ id: "p1", name: "One" }, { id: "p2", name: "Two" }, { id: "p3", name: "Three" }], (p, m) => `${m}@${p}`);
    expect(items.map((i) => [i.projectName, i.who, i.unread])).toEqual([["Two", "cy@p2", 1], ["One", "ann@p1", 2]]);
  });
});
