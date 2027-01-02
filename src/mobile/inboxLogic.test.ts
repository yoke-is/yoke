import { describe, expect, it } from "vitest";
import type { PhoneInboxItem } from "../phoneInboxLogic";
import { canSwipe, choices, inboxCount, inboxGroups, inboxReceipt, inboxSnapshot, isSwipe, newInbox, pendingInbox, rowTime, swipeSettled, type InboxFilter, type InboxState } from "./inboxLogic";
import { inboxFor, type Mirror } from "./controlLogic";

describe("the phone Inbox's receipts", () => {
  const item = { id: "item", revision: "r1", title: "Question", body: "The question", project: "Project", section: "Needs you", actions: [] };
  it("keeps the comment until the Mac confirms success, and never takes an older phase or another command", () => {
    const s = { ...newInbox(), selected: item, busy: true, command: "c1", draft: "Please explain", sentDraft: "Please explain" };
    inboxReceipt(s, "another", { state: "acked", ack: { status: "done" } });
    expect(s.busy).toBe(true);
    inboxReceipt(s, "c1", { state: "sent" });
    expect(s.notice).toContain("Waiting for the Mac");
    inboxReceipt(s, "c1", { state: "queued" });
    expect(s.phase).toBe("sent");
    expect(s.draft).toBe("Please explain");
    inboxReceipt(s, "c1", { state: "acked", ack: { status: "done" } });
    expect([s.busy, s.draft]).toEqual([true, "Please explain"]);
    expect(inboxSnapshot(s, [{ ...item, revision: "unrelated" }])).toBe(false);
    expect(inboxSnapshot(s, [{ ...item, revision: "r2" }], ["another-command"])).toBe(false);
    expect(inboxSnapshot(s, [{ ...item, revision: "r2" }], ["c1"])).toBe(true);
    expect([s.busy, s.draft, s.notice]).toEqual([false, "", "The Mac confirmed the action."]);
  });
  it("keeps a failed comment, and approving doesn't discard an unsent comment", () => {
    const s = { ...newInbox(), selected: item, busy: true, command: "c1", draft: "Keep these words", sentDraft: "Keep these words" };
    inboxReceipt(s, "c1", { state: "acked", ack: { status: "failed", error: "The Mac couldn't confirm it" } });
    expect([s.busy, s.draft]).toEqual([false, "Keep these words"]);
    Object.assign(s, { busy: true, command: "c2", sentDraft: null });
    inboxReceipt(s, "c2", { state: "acked", ack: { status: "done" } });
    inboxSnapshot(s, [{ ...item, revision: "r2" }], ["c2"]);
    expect(s.draft).toBe("Keep these words");
  });
  it("also settles when the updated data arrives before its receipt", () => {
    const s = { ...newInbox(), selected: item, busy: true, command: "c1", draft: "My note", sentDraft: "My note" };
    const updated = [{ ...item, revision: "r2" }];
    expect(inboxSnapshot(s, updated, ["c1"])).toBe(false);
    inboxReceipt(s, "c1", { state: "acked", ack: { status: "done" } });
    expect(inboxSnapshot(s, updated, ["c1"])).toBe(true);
    expect([s.busy, s.draft]).toEqual([false, ""]);
  });
  it("keeps a pending item reachable after it leaves unread, without exposing it before the owner's Inbox arrives", () => {
    const s = { ...newInbox(), selected: item, busy: true, command: "c1" };
    expect(pendingInbox(null, [s])).toBeNull();
    expect(pendingInbox([{ ...item, listed: false }], [s])?.[0].listed).toBeUndefined();
    inboxReceipt(s, "c1", { state: "acked", ack: { status: "done" } });
    expect(pendingInbox([], [s])).toHaveLength(1);
    inboxSnapshot(s, [], ["c1"]);
    expect(pendingInbox([], [s])).toHaveLength(1);
    expect(pendingInbox([], [])).toEqual([]);
  });
});

it("shows the cached Inbox only for its signed-in owner", () => {
  const mirror: Mirror = { version: 1, projects: [], boards: {}, threads: {}, asks: [], inbox_owner: "owner", inbox: [] };
  const person = { sub: "owner", name: "Sam", email: "sam@example.test" };
  expect(inboxFor({ kind: "signed_in", person }, mirror)).toEqual([]);
  expect(inboxFor({ kind: "signed_in", person: { ...person, sub: "other" } }, mirror)).toBeNull();
  expect(inboxFor({ kind: "signed_out" }, mirror)).toBeNull();
  expect(inboxFor(null, mirror)).toBeNull();
  expect(inboxFor({ kind: "signed_in", person }, { ...mirror, inbox_owner: undefined })).toBeNull();
});

