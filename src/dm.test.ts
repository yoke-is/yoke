import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), call: vi.fn(), state: { projects: [{ id: "p", name: "P" }] as unknown[], joined: [] as unknown[] } }));
vi.mock("./app", () => app);
vi.mock("./chat", () => ({ chat: { threads: new Map() } }));
const at = vi.hoisted(() => ({ joined: undefined as unknown, members: null as unknown, roster: {} as Record<string, string> }));
vi.mock("./role", () => ({ isGuestIn: () => !!at.joined, joinedIn: () => at.joined }));
vi.mock("./room", () => ({ roomMembers: () => at.members }));
vi.mock("./ownerRoster", () => ({ rosterPhoto: (_room: string, id: string) => at.roster[id] ?? null }));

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

  it("finds a person's photo wherever this window has one, and none for someone who is gone", async () => {
    const { dmPhoto } = await import("./dm");
    const found = (...ids: string[]) => ids.map((id) => dmPhoto("p", id));
    try {
      at.members = [{ id: "ann", photo: "ann.png" }, { id: "bo" }];
      expect(found("ann", "bo", "gone")).toEqual(["ann.png", null, null]);
      at.roster = { cy: "cy.png" };
      at.joined = { host_id: "host", host: { name: "Hal", photo: "hal.png" } };
      expect(found("host", "cy", "ann")).toEqual(["hal.png", "cy.png", null]);
      at.joined = { host_id: "host", server: { people: [{ id: "di", photo: "di.png" }] } };
      expect(found("host", "di", "gone")).toEqual([null, "di.png", null]);
    } finally {
      Object.assign(at, { joined: undefined, members: null, roster: {} });
    }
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

  it("asks only for pictures it lacks, and shows every one, also after a close and reopen", async () => {
    const dm = await import("./dm");
    const pic = (n: number) => `data:image/png;base64,AAA${n}`;
    const messages = Array.from({ length: 30 }, (_, n) => ({ id: `m${n}`, from: "ann", to: "me", text: `sketch ${n}`, at: n, delivered: false, when: n, picture: pic(n) }));
    const sent: number[] = [];
    let hold: Promise<void> | null = null;
    app.call.mockImplementation(async (cmd: string, a: { have?: string[] }) => {
      if (cmd !== "dm_conversation") return list(0);
      const answer = messages.map((m) => (a.have?.includes(m.id) ? { ...m, picture: undefined } : m));
      sent.push(answer.filter((m) => m.picture).length);
      await hold;
      return { me: "me", messages: answer };
    });
    const shown = () => dm.openThread()?.got?.messages.map((m) => m.picture);
    const all = messages.map((m) => m.picture);
    dm.openDm("p", "ann");
    await vi.waitFor(() => expect(shown()).toEqual(all));
    await dm.refreshDms();
    app.render.mockClear();
    await dm.refreshDms();
    expect(sent).toEqual([30, 0, 0]);
    expect(shown()).toEqual(all);
    expect(app.render).not.toHaveBeenCalled();
    // A new one comes alone.
    messages.push({ ...messages[0], id: "m30", when: 30, picture: pic(30) });
    await dm.refreshDms();
    expect(sent.at(-1)).toBe(1);
    expect(shown()).toEqual([...all, pic(30)]);
    // Closed and reopened while a poll that left them out is on its way.
    let release!: () => void;
    hold = new Promise((r) => { release = r; });
    const poll = dm.refreshDms();
    await vi.waitFor(() => expect(sent).toHaveLength(5));
    dm.closeDm();
    hold = new Promise(() => {});
    dm.openDm("p", "ann");
    release();
    await poll;
    expect(sent.slice(4)).toEqual([0, 31]);
    expect(shown()).toEqual([...all, pic(30)]);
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
