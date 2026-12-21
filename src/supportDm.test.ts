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
  });

  it("Help's Send DM opens the founder's conversation with the words it starts with", async () => {
    const help = await import("./help");
    const s = await import("./supportDm");
    help.provideHelpOffer("dm", null);
    expect(help.readyHelpOffers().map((o) => o.key)).not.toContain("dm");
    s.offerSupportDm();
    const dm = help.readyHelpOffers().find((o) => o.key === "dm")!;
    app.call.mockResolvedValueOnce({ ok: true, members: [{ handle: "cs_00000000000000aa", name: "Mark Ku" }, DRODIO] });
    dm.open({ id: "p" } as never, dm.prefill);
    await settle();
    expect(app.call).toHaveBeenCalledWith("support_dm_team");
    expect(s.supportOpen()).toMatchObject({ conversation: null, to: DRODIO, prefill: "Hey @DROdio, I wanted to share this with you...", error: null });
  });

  it("writes, then follows the conversation the site made, and reads the answer back", async () => {
    const s = await import("./supportDm");
    app.call.mockResolvedValueOnce({ ok: true, members: [DRODIO] });
    await s.writeToFounder("Hey");
    app.call.mockResolvedValueOnce({ ok: true, conversation: 7, message: 1 });
    app.call.mockResolvedValueOnce(page([withDrodio({ id: 1, from: "me", body: "Hey there" })], 1));
    expect(await s.sendSupport("Hey there")).toBeNull();
    expect(app.call).toHaveBeenCalledWith("support_dm_send", { to: DRODIO.handle, conversation: null, message: "Hey there" });
    expect(s.supportOpen()).toMatchObject({ conversation: 7, prefill: "", sending: false });
    // The answer comes with the next read, from where the last one ended; the open conversation is read.
    app.call.mockResolvedValueOnce(page([withDrodio({ id: 2, from: "them", body: "Thanks!" })], 2));
    await s.refreshSupport();
    expect(app.call).toHaveBeenLastCalledWith("support_dm_list", { after: 1 });
    expect(s.openConversation()?.messages.map((m) => m.body)).toEqual(["Hey there", "Thanks!"]);
    expect(s.unreadSupportMessages()).toEqual([]);
    // Once closed, the next answer is unread in the Inbox until opened.
    s.closeSupport();
    app.call.mockResolvedValueOnce(page([withDrodio({ id: 3, from: "them", body: "Anything else?" })], 3));
    await s.refreshSupport();
    expect(s.unreadSupportMessages()).toMatchObject([{ conversation: 7, who: "DROdio", text: "Anything else?", unread: 1 }]);
    s.openSupportConversation(7);
    expect(s.unreadSupportMessages()).toEqual([]);
    // A later answer to this conversation in another reply goes there, not to a new one.
    app.call.mockResolvedValueOnce({ ok: true, conversation: 7, message: 4 }).mockResolvedValueOnce(page([], 3));
    await s.sendSupport("No, thanks");
    expect(app.call).toHaveBeenCalledWith("support_dm_send", { to: null, conversation: 7, message: "No, thanks" });
  });

  it("says why when the team can't be found, and when it has no one", async () => {
    const s = await import("./supportDm");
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
    const s = await import("./supportDm");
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
    const s = await import("./supportDm");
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
    const s = await import("./supportDm");
    app.call.mockResolvedValueOnce({ ...page([{ id: 5, as: "member", with: { name: "Bob" }, blocked: false, messages: [{ id: 1, from: "them", body: "hi", created_at: at }] }], 1), member: "cs_00000000000000d1" });
    await s.refreshSupport();
    expect(s.supportMember()).toBe("cs_00000000000000d1");
    s.openSupportConversation(5);
    app.call.mockResolvedValueOnce({ ok: true, blocked: true });
    expect(await s.blockSupport(true)).toBeNull();
    expect(app.call).toHaveBeenLastCalledWith("support_dm_block", { conversation: 5, on: true });
    expect(s.openConversation()?.blocked).toBe(true);
    app.call.mockRejectedValueOnce({ kind: "failed", message: "Yoke couldn't send that. Try again." });
    expect(await s.blockSupport(false)).toBe("Yoke couldn't send that. Try again.");
    expect(s.openConversation()?.blocked).toBe(true);
  });
});