describe("the phone Inbox's list", () => {
  const item = (id: string, section: string, over: Partial<PhoneInboxItem> = {}): PhoneInboxItem => ({ id, revision: "r", project: "Garden", section, title: id, body: "", actions: [{ id: "open", label: "Open" }], ...over });
  const items = [
    item("merge", "Merge approvals", { project: "Bakery", at: 20 }),
    item("undated", "Tasks that need you"),
    item("handled", "Only you can do", { settled: true, at: 99 }),
    item("question", "Needs you", { at: 30 }),
    item("dm", "Direct messages", { at: 40 }),
    item("notice:support", "Yoke team messages"),
    item("mention", "Mentions", { at: 50 }),
    item("reply", "New in your threads", { project: "Bakery" }),
    item("read", "Mentions", { listed: false }),
  ];
  const ids = (filter?: InboxFilter) => inboxGroups(items, filter).map((g) => [g.title, g.count, g.items.map((i) => i.id)]);

  it("puts everything that waits, from every project, under one Needs you, newest first, then the Mac's other sections", () => {
    expect(ids()).toEqual([
      ["Needs you", 3, ["question", "merge", "undated", "handled"]],
      ["Direct messages", 1, ["dm"]],
      ["Yoke team messages", 0, ["notice:support"]],
      ["Mentions", 1, ["mention"]],
      ["New in your threads", 1, ["reply"]],
    ]);
    expect(inboxCount(items)).toBe(6);
    expect(inboxCount(null)).toBe(0);
  });
  it("narrows to one section, and shows none that is empty", () => {
    expect(ids("needs").map(([t]) => t)).toEqual(["Needs you"]);
    expect(ids("mentions")).toEqual([["Mentions", 1, ["mention"]]]);
    expect(ids("threads")).toEqual([["New in your threads", 1, ["reply"]]]);
    expect(inboxGroups([items[4]]).map((g) => g.title)).toEqual(["Direct messages"]);
  });
  it("stops counting an item answered here once the Mac confirmed it, and keeps its row", () => {
    const answered: InboxState = { ...newInbox(), selected: { ...items[3], actions: [] }, done: true };
    expect(inboxCount(items, [{ ...answered, busy: true }])).toBe(6);
    expect(inboxCount(items, [answered])).toBe(5);
    expect(inboxGroups(items, "needs", [answered])[0].items).toHaveLength(4);
  });
  it("counts an answer that failed while its item is still listed, and not once it has left", () => {
    const failed: InboxState = { ...newInbox(), selected: items[3], notice: "It changed.", actionNotice: "It changed." };
    expect(inboxCount(items, [failed])).toBe(6);
    const left = { ...failed, selected: { ...items[3], actions: [] } };
    const without = items.filter((i) => i.id !== "question");
    expect(inboxCount(pendingInbox(without, [left]), [left])).toBe(5);
    expect(inboxGroups(pendingInbox(without, [left])!, "needs", [left])[0].items.map((i) => i.id)).toContain("question");
  });
  it("lets a row go with its item when an open failed, and keeps one that says how an answer went", () => {
    const failed = (reading: boolean) => {
      const s: InboxState = { ...newInbox(), selected: items[3], busy: true, reading, command: "c1" };
      inboxReceipt(s, "c1", { state: "acked", ack: { status: "failed", error: "No longer available." } });
      return [s.notice, pendingInbox([], [s])!.length];
    };
    expect(failed(true)).toEqual(["No longer available.", 0]);
    expect(failed(false)).toEqual(["No longer available.", 1]);
  });
  it("takes a swiped row off at the Mac's word alone, and lets a newer copy of it back", () => {
    const s: InboxState = { ...newInbox(), selected: items[6], busy: true, swiped: true, command: "c1" };
    expect(swipeSettled(s, items)).toBe(false);
    inboxReceipt(s, "c1", { state: "acked", ack: { status: "done" } });
    // No list tagged with the command ever comes, and the one here still has the item.
    expect([s.busy, inboxGroups(pendingInbox(items, [s])!, "mentions", [s])]).toEqual([false, []]);
    expect(inboxCount(items, [s])).toBe(5);
    expect(swipeSettled(s, items)).toBe(false);
    expect(swipeSettled(s, null)).toBe(false);
    expect(swipeSettled(s, items.filter((i) => i.id !== "mention"))).toBe(true);
    expect(swipeSettled(s, items.map((i) => (i.id === "mention" ? { ...i, revision: "newer" } : i)))).toBe(true);
  });
  it("keeps a swiped row that the Mac couldn't mark read, with why", () => {
    const s: InboxState = { ...newInbox(), selected: items[6], busy: true, swiped: true, command: "c1" };
    inboxReceipt(s, "c1", { state: "acked", ack: { status: "failed", error: "It changed." } });
    expect([s.actionNotice, inboxGroups(items, "mentions", [s])[0].count]).toEqual(["It changed.", 1]);
  });
  it("lets only a mention or a reply be swiped away, never something that waits for an answer", () => {
    const seen = [{ id: "seen", label: "Mark read" }];
    expect(["Mentions", "New in your threads", "Needs you", "Tasks that need you", "Direct messages"].map((s) => canSwipe(item("x", s, { actions: seen })))).toEqual([true, true, false, false, false]);
    expect(canSwipe(item("x", "Mentions"))).toBe(false);
    expect([isSwipe(-120, 10), isSwipe(-60, 0), isSwipe(120, 0), isSwipe(-120, 90)]).toEqual([true, false, false, false]);
  });
  it("lists the recommended answer first, and none of the Mac's bookkeeping", () => {
    const actions = [{ id: "option:1", label: "Yes, all day" }, { id: "option:2", label: "No, a day ahead (Recommended)" }, { id: "open", label: "Open" }, { id: "seen", label: "Mark read" }];
    expect(choices(item("x", "Only you can do", { actions }))).toEqual([
      { id: "option:2", label: "No, a day ahead", recommended: true },
      { id: "option:1", label: "Yes, all day", recommended: false },
    ]);
  });
  it("shows a time today and the day before that", () => {
    const now = new Date(2027, 0, 2, 12, 0).getTime();
    expect(rowTime(new Date(2027, 0, 2, 9, 31).getTime(), now)).toMatch(/9[:.]31/);
    expect(rowTime(new Date(2027, 0, 1, 9, 31).getTime(), now)).not.toMatch(/31/);
  });
});
