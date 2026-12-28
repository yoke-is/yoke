import { describe, expect, it } from "vitest";
import { deliveryOf, dmRows, firstSend, guestDmPick, mayWrite, readUpTo, unreadDms, type DmList, type DmMessage } from "./dmLogic";

const msg = (from: string, when: number, delivered = false): DmMessage => ({ id: `dm-${from}-${when}`, from, to: from === "me" ? "ann" : "me", text: `from ${from} at ${when}`, at: when, delivered, when });

describe("direct messages", () => {
  it("says whether only this person's own messages arrived", () => {
    expect(deliveryOf(msg("me", 1, true), "me")).toBe("Delivered");
    expect(deliveryOf(msg("me", 1), "me")).toBe("Not delivered yet");
    expect(deliveryOf({ ...msg("me", 1, true), picture_unconfirmed: true }, "me")).toBe("Delivered, but the picture isn't confirmed");
    expect(deliveryOf({ ...msg("me", 1, true), picture_unconfirmed: false }, "me")).toBe("Delivered");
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

  it("lists a project's conversations newest first, with the open one marked", () => {
    const list: DmList = { me: "me", conversations: [{ with: "ann", last: msg("ann", 3), unread: 2 }, { with: "bo", last: msg("me", 9, true), unread: 0 }, { with: "cy", last: msg("cy", 5), unread: 1 }] };
    expect(dmRows(list, "cy")).toEqual([
      { with: "bo", unread: 0, current: false },
      { with: "cy", unread: 1, current: true },
      { with: "ann", unread: 2, current: false },
    ]);
    expect(dmRows(undefined, null)).toEqual([]);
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

  it("opens the newest unread conversation for a window with no Inbox, else the newest", () => {
    expect(guestDmPick(new Map())).toBeNull();
    const lists = new Map<string, DmList>([["p", { me: "me", conversations: [
      { with: "new", last: msg("me", 9, true), unread: 0 },
      { with: "old-unread", last: msg("old-unread", 3), unread: 1 },
      { with: "newer-unread", last: msg("newer-unread", 5), unread: 2 },
    ] }]]);
    expect(guestDmPick(lists)).toEqual({ project: "p", with: "newer-unread", unread: 2 });
    const read = new Map<string, DmList>([["p", { me: "me", conversations: [
      { with: "a", last: msg("a", 3), unread: 0 },
      { with: "b", last: msg("b", 7), unread: 0 },
    ] }]]);
    expect(guestDmPick(read)).toEqual({ project: "p", with: "b", unread: 0 });
  });
});
