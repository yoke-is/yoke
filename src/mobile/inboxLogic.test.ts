import { describe, expect, it } from "vitest";
import { inboxReceipt, inboxSnapshot, newInbox, pendingInbox } from "./inboxLogic";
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
