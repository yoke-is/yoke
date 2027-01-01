import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), call: vi.fn(), state: { projects: [{ id: "p", name: "P" }] as unknown[], joined: [] as unknown[] } }));
vi.mock("./app", () => app);
vi.mock("./chat", () => ({ chat: { threads: new Map() } }));
vi.mock("./role", () => ({ isGuestIn: () => false }));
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

  it("marks a conversation read that isn't the open one", async () => {
    const dm = await import("./dm");
    app.call.mockResolvedValue({ me: "me", messages: [], conversations: [] });
    dm.openDm("p", "ann");
    expect(await dm.markReadWith("p", "bo", 5)).toBe(true);
    expect(app.call).toHaveBeenCalledWith("dm_read", { id: "p", with: "bo", at: 5 });
  });

  describe("with several people", () => {
    const said = (id: string, from: string, over = {}) => ({ id, from, to: "dmg-1", text: id, at: 1, delivered: true, when: 1, ...over });
    const group = (over = {}) => ({ me: "me", conversations: [{ with: "dmg-1", people: ["ann", "bo"], last: said("hi", "ann"), unread: 1, ...over }] });
    let listed: unknown;
    beforeEach(() => {
      listed = group();
      app.call.mockImplementation((cmd: string) => Promise.resolve(cmd === "dm_conversations" ? listed : cmd === "dm_conversation" ? { me: "me", messages: [] } : null));
    });

    it("starts one with everyone picked, whatever the order, and gives it to open", async () => {
      const dm = await import("./dm");
      expect(await dm.sendGroupDm("p", ["bo", "ann"], "Lunch", "Noon?")).toEqual({ with: "dmg-1" });
      expect(app.call).toHaveBeenCalledWith("dm_send_group", { id: "p", draft: { people: ["bo", "ann"], name: "Lunch", text: "Noon?" } });
      expect(app.call).not.toHaveBeenCalledWith("dm_send", expect.anything());
    });

    it("sends the next to all of them, also once this Mac's copy is deleted", async () => {
      const dm = await import("./dm");
      await dm.refreshDms();
      dm.openDm("p", "dmg-1");
      listed = { me: "me", conversations: [] };
      await dm.forgetDm();
      expect(await dm.sendDm("Still on?")).toBeNull();
      expect(app.call).toHaveBeenCalledWith("dm_send_group", { id: "p", draft: { people: ["ann", "bo"], name: null, text: "Still on?" } });
    });

    it("is called by its name, else its people's as this Mac knows them, and never as a message in it calls them", async () => {
      const dm = await import("./dm");
      listed = group({ names: { ann: "Dan", bo: "Dan" } });
      await dm.refreshDms();
      expect([dm.dmName("p", "dmg-1"), dm.dmName("p", "ann")]).toEqual(["2 people in this project", dm.UNNAMED]);
      listed = group({ name: "Lunch" });
      await dm.refreshDms();
      expect(dm.dmName("p", "dmg-1")).toBe("Lunch");
      const { chat } = await import("./chat");
      chat.threads.set("p", [{ author: { id: "bo", name: "Robert" } }] as never);
      expect([dm.dmName("p", "ann"), dm.dmName("p", "bo"), dm.dmName("p", "cy")]).toEqual([dm.UNNAMED, "Robert", dm.UNNAMED]);
      expect(dm.dmNames("p", ["ann", "bo"])).toBe("Robert and 1 more in this project");
      chat.threads.clear();
    });

    it("says why one didn't go", async () => {
      const dm = await import("./dm");
      app.call.mockRejectedValue({ kind: "invalid", message: "That person isn't let in to this project" });
      expect(await dm.sendGroupDm("p", ["ann", "bo"], "", "hi")).toEqual({ error: "That person isn't let in to this project" });
    });
  });
});
