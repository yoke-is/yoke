import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), call: vi.fn(), state: { projects: [] as unknown[] } }));
vi.mock("./app", () => app);

const DRODIO = { handle: "cs_00000000000000d1", name: "DROdio" };
const at = "2026-12-21T10:00:00.000Z";
const page = (conversations: unknown[], last = 0) => ({ ok: true, member: null, conversations, last, next: null });
const withDrodio = (...messages: { id: number; from: "me" | "them"; body: string }[]) =>
  ({ id: 7, as: "user", with: DRODIO, messages: messages.map((m) => ({ ...m, created_at: at })) });

/** A call held open until `answer` or `fail` is called. */
function held() {
  let answer!: (v: unknown) => void;
  let fail!: (e: unknown) => void;
  const p = new Promise((res, rej) => { answer = res; fail = rej; });
  return { p, answer, fail };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("messages with the Yoke team", () => {
  beforeEach(() => {
    vi.resetModules();
    app.call.mockReset();
    app.render.mockReset();
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) });
    who.id = "user_ada";
  });

  /** The signed-in account, as the window knows it. */
  const who = { id: "user_ada" as string | null };
  const load = async () => {
    const s = await import("./supportDm");
    s.setSupportAccount(() => who.id);
    return s;
  };

  it("Help's Send DM opens the founder's conversation with the words it starts with", async () => {
    const help = await import("./help");
    const s = await load();
    help.provideHelpOffer("dm", null);
    expect(help.readyHelpOffers().map((o) => o.key)).not.toContain("dm");
    const cleared = vi.fn();
    s.offerSupportDm(cleared);
    const dm = help.readyHelpOffers().find((o) => o.key === "dm")!;
    app.call.mockResolvedValueOnce({ ok: true, members: [{ handle: "cs_00000000000000aa", name: "Mark Ku" }, DRODIO] });
    dm.open({ id: "p" } as never, dm.prefill);
    await settle();
    // The panels that would stand in front of it close first.
    expect(cleared).toHaveBeenCalledOnce();
    expect(app.call).toHaveBeenCalledWith("support_dm_team", { expectedUser: "user_ada" });
    expect(s.supportOpen()).toMatchObject({ conversation: null, to: DRODIO, prefill: "Hey @DROdio, I wanted to share this with you...", error: null });
  });

  it("writes, then follows the conversation the site made, and reads the answer back", async () => {
    const s = await load();
    app.call.mockResolvedValueOnce({ ok: true, members: [DRODIO] });
    await s.writeToFounder("Hey");
    app.call.mockResolvedValueOnce({ ok: true, conversation: 7, message: 1 });
    app.call.mockResolvedValueOnce(page([withDrodio({ id: 1, from: "me", body: "Hey there" })], 1));
    expect(await s.sendSupport("Hey there")).toBeNull();
    expect(app.call).toHaveBeenCalledWith("support_dm_send", { expectedUser: "user_ada", to: DRODIO.handle, conversation: null, message: "Hey there" });
    expect(s.supportOpen()).toMatchObject({ conversation: 7, prefill: "", sending: false });
    // The answer comes with the next read, from where the last one ended; the open conversation is read.
    app.call.mockResolvedValueOnce(page([withDrodio({ id: 2, from: "them", body: "Thanks!" })], 2));
    await s.refreshSupport();
    expect(app.call).toHaveBeenLastCalledWith("support_dm_list", { expectedUser: "user_ada", after: 1 });
    expect(s.openConversation()?.messages.map((m) => m.body)).toEqual(["Hey there", "Thanks!"]);
    // Read only once the panel draws it on screen (supportDmPanel.ts), not by the read that brought it.
    expect(s.unreadSupportMessages()).toMatchObject([{ conversation: 7, text: "Thanks!" }]);
    s.markSupportRead(7);
    expect(s.unreadSupportMessages()).toEqual([]);
    // Once closed, the next answer is unread in the Inbox until opened.
    s.closeSupport();
    app.call.mockResolvedValueOnce(page([withDrodio({ id: 3, from: "them", body: "Anything else?" })], 3));
    await s.refreshSupport();
    expect(s.unreadSupportMessages()).toMatchObject([{ conversation: 7, who: "DROdio", text: "Anything else?", unread: 1 }]);
    s.openSupportConversation(7);
    s.markSupportRead(7);
    expect(s.unreadSupportMessages()).toEqual([]);
    // A later answer to this conversation in another reply goes there, not to a new one.
    app.call.mockResolvedValueOnce({ ok: true, conversation: 7, message: 4 }).mockResolvedValueOnce(page([], 3));
    await s.sendSupport("No, thanks");
    expect(app.call).toHaveBeenCalledWith("support_dm_send", { expectedUser: "user_ada", to: DRODIO.handle, conversation: 7, message: "No, thanks" });
  });

  it("drops a conversation yoke.is deleted once the message has started a new one", async () => {
    const s = await load();
    app.call.mockResolvedValueOnce(page([withDrodio({ id: 1, from: "me", body: "Hey" }, { id: 2, from: "them", body: "Hi" })], 2));
    await s.refreshSupport();
    s.openSupportConversation(7);
    const replaced = { ...withDrodio({ id: 5, from: "me", body: "Still there?" }), id: 8 };
    app.call.mockResolvedValueOnce({ ok: true, conversation: 8, message: 5 }).mockResolvedValueOnce(page([replaced], 5));
    expect(await s.sendSupport("Still there?")).toBeNull();
    expect(app.call).toHaveBeenCalledWith("support_dm_send", { expectedUser: "user_ada", to: DRODIO.handle, conversation: 7, message: "Still there?" });
    expect(s.openConversation()).toMatchObject({ id: 8, messages: [{ body: "Still there?" }] });
    // The old one's unread answer would open a conversation that isn't there.
    expect(s.unreadSupportMessages()).toEqual([]);
    // Help's Send DM finds the new one.
    app.call.mockResolvedValueOnce({ ok: true, members: [DRODIO] });
    await s.writeToFounder("");
    expect(s.supportOpen()).toMatchObject({ conversation: 8 });
  });

  it("drops it too when the panel closed, but not from another account's messages", async () => {
    const s = await load();
    const first = page([withDrodio({ id: 1, from: "me", body: "Hey" }, { id: 2, from: "them", body: "Hi" })], 2);
    app.call.mockResolvedValueOnce(first);
    await s.refreshSupport();
    s.openSupportConversation(7);
    const out = held();
    app.call.mockReturnValueOnce(out.p).mockResolvedValue(page([], 2));
    const sending = s.sendSupport("Still there?");
    s.closeSupport();
    out.answer({ ok: true, conversation: 8, message: 5 });
    await sending;
    expect(s.supportOpen()).toBeNull();
    expect(s.unreadSupportMessages()).toEqual([]);

    app.call.mockReset();
    who.id = "user_bea";
    app.call.mockResolvedValueOnce(first);
    await s.refreshSupport();
    s.openSupportConversation(7);
    const late = held();
    app.call.mockReturnValueOnce(late.p).mockResolvedValueOnce(first).mockResolvedValue(page([], 2));
    const beas = s.sendSupport("Still there?");
    who.id = "user_ada";
    await s.refreshSupport();
    s.openSupportConversation(7);
    late.answer({ ok: true, conversation: 8, message: 5 });
    await beas;
    expect(s.supportOpen()).toMatchObject({ conversation: 7, to: null });
    expect(s.unreadSupportMessages()).toMatchObject([{ conversation: 7 }]);
  });

  it("names nobody to write to when a member answers someone, whose conversation can't be started again", async () => {
    const s = await load();
    app.call.mockResolvedValueOnce({ ...page([{ id: 4, as: "member", with: { name: "Bob" }, blocked: false, messages: [{ id: 1, from: "them", body: "help?", created_at: at }] }], 1), member: "cs_00000000000000aa" });
    await s.refreshSupport();
    s.openSupportConversation(4);
    const gone = "This conversation isn't on yoke.is any more, so nothing can be sent in it.";
    app.call.mockRejectedValueOnce({ kind: "account", message: gone });
    expect(await s.sendSupport("Try this")).toBe(gone);
    expect(app.call).toHaveBeenLastCalledWith("support_dm_send", { expectedUser: "user_ada", to: null, conversation: 4, message: "Try this" });
    expect(s.openConversation()?.messages).toHaveLength(1);
  });

  it("says why when the team can't be found, and when it has no one", async () => {
    const s = await load();
    app.call.mockRejectedValueOnce({ kind: "failed", message: "Yoke couldn't reach yoke.is. Check your connection and try again." });
    await s.writeToFounder("Hey");
    expect(s.supportOpen()).toMatchObject({ to: null, error: "Yoke couldn't reach yoke.is. Check your connection and try again." });
    app.call.mockResolvedValueOnce({ ok: true, members: [] });
    await s.writeToFounder("Hey");
    expect(s.supportOpen()?.error).toBe("No one on the Yoke team can take messages here yet. Create a ticket instead.");
    // With no one to write to, nothing is sent.
    expect(await s.sendSupport("hi")).toBeNull();
    expect(app.call).not.toHaveBeenCalledWith("support_dm_send", expect.anything());
  });

  it("leaves the panel as the person left it when the team list comes back late", async () => {
    const s = await load();
    const team = held();
    app.call.mockReturnValueOnce(team.p);
    const finding = s.writeToFounder("Hey");
    s.closeSupport();
    team.answer({ ok: true, members: [DRODIO] });
    await finding;
    expect(s.supportOpen()).toBeNull();
    // Opened from the Inbox meanwhile: that conversation stays.
    const again = held();
    app.call.mockReturnValueOnce(again.p);
    const second = s.writeToFounder("Hey");
    s.openSupportConversation(3);
    again.answer({ ok: true, members: [DRODIO] });
    await second;
    expect(s.supportOpen()).toMatchObject({ conversation: 3, to: null });
    // A failure that comes back late doesn't land on it either.
    const third = held();
    app.call.mockReturnValueOnce(third.p);
    const late = s.writeToFounder("Hey");
    s.openSupportConversation(4);
    third.fail({ kind: "failed", message: "down" });
    await late;
    expect(s.supportOpen()).toMatchObject({ conversation: 4, error: null });
  });

  it("sends once while a send is out, keeps the panel's error on failure, and survives a close meanwhile", async () => {
    const s = await load();
    app.call.mockResolvedValueOnce({ ok: true, members: [DRODIO] });
    await s.writeToFounder("");
    const out = held();
    app.call.mockReturnValueOnce(out.p);
    const first = s.sendSupport("one");
    expect(await s.sendSupport("two")).toBeNull();
    expect(app.call.mock.calls.filter(([c]) => c === "support_dm_send")).toHaveLength(1);
    out.fail({ kind: "failed", message: "You've sent a lot of messages in a short time. Try again in an hour." });
    expect(await first).toBe("You've sent a lot of messages in a short time. Try again in an hour.");
    expect(s.supportOpen()).toMatchObject({ sending: false, error: "You've sent a lot of messages in a short time. Try again in an hour.", conversation: null });
    // Closed while the send is out: it still goes, and nothing reopens.
    const late = held();
    app.call.mockReturnValueOnce(late.p).mockResolvedValueOnce(page([], 0));
    const sent = s.sendSupport("three");
    s.closeSupport();
    late.answer({ ok: true, conversation: 9, message: 1 });
    expect(await sent).toBeNull();
    expect(s.supportOpen()).toBeNull();
  });

  it("a member blocks the writer of the open conversation, and a refusal is shown", async () => {
    const s = await load();
    app.call.mockResolvedValueOnce({ ...page([{ id: 5, as: "member", with: { name: "Bob" }, blocked: false, messages: [{ id: 1, from: "them", body: "hi", created_at: at }] }], 1), member: "cs_00000000000000d1" });
    await s.refreshSupport();
    expect(s.supportMember()).toBe("cs_00000000000000d1");
    s.openSupportConversation(5);
    app.call.mockResolvedValueOnce({ ok: true, blocked: true });
    expect(await s.blockSupport(true)).toBeNull();
    expect(app.call).toHaveBeenLastCalledWith("support_dm_block", { expectedUser: "user_ada", conversation: 5, on: true });
    expect(s.openConversation()?.blocked).toBe(true);
    app.call.mockRejectedValueOnce({ kind: "failed", message: "Yoke couldn't send that. Try again." });
    expect(await s.blockSupport(false)).toBe("Yoke couldn't send that. Try again.");
    expect(s.openConversation()?.blocked).toBe(true);
  });

  it("keeps one account's messages from the next: signed out reads nothing, and another account reads its own from the start", async () => {
    const s = await load();
    app.call.mockResolvedValueOnce(page([withDrodio({ id: 1, from: "me", body: "Ada's" }, { id: 2, from: "them", body: "for Ada" })], 2));
    await s.refreshSupport();
    s.openSupportConversation(7);
    expect(s.unreadSupportMessages()).toHaveLength(1);
    // Signed out: nothing of Ada's shows, and nothing is asked.
    who.id = null;
    expect(s.unreadSupportMessages()).toEqual([]);
    expect(s.supportOpen()).toBeNull();
    app.call.mockClear();
    await s.refreshSupport();
    expect(app.call).not.toHaveBeenCalled();
    // Bob signs in: his read starts from the beginning, and Ada's read marks aren't his.
    s.markSupportRead(7);
    who.id = "user_bob";
    app.call.mockResolvedValueOnce(page([{ ...withDrodio({ id: 1, from: "them", body: "for Bob" }), id: 8 }], 1));
    await s.refreshSupport();
    expect(app.call).toHaveBeenLastCalledWith("support_dm_list", { expectedUser: "user_bob", after: 0 });
    expect(s.unreadSupportMessages()).toMatchObject([{ conversation: 8, text: "for Bob" }]);
  });

  it("drops a read that comes back after the account changed", async () => {
    const s = await load();
    const out = held();
    app.call.mockReturnValueOnce(out.p);
    const reading = s.refreshSupport();
    who.id = "user_bob";
    // The window draws for Bob meanwhile.
    expect(s.unreadSupportMessages()).toEqual([]);
    out.answer(page([withDrodio({ id: 2, from: "them", body: "for Ada" })], 2));
    expect(await reading).toBeNull();
    expect(s.unreadSupportMessages()).toEqual([]);
    app.call.mockResolvedValueOnce(page([], 0));
    await s.refreshSupport();
    expect(app.call).toHaveBeenLastCalledWith("support_dm_list", { expectedUser: "user_bob", after: 0 });
  });

  it("a read is asked as the account that started it, and shows nothing when the core says that account isn't signed in", async () => {
    const s = await load();
    const out = held();
    app.call.mockReturnValueOnce(out.p);
    const reading = s.refreshSupport();
    // Ada, then Bob, then Ada again, all while the read is out.
    who.id = "user_bob";
    s.supportOpen();
    who.id = "user_ada";
    s.supportOpen();
    expect(app.call).toHaveBeenCalledWith("support_dm_list", { expectedUser: "user_ada", after: 0 });
    // The core read the token as Bob's and so answered null, not Bob's messages.
    out.answer(null);
    expect(await reading).toBeNull();
    expect(s.unreadSupportMessages()).toEqual([]);
    expect(s.supportReadError()).toBeNull();
  });

  it("shows a failed read until a read works", async () => {
    const s = await load();
    app.call.mockRejectedValueOnce({ kind: "failed", message: "Yoke couldn't reach yoke.is. Check your connection and try again." });
    await s.refreshSupport();
    expect(s.supportReadError()).toBe("Yoke couldn't reach yoke.is. Check your connection and try again.");
    app.call.mockResolvedValueOnce(page([], 0));
    await s.refreshSupport();
    expect(s.supportReadError()).toBeNull();
  });

  it("Send DM doesn't write to the founder from the founder's own account", async () => {
    const s = await load();
    app.call.mockResolvedValueOnce({ ...page([], 0), member: DRODIO.handle });
    await s.refreshSupport();
    app.call.mockResolvedValueOnce({ ok: true, members: [DRODIO] });
    await s.writeToFounder("Hey");
    expect(s.supportOpen()).toMatchObject({ to: null, error: "You're the one on the Yoke team that Send DM writes to." });
  });

  it("a Send DM pressed before anyone is signed in asks nothing, and finds the team once someone is", async () => {
    who.id = null;
    const s = await load();
    await s.writeToFounder("Hey");
    expect(app.call).not.toHaveBeenCalled();
    expect(s.supportOpen()).toMatchObject({ to: null, error: "Yoke needs to know who is signed in to write to the Yoke team. Check that you're signed in, then try again." });
    who.id = "user_ada";
    app.call.mockResolvedValueOnce({ ok: true, members: [DRODIO] });
    s.supportOpen();
    await settle();
    expect(app.call).toHaveBeenCalledWith("support_dm_team", { expectedUser: "user_ada" });
    expect(s.supportOpen()).toMatchObject({ to: DRODIO, prefill: "Hey", error: null });
  });

  it("a read that fails after a send shows only until a read works", async () => {
    const s = await load();
    app.call.mockResolvedValueOnce({ ok: true, members: [DRODIO] });
    await s.writeToFounder("");
    app.call.mockResolvedValueOnce({ ok: true, conversation: 7, message: 1 }).mockRejectedValueOnce({ kind: "failed", message: "blip" });
    expect(await s.sendSupport("hi")).toBeNull();
    expect(s.supportOpen()?.error).toBeNull();
    expect(s.supportReadError()).toMatch(/^Yoke couldn.t read your messages/);
    app.call.mockResolvedValueOnce(page([], 0));
    await s.refreshSupport();
    expect(s.supportReadError()).toBeNull();
  });

  it("polling reads at once for an account that becomes known, and runs a read asked for while one is out", async () => {
    vi.useFakeTimers();
    try {
      who.id = null;
      const s = await import("./supportDm");
      s.startSupportPolling(() => who.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(app.call).not.toHaveBeenCalled();
      // Known: the read goes now, not 30 s on.
      const out = held();
      app.call.mockReturnValueOnce(out.p);
      who.id = "user_ada";
      s.supportOpen();
      await vi.advanceTimersByTimeAsync(0);
      expect(app.call).toHaveBeenCalledTimes(1);
      // Another account while that read is out: its read runs once the first ends.
      app.call.mockResolvedValueOnce(page([], 0));
      who.id = "user_bob";
      s.supportOpen();
      await vi.advanceTimersByTimeAsync(0);
      expect(app.call).toHaveBeenCalledTimes(1);
      out.answer(page([], 0));
      await vi.advanceTimersByTimeAsync(0);
      expect(app.call).toHaveBeenCalledTimes(2);
      expect(app.call).toHaveBeenLastCalledWith("support_dm_list", { expectedUser: "user_bob", after: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a send pressed after the account changed, before the panel redrew, goes nowhere", async () => {
    const s = await load();
    app.call.mockResolvedValueOnce(page([{ ...withDrodio({ id: 1, from: "them", body: "hi" }), id: 5, as: "member", with: { name: "Bob" } }], 1));
    await s.refreshSupport();
    s.openSupportConversation(5);
    app.call.mockClear();
    who.id = "user_bob";
    expect(await s.sendSupport("Ada's words")).toBeNull();
    expect(app.call).not.toHaveBeenCalledWith("support_dm_send", expect.anything());
  });

  it("a block pressed after the account changed, before the panel redrew, goes nowhere", async () => {
    const s = await load();
    app.call.mockResolvedValueOnce(page([{ ...withDrodio({ id: 1, from: "them", body: "hi" }), id: 5, as: "member", with: { name: "Bob" } }], 1));
    await s.refreshSupport();
    s.openSupportConversation(5);
    app.call.mockClear();
    who.id = "user_bob";
    expect(await s.blockSupport(true)).toBeNull();
    expect(app.call).not.toHaveBeenCalledWith("support_dm_block", expect.anything());
  });

  it("a read draws only when it changed something, at the next frame, or when the open conversation is still unread", async () => {
    vi.useFakeTimers();
    try {
      const { SOON } = await import("./renderSoon");
      const s = await import("./supportDm");
      const read = async (p: unknown) => {
        app.render.mockReset();
        app.call.mockResolvedValueOnce(p);
        await vi.advanceTimersByTimeAsync(30_000);
        return app.render.mock.calls;
      };
      app.call.mockResolvedValueOnce(page([], 0));
      s.startSupportPolling(() => who.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(await read(page([], 0))).toEqual([]);
      expect(await read(page([withDrodio({ id: 1, from: "them", body: "hi" })], 1))).toEqual([[SOON]]);
      expect(await read(page([], 1))).toEqual([]);
      // Out and back in between two reads: the screen was drawn with nothing, so the read draws it back.
      who.id = null;
      s.supportOpen();
      who.id = "user_ada";
      app.render.mockReset();
      app.call.mockResolvedValueOnce(page([withDrodio({ id: 1, from: "them", body: "hi" })], 1));
      s.supportOpen();
      await vi.advanceTimersByTimeAsync(0);
      expect(app.render.mock.calls).toEqual([[SOON]]);
      // Drawn in the background, so not marked read: the next read draws it again.
      s.openSupportConversation(7);
      await read(page([], 1));
      expect(await read(page([], 1))).toEqual([[SOON]]);
      s.markSupportRead(7);
      expect(await read(page([], 1))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

