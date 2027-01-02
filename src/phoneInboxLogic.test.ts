import { describe, expect, it, vi } from "vitest";
import { fitsRow, phoneInbox, type PhoneInboxEntry } from "./phoneInboxLogic";

describe("the paired phone's Inbox capabilities", () => {
  const entry = (run = vi.fn(async () => {})): PhoneInboxEntry => ({
    id: "ask:p:a", project: "Project", section: "Needs you", title: "Use the plan?", body: "Recommendation: use the plan.",
    actions: [{ id: "approve", label: "Approve", run }, { id: "comment", label: "Comment", text: true, run }],
  });
  it("publishes every item and only its declared actions, without callbacks", () => {
    const rows = [{ ...entry(), source: { reference: "local source metadata" } }, { ...entry(), id: "other", section: "Mentions" }];
    const inbox = phoneInbox(() => rows);
    expect(inbox.items().map((i) => i.id)).toEqual(["ask:p:a", "other"]);
    expect(inbox.items().map((i) => i.reopenable)).toEqual([true, undefined]);
    expect(inbox.items()[0].actions[0]).toEqual({ id: "approve", label: "Approve" });
    expect(JSON.stringify(inbox.items())).not.toContain("run");
    expect(JSON.stringify(inbox.items())).not.toContain("local source metadata");
  });
  it("refuses stale, removed and invented actions before running anything", async () => {
    const run = vi.fn(async () => {});
    let rows = [entry(run)];
    const inbox = phoneInbox(() => rows);
    const item = inbox.items()[0];
    const request = { item: item.id, revision: item.revision, action: "approve" };
    await expect(inbox.act({ ...request, action: "shell" })).rejects.toThrow("no longer available");
    rows[0] = { ...rows[0], body: "A different recommendation" };
    await expect(inbox.act(request)).rejects.toThrow("changed");
    rows = [];
    await expect(inbox.act(request)).rejects.toThrow("changed");
    expect(run).not.toHaveBeenCalled();
  });
  it("publishes live view identities without changing the action revision", async () => {
    const inbox = phoneInbox(() => [entry()]);
    const item = inbox.items()[0];
    expect(item.views, "the phone can tell whether its own read is still open").toEqual([]);
    for (const view of ["first", "second"]) await inbox.act({ item: item.id, revision: item.revision, action: "open", view });
    expect(inbox.items()[0].views).toEqual(["first", "second"]);
    expect(inbox.items()[0].revision).toBe(item.revision);
    await inbox.act({ item: item.id, revision: item.revision, action: "close", view: "first" });
    expect(inbox.items()[0].views).toEqual(["second"]);
    expect(inbox.items()[0].revision).toBe(item.revision);
  });
  it("releases cached reads only after the last view closes", async () => {
    const release = vi.fn();
    const inbox = phoneInbox(() => [entry()], { release });
    const item = inbox.items()[0];
    for (const view of ["first", "second"]) await inbox.act({ item: item.id, revision: item.revision, action: "open", view });
    await inbox.act({ item: item.id, revision: item.revision, action: "close", view: "first" });
    expect(release).not.toHaveBeenCalled();
    await inbox.act({ item: item.id, revision: item.revision, action: "close", view: "second" });
    expect(release).toHaveBeenCalledExactlyOnceWith(item.id);
  });
  it("marks a listed item read from its row, with no view opened, and refuses one that left or was closed", async () => {
    const seen = vi.fn(async () => {});
    const row = { ...entry(), section: "Mentions", actions: [{ id: "seen", label: "Mark read", run: seen }] };
    let rows = [row];
    const inbox = phoneInbox(() => rows);
    const item = inbox.items()[0];
    const request = { item: item.id, revision: item.revision, action: "seen" };
    await expect(inbox.act({ ...request, view: "closed" })).rejects.toThrow("view is closed");
    await expect(inbox.act({ ...request, revision: "old" })).rejects.toThrow("changed");
    expect(seen).not.toHaveBeenCalled();
    await inbox.act(request);
    expect(seen).toHaveBeenCalledOnce();
    rows = [];
    await expect(inbox.act(request)).rejects.toThrow("changed");
  });
  it("lets a row be answered only when it can show all the words", () => {
    expect(fitsRow("Take same-day orders?")).toBe(true);
    for (const text of ["First line\nSecond line", "See ![the plan](yoke-image:a.png)", "a".repeat(201)]) expect(fitsRow(text)).toBe(false);
  });
  it("blocks a second press until the first completes, and keeps comment text", async () => {
    let finish!: () => void;
    const run = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const inbox = phoneInbox(() => [entry(run)]);
    const item = inbox.items()[0];
    const request = { item: item.id, revision: item.revision, action: "comment", text: "  Please explain  " };
    const first = inbox.act(request);
    await expect(inbox.act(request)).rejects.toThrow("in progress");
    expect(run).toHaveBeenCalledExactlyOnceWith("Please explain");
    finish();
    await first;
  });
  it("doesn't reuse a capability after the window restarts or an item leaves and returns", async () => {
    let rows = [entry()];
    const inbox = phoneInbox(() => rows);
    const old = inbox.items()[0];
    expect(phoneInbox(() => rows).items()[0].revision).not.toBe(old.revision);
    rows = [];
    inbox.items();
    rows = [entry()];
    expect(inbox.items()[0].revision).not.toBe(old.revision);
    await expect(inbox.act({ item: old.id, revision: old.revision, action: "approve" })).rejects.toThrow("changed");
  });
  it("keeps an open conversation after it leaves the Inbox, with no stale Approve, until that view closes", async () => {
    let body = "The question";
    const run = vi.fn(async () => {});
    const original = { ...entry(run), refresh: () => ({ ...entry(run), body }) };
    let rows = [original];
    const inbox = phoneInbox(() => rows);
    let item = inbox.items()[0];
    const open = { item: item.id, revision: item.revision, action: "open", view: "phone-one" };
    await inbox.act(open);
    rows = [];
    body = "The agent answered after it was read";
    item = inbox.items()[0];
    expect(item.body).toBe(body);
    expect(item.listed).toBe(false);
    expect(item.actions.some((a) => a.id === "approve")).toBe(false);
    await expect(inbox.act({ ...open, revision: item.revision, action: "comment", view: "another-phone", text: "No" })).rejects.toThrow("view");
    await inbox.act({ ...open, revision: item.revision, action: "comment", text: "Thanks" });
    expect(run).toHaveBeenCalledExactlyOnceWith("Thanks");
    await inbox.act({ ...open, action: "close", view: "another-phone" });
    expect(inbox.items()).toHaveLength(1);
    await inbox.act({ ...open, action: "close" });
    expect(inbox.items()).toEqual([]);
  });
  it("changes the revision when a source identity changes with the same visible words", async () => {
    const run = vi.fn(async () => {});
    let version = "message-one";
    const inbox = phoneInbox(() => [{ ...entry(run), version }]);
    const old = inbox.items()[0];
    version = "message-two";
    expect(inbox.items()[0].revision).not.toBe(old.revision);
    await expect(inbox.act({ item: old.id, revision: old.revision, action: "approve" })).rejects.toThrow("changed");
    expect(run).not.toHaveBeenCalled();
    expect(JSON.stringify(inbox.items())).not.toContain("message-two");
  });
  it("expires an abandoned view while another phone stays active", async () => {
    vi.useFakeTimers();
    try {
      const first = entry(), second = { ...entry(), id: "other" };
      let rows = [{ ...first, refresh: () => first }, { ...second, refresh: () => second }];
      const inbox = phoneInbox(() => rows);
      for (const [index, view] of ["gone", "active"].entries()) {
        const item = inbox.items()[index];
        await inbox.act({ item: item.id, revision: item.revision, action: "open", view });
      }
      rows = [];
      vi.advanceTimersByTime(60_000);
      const active = inbox.items().find((i) => i.id === "other")!;
      await inbox.act({ item: active.id, revision: active.revision, action: "keep", view: "active" });
      vi.advanceTimersByTime(60_000);
      expect(inbox.items().map((i) => i.id)).toEqual(["other"]);
      inbox.clear();
      expect(inbox.items()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
  it("publishes readable image captions without embedded image data", () => {
    const inbox = phoneInbox(() => [{ ...entry(), body: "A diagram\n![The plan](data:image/png;base64,AQID)" }]);
    expect(inbox.items()[0].body).toBe("A diagram\n[Image: The plan]");
  });
  it("refuses to renew a view that expired while its phone was backgrounded", async () => {
    vi.useFakeTimers();
    try {
      const inbox = phoneInbox(() => [entry()]);
      const item = inbox.items()[0];
      const request = { item: item.id, revision: item.revision, view: "phone", action: "open" };
      await inbox.act(request);
      vi.advanceTimersByTime(91_000);
      inbox.items();
      await expect(inbox.act({ ...request, action: "keep" })).rejects.toThrow("expired");
    } finally { vi.useRealTimers(); }
  });
  it("reopens a remembered read after expiry or a Mac window reload without restoring stale write actions", async () => {
    vi.useFakeTimers();
    try {
      const original = entry();
      let rows = [original];
      let remembered = "";
      const hooks = { remember: (e: PhoneInboxEntry) => { remembered = e.id; }, restore: (id: string) => id === remembered ? { ...entry(), body: "Fresh copy on the Mac" } : null, forget: vi.fn() };
      const inbox = phoneInbox(() => rows, hooks);
      const item = inbox.items()[0];
      const request = { item: item.id, revision: item.revision, action: "open", view: "phone" };
      await inbox.act(request);
      rows = [];
      vi.advanceTimersByTime(91_000);
      expect(inbox.items()).toEqual([]);
      await inbox.act(request);
      expect(inbox.items()[0]).toMatchObject({ body: "Fresh copy on the Mac", listed: false });
      const restarted = phoneInbox(() => [], hooks);
      await restarted.act(request);
      const restored = restarted.items()[0];
      expect(restored.revision).not.toBe(item.revision);
      expect(restored.actions.some((a) => a.id === "approve")).toBe(false);
      await expect(restarted.act({ ...request, revision: restored.revision, action: "approve" })).rejects.toThrow("no longer available");
      await expect(restarted.act({ ...request, item: "never published" })).rejects.toThrow("no longer available");
      restarted.clear();
      expect(hooks.forget).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});
