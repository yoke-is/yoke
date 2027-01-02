import { describe, expect, it } from "vitest";
import { conversationWith, deliveryOf, dmRows, firstSend, groupDeliveryOf, guestDmPick, mayWrite, readUpTo, UNNAMED, unreadDms, type DmList, type DmMessage } from "./dmLogic";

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

  it("says of a message to several whose Mac hasn't got it, and who sees it outside the conversation", () => {
    const m = (over: Partial<DmMessage>): DmMessage => ({ id: "1", from: "me", to: "dmg-1", text: "hi", at: 1, when: 1, delivered: false, ...over });
    const says = (over: Partial<DmMessage>) => groupDeliveryOf(m(over), "me", (id) => id.toUpperCase());
    expect(says({ waiting: ["ann", "bo"] })).toEqual({ said: "Not delivered to ANN and BO yet", again: true });
    expect(says({ delivered: true })).toEqual({ said: "Delivered", again: false });
    expect(says({ delivered: true, apart: ["bo"], picture_unconfirmed: true })).toEqual({ said: "Delivered. BO needs to update Yoke: it shows there as a message from you alone.", again: true });
    expect(says({ waiting: ["ann"], apart: ["bo", "cy"] })?.said).toBe("Not delivered to ANN yet. BO and CY need to update Yoke: it shows there as a message from you alone.");
    expect(says({ delivered: true, picture_unconfirmed: true })).toEqual({ said: "Delivered, but the picture isn't confirmed", again: true });
    expect(says({ delivered: true, gone: ["bo"] })).toEqual({ said: "Delivered. BO is no longer in the project.", again: false });
    expect(says({ gone: ["ann", "bo"] })).toEqual({ said: "Not delivered. ANN and BO are no longer in the project.", again: false });
    expect(says({ waiting: ["ann"], apart: ["cy"], gone: ["bo"] })).toEqual({ said: "Not delivered to ANN yet. CY needs to update Yoke: it shows there as a message from you alone. BO is no longer in the project.", again: true });
    expect(says({ from: "ann" })).toBeNull();
    // People with no name here are counted, not repeated.
    const some = (over: Partial<DmMessage>) => groupDeliveryOf(m(over), "me", (id) => (id === "ann" ? "Ann" : UNNAMED))?.said;
    expect(some({ waiting: ["bo"] })).toBe("Not delivered to Someone in this project yet");
    expect(some({ waiting: ["bo", "cy"] })).toBe("Not delivered to 2 people in this project yet");
    expect(some({ delivered: true, gone: ["bo", "ann"] })).toBe("Delivered. Ann and 1 more are no longer in the project.");
  });

  it("finds the conversation of just those people, and says who wrote last in the Inbox", () => {
    const last = (from: string): DmMessage => ({ id: "1", from, to: "me", text: "Noon?", at: 1, when: 1, delivered: true });
    const list: DmList = { me: "me", conversations: [{ with: "ann", last: last("ann"), unread: 0 }, { with: "dmg-1", people: ["ann", "bo"], last: last("bo"), unread: 1 }, { with: "dmg-2", people: ["ann", "bo", "cy"], last: last("me"), unread: 1 }] };
    expect(conversationWith(list, ["bo", "ann"])?.with).toBe("dmg-1");
    expect(conversationWith(list, ["ann"])).toBeUndefined();
    expect(conversationWith(list, ["ann", "cy"])).toBeUndefined();
    expect(unreadDms(new Map([["p", list]]), [{ id: "p", name: "P" }], (_, id) => id).map((i) => [i.who, i.text])).toEqual([["dmg-1", "bo: Noon?"], ["dmg-2", "You: Noon?"]]);
    expect(dmRows(list, null).map((r) => r.people)).toEqual([undefined, 2, 3]);
  });
});
