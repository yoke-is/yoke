import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), call: vi.fn(), guest: false, state: { projects: [{ id: "p", name: "P" }] as unknown[], joined: [] as unknown[] } }));
vi.mock("./app", () => app);
vi.mock("./chat", () => ({ chat: { threads: new Map() } }));
vi.mock("./role", () => ({ isGuestIn: () => app.guest, joinedIn: () => ({ host_id: "host", host: { name: "Marlow" } }) }));
vi.mock("./people", () => ({ projectPeople: () => [{ id: "me", name: "Me", self: true }, { id: "kim", name: "Kim Lee" }] }));
vi.mock("./room", () => ({ roomMembers: () => null }));

const list = (unread: number) => ({ me: "me", conversations: [{ with: "ann", last: { id: "1", from: "ann", to: "me", text: "hi", at: 1, delivered: true, when: 1 }, unread }] });

describe("direct message state", () => {
  beforeEach(() => {
    vi.resetModules();
    app.call.mockReset();
  });

  it("keeps the last list through a passing failure, and drops it for a project shared with no one", async () => {
    const dm = await import("./dm");
    app.call.mockResolvedValueOnce(list(2));
    await dm.refreshDms();
    expect(dm.dmLists.get("p")?.conversations[0].unread).toBe(2);
    app.call.mockRejectedValueOnce({ kind: "failed", message: "the bridge hiccupped" });
    await dm.refreshDms();
    expect(dm.dmLists.get("p")?.conversations[0].unread).toBe(2);
    // Never shared, not let in, or removed: dm_store's errors all come back as "invalid".
    app.call.mockRejectedValueOnce({ kind: "invalid", message: "You were removed from this project." });
    await dm.refreshDms();
    expect(dm.dmLists.has("p")).toBe(false);
  });

  it("drops a read of a conversation that was closed for another while it was out", async () => {
    const dm = await import("./dm");
    let answer!: (v: unknown) => void;
    app.call.mockImplementation((cmd: string, a: { with?: string }) =>
      cmd === "dm_conversation" && a.with === "ann"
        ? new Promise((r) => { answer = r; })
        : Promise.resolve(cmd === "dm_conversation" ? { me: "me", messages: [] } : null));
    dm.openDm("p", "ann");
    dm.openDm("p", "bo");
    await Promise.resolve();
    answer({ me: "me", messages: [{ id: "x", from: "ann", to: "me", text: "late", at: 1, delivered: true, when: 1 }] });
    await new Promise((r) => setTimeout(r, 0));
    expect(dm.dmOpen("p")).toBe("bo");
    expect(dm.openThread()?.got?.messages).toEqual([]);
  });

  it("names someone an invited person knows only from the project's people, who wrote nothing in its chat", async () => {
    const dm = await import("./dm");
    app.guest = true;
    try {
      expect(["host", "kim", "gone"].map((id) => dm.dmName("p", id))).toEqual(["Marlow", "Kim Lee", dm.UNNAMED]);
    } finally {
      app.guest = false;
    }
  });

  it("says why a send failed and doesn't count it sent", async () => {
    const dm = await import("./dm");
    app.call.mockImplementation((cmd: string) =>
      cmd === "dm_send" ? Promise.reject({ kind: "invalid", message: "A Viewer can answer a direct message but can't start one" }) : Promise.resolve({ me: "me", messages: [] }));
    dm.openDm("p", "ann");
    expect(await dm.sendDm("hello")).toBe("A Viewer can answer a direct message but can't start one");
    expect(app.call).not.toHaveBeenCalledWith("dm_conversations", expect.anything());
  });

  it("reports a read mark that couldn't be saved, so it is tried again", async () => {
    const dm = await import("./dm");
    app.call.mockImplementation((cmd: string) => (cmd === "dm_read" ? Promise.reject({ message: "disk full" }) : Promise.resolve({ me: "me", messages: [], conversations: [] })));
    dm.openDm("p", "ann");
    expect(await dm.markDmRead(5)).toBe(false);
  });
});
