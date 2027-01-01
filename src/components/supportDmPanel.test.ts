// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), call: vi.fn(), state: { projects: [] as unknown[], selected: null as string | null } }));
vi.mock("../app", () => app);

const DRODIO = { handle: "cs_00000000000000d1", name: "DROdio" };
const at = "2026-12-21T10:00:00.000Z";
const page = (conversations: unknown[], member: string | null = null) => ({ ok: true, member, conversations, last: 9, next: null });

describe("the Yoke team panel", () => {
  beforeEach(() => {
    vi.resetModules();
    app.call.mockReset();
    localStorage.clear();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });

  async function load() {
    const s = await import("../supportDm");
    s.setSupportAccount(() => "user_ada");
    const { supportDmPanel } = await import("./supportDmPanel");
    return { s, panel: () => supportDmPanel()! };
  }

  it("never carries a draft to the founder into another person's conversation", async () => {
    const { s, panel } = await load();
    // A member of the team, with a writer's message waiting.
    app.call.mockResolvedValueOnce(page([{ id: 4, as: "member", with: { name: "Bob" }, blocked: false, messages: [{ id: 1, from: "them", body: "help?", created_at: at }] }], "cs_00000000000000aa"));
    await s.refreshSupport();
    app.call.mockResolvedValueOnce({ ok: true, members: [DRODIO] });
    await s.writeToFounder("Hey @DROdio, I wanted to share this with you...");
    expect(panel().querySelector("textarea")!.value).toBe("Hey @DROdio, I wanted to share this with you...");
    s.openSupportConversation(4);
    const box = panel().querySelector("textarea")!;
    expect(box.value).toBe("");
    expect(panel().querySelector("h3")!.textContent).toBe("Bob");
    // A writer names themselves: the member is told so.
    expect(panel().querySelector(".support-dm-unchecked")!.textContent).toBe("That's the name on their account, which they chose: Yoke doesn't check it.");
  });

  it("keeps the panel and what is typed when the first send makes the conversation", async () => {
    const { s, panel } = await load();
    app.call.mockResolvedValueOnce({ ok: true, members: [DRODIO] });
    await s.writeToFounder("");
    const first = panel();
    first.querySelector("textarea")!.value = "first";
    app.call.mockResolvedValueOnce({ ok: true, conversation: 7, message: 1 }).mockResolvedValueOnce(page([{ id: 7, as: "user", with: DRODIO, messages: [{ id: 1, from: "me", body: "first", created_at: at }] }]));
    await s.sendSupport("first");
    expect(panel()).toBe(first);
  });

  it("takes the caret when a member is picked after @, once, also when their conversation is open", async () => {
    const { s, panel } = await load();
    s.offerSupportDm(() => {});
    const pick = (await import("../supportTeam")).supportMentionAction()!;
    const composer = document.createElement("textarea");
    document.body.replaceChildren(composer);
    const draw = async () => {
      const p = panel();
      if (!p.isConnected) document.body.append(p);
      await Promise.resolve();
      return p.querySelector("textarea")!;
    };
    composer.focus();
    pick({ id: "p" } as never, DRODIO);
    const box = await draw();
    expect(document.activeElement).toBe(box);
    // A later redraw leaves the caret where the person put it.
    composer.focus();
    await draw();
    expect(document.activeElement).toBe(composer);
    box.value = "Hi";
    box.selectionStart = box.selectionEnd = 0;
    pick({ id: "p" } as never, DRODIO);
    await draw();
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe(2);
    document.body.replaceChildren();
  });

  it("keeps unsent words for when the conversation opens again, and only there", async () => {
    const { s, panel } = await load();
    app.call.mockResolvedValueOnce(page([
      { id: 4, as: "member", with: { name: "Bob" }, blocked: false, messages: [{ id: 1, from: "them", body: "help?", created_at: at }] },
      { id: 7, as: "user", with: DRODIO, messages: [{ id: 2, from: "them", body: "hi", created_at: at }] },
    ]));
    await s.refreshSupport();
    s.openSupportConversation(7);
    panel().querySelector("textarea")!.value = "half a thought";
    s.openSupportConversation(4);
    expect(panel().querySelector("textarea")!.value).toBe("");
    // Help's Send DM opens the same conversation, by the person: their words come before its own.
    app.call.mockResolvedValueOnce({ ok: true, members: [DRODIO] });
    const found = s.writeToFounder("Hey @DROdio, I wanted to share this with you...");
    panel();
    await found;
    expect(panel().querySelector("textarea")!.value).toBe("half a thought");
    s.setSupportAccount(() => "user_bea");
    app.call.mockResolvedValue(page([{ id: 7, as: "user", with: DRODIO, messages: [{ id: 2, from: "them", body: "hi", created_at: at }] }]));
    expect(panel(), "another account's conversation goes").toBeNull();
    await s.refreshSupport();
    s.openSupportConversation(7);
    expect(panel().querySelector("h3")!.textContent).toBe("DROdio");
    expect(panel().querySelector("textarea")!.value).toBe("");
  });

  it("gives back a message whose send failed after the conversation closed, with why, and not one that went", async () => {
    const { s, panel } = await load();
    app.call.mockResolvedValueOnce(page([{ id: 7, as: "user", with: DRODIO, messages: [{ id: 2, from: "them", body: "hi", created_at: at }] }]));
    await s.refreshSupport();
    const sendThenClose = async (settle: () => void) => {
      s.openSupportConversation(7);
      panel().querySelector("textarea")!.value = "important";
      panel().querySelector<HTMLButtonElement>(".support-dm-send")!.click();
      s.closeSupport();
      panel();
      // Open again while the send is out: offering its words now could send them twice.
      s.openSupportConversation(7);
      expect(panel().querySelector("textarea")!.value).toBe("");
      settle();
      await new Promise((r) => setTimeout(r));
    };
    let fail!: (e: unknown) => void;
    app.call.mockImplementationOnce(() => new Promise((_, no) => { fail = no; }));
    await sendThenClose(() => fail(new Error("offline")));
    expect(panel().querySelector("textarea")!.value).toBe("important");
    expect(panel().querySelector(".support-dm-error")!.textContent).toContain("couldn't send that");
    panel().querySelector("textarea")!.value = "";
    s.closeSupport();
    panel();
    let went!: (v: unknown) => void;
    app.call.mockImplementationOnce(() => new Promise((yes) => { went = yes; })).mockResolvedValueOnce(page([]));
    await sendThenClose(() => went({ ok: true, conversation: 7, message: 3 }));
    expect(panel().querySelector("textarea")!.value).toBe("");
  });

  describe("when sends overlap", () => {
    /** Conversation 7 open, with `write`, `press`, `close` and sends settled by hand, in order. */
    async function overlapping() {
      const { s, panel } = await load();
      app.call.mockResolvedValueOnce(page([{ id: 7, as: "user", with: DRODIO, messages: [{ id: 2, from: "them", body: "hi", created_at: at }] }]));
      await s.refreshSupport();
      const sends: { yes: (v: unknown) => void; no: (e: unknown) => void }[] = [];
      app.call.mockImplementation((cmd: string) => cmd === "support_dm_send" ? new Promise((yes, no) => { sends.push({ yes, no }); }) : Promise.resolve(page([])));
      const box = () => panel().querySelector("textarea")!;
      const open = () => { s.openSupportConversation(7); panel(); };
      const settled = async (go: () => void) => { go(); await new Promise((r) => setTimeout(r)); panel(); };
      open();
      return {
        box, open,
        write: (words: string) => { box().value = words; },
        press: () => panel().querySelector<HTMLButtonElement>(".support-dm-send")!.click(),
        close: () => { s.closeSupport(); panel(); },
        fail: (n: number) => settled(() => sends[n].no(new Error("offline"))),
        go: (n: number) => settled(() => sends[n].yes({ ok: true, conversation: 7, message: 3 })),
        error: () => panel().querySelector(".support-dm-error")!.textContent,
      };
    }

    it("a late failure keeps what was written and closed since", async () => {
      const t = await overlapping();
      t.write("A"); t.press(); t.close();
      t.open(); t.write("B"); t.close();
      await t.fail(0);
      t.open();
      expect(t.box().value).toBe("A\n\nB");
      expect(t.error()).toContain("couldn't send that");
    });

    it("both come back when both fail", async () => {
      const t = await overlapping();
      t.write("A"); t.press(); t.close();
      t.open(); t.write("B"); t.press();
      await t.fail(1);
      await t.fail(0);
      expect(t.box().value).toBe("A\n\nB");
    });

    it("a failed one waits for the send after it, so what went isn't offered again", async () => {
      const t = await overlapping();
      t.write("A"); t.press(); t.close();
      t.open(); t.write("B"); t.press();
      await t.fail(0);
      expect(t.box().value).toBe("B");
      await t.go(1);
      expect(t.box().value).toBe("A");
    });
  });

  it("shows the other person's name its owner's way, everywhere in the panel", async () => {
    const { s, panel } = await load();
    app.call.mockResolvedValueOnce(page([{ id: 7, as: "user", with: { ...DRODIO, name: "drodio" }, messages: [{ id: 1, from: "them", body: "hi", created_at: at }] }]));
    await s.refreshSupport();
    s.openSupportConversation(7);
    expect(panel().querySelector("h3")!.textContent).toBe("DROdio");
    expect(panel().querySelector("textarea")!.placeholder).toBe("Message DROdio");
    expect(panel().outerHTML).not.toContain("drodio");
  });

  it("keeps the panel and what is typed when the message starts a new conversation in place of a deleted one", async () => {
    const { s, panel } = await load();
    const conv = (id: number, body: string) => ({ id, as: "user", with: DRODIO, messages: [{ id, from: "me", body, created_at: at }] });
    app.call.mockResolvedValueOnce(page([conv(7, "Hey")]));
    await s.refreshSupport();
    s.openSupportConversation(7);
    const first = panel();
    first.querySelector("textarea")!.value = "typed while it went";
    let list!: (v: unknown) => void;
    app.call.mockResolvedValueOnce({ ok: true, conversation: 8, message: 8 }).mockReturnValueOnce(new Promise((r) => (list = r)));
    const sending = s.sendSupport("Still there?");
    await vi.waitFor(() => expect(app.call).toHaveBeenLastCalledWith("support_dm_list", expect.anything()));
    // Drawn before the new conversation is read, and after.
    expect(panel()).toBe(first);
    expect(panel().querySelector("h3")!.textContent).toBe("DROdio");
    list(page([conv(8, "Still there?")]));
    await sending;
    expect(panel()).toBe(first);
    expect(first.querySelector("textarea")!.value).toBe("typed while it went");
    expect([...first.querySelectorAll(".dm-text")].map((x) => x.textContent)).toEqual(["Still there?"]);
  });

  it("gives words closed while the message was on its way back in the new conversation", async () => {
    const { s, panel } = await load();
    const conv = (id: number, body: string) => ({ id, as: "user", with: DRODIO, messages: [{ id, from: "me", body, created_at: at }] });
    app.call.mockResolvedValueOnce(page([conv(7, "Hey")]));
    await s.refreshSupport();
    s.openSupportConversation(7);
    panel().querySelector("textarea")!.value = "Still there?";
    let answer!: (v: unknown) => void;
    app.call.mockReturnValueOnce(new Promise((r) => (answer = r))).mockResolvedValueOnce(page([conv(8, "Still there?")]));
    panel().querySelector<HTMLButtonElement>(".support-dm-send")!.click();
    panel().querySelector("textarea")!.value = "one more thing";
    s.closeSupport();
    panel();
    answer({ ok: true, conversation: 8, message: 8 });
    await new Promise((r) => setTimeout(r));
    s.openSupportConversation(8);
    expect(panel().querySelector("textarea")!.value).toBe("one more thing");
  });

  it("follows the new conversation in a panel closed and opened again while the message was on its way", async () => {
    const { s, panel } = await load();
    const conv = (id: number, body: string) => ({ id, as: "user", with: DRODIO, messages: [{ id, from: "me", body, created_at: at }] });
    app.call.mockResolvedValueOnce(page([conv(7, "Hey")]));
    await s.refreshSupport();
    s.openSupportConversation(7);
    panel();
    let answer!: (v: unknown) => void;
    app.call.mockReturnValueOnce(new Promise((r) => (answer = r))).mockResolvedValueOnce(page([conv(8, "Still there?")]));
    const sending = s.sendSupport("Still there?");
    s.closeSupport();
    panel();
    s.openSupportConversation(7);
    const again = panel();
    again.querySelector("textarea")!.value = "and";
    answer({ ok: true, conversation: 8, message: 8 });
    await sending;
    expect(panel()).toBe(again);
    expect(again.querySelector("textarea")!.value).toBe("and");
    expect(again.querySelector("h3")!.textContent).toBe("DROdio");
    expect([...again.querySelectorAll(".dm-text")].map((x) => x.textContent)).toEqual(["Still there?"]);
    expect(again.querySelector<HTMLButtonElement>(".support-dm-send")!.disabled).toBe(false);
  });

  it("marks a conversation read only once it is drawn", async () => {
    const { s, panel } = await load();
    app.call.mockResolvedValueOnce(page([{ id: 7, as: "user", with: DRODIO, messages: [{ id: 1, from: "them", body: "hi", created_at: at }] }]));
    await s.refreshSupport();
    s.openSupportConversation(7);
    expect(s.unreadSupportMessages()).toHaveLength(1);
    panel();
    expect(s.unreadSupportMessages()).toEqual([]);
  });

  it("says a blocked person's messages are no longer kept once yoke.is deleted them, not that there were none", async () => {
    const { s, panel } = await load();
    app.call.mockResolvedValueOnce(page([{ id: 6, as: "member", with: { name: "Eve" }, blocked: true, messages: [] }], "cs_00000000000000aa"));
    await s.refreshSupport();
    s.openSupportConversation(6);
    expect(panel().querySelector(".support-dm-lines")!.textContent).toBe("yoke.is no longer keeps your messages with Eve.");
    expect(panel().querySelector(".support-dm-block")!.textContent).toBe("Unblock");
  });

  it("shows no notice about who can read the conversation above its box", async () => {
    const { s, panel } = await load();
    app.call.mockResolvedValueOnce({ ok: true, members: [DRODIO] });
    await s.writeToFounder("");
    const compose = panel().querySelector(".support-dm-compose")!;
    expect(compose.firstElementChild!.matches("textarea.support-dm-box")).toBe(true);
    expect(panel().textContent).not.toMatch(/yoke\.is|sealed|recalled/);
  });

  it("leaves a conversation unread while the window is in the background", async () => {
    const { s, panel } = await load();
    app.call.mockResolvedValueOnce(page([{ id: 7, as: "user", with: DRODIO, messages: [{ id: 1, from: "them", body: "hi", created_at: at }] }]));
    await s.refreshSupport();
    s.openSupportConversation(7);
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    panel();
    expect(s.unreadSupportMessages()).toHaveLength(1);
  });

  it("keeps what was typed before the sign-in was known", async () => {
    const s = await import("../supportDm");
    let id: string | null = null;
    s.setSupportAccount(() => id);
    const { supportDmPanel } = await import("./supportDmPanel");
    app.call.mockResolvedValueOnce({ ok: true, members: [DRODIO] });
    await s.writeToFounder("");
    supportDmPanel()!.querySelector("textarea")!.value = "typed early";
    id = "user_ada";
    expect(supportDmPanel()!.querySelector("textarea")!.value).toBe("typed early");
  });

  it("a redraw keeps an unchanged conversation's lines and Block button, and a new message or a block shows", async () => {
    const { s, panel } = await load();
    const bob = (blocked: boolean, ...ids: number[]) => page([{ id: 4, as: "member", with: { name: "Bob" }, blocked, messages: ids.map((id) => ({ id, from: "them", body: `m${id}`, created_at: at })) }], "cs_00000000000000aa");
    app.call.mockResolvedValueOnce(bob(false, 1));
    await s.refreshSupport();
    s.openSupportConversation(4);
    const line = panel().querySelector(".support-dm-line");
    const block = panel().querySelector(".support-dm-block");
    expect(line).not.toBeNull();
    expect(panel().querySelector(".support-dm-line")).toBe(line);
    expect(panel().querySelector(".support-dm-block")).toBe(block);
    app.call.mockResolvedValueOnce(bob(false, 2));
    await s.refreshSupport();
    expect(panel().querySelectorAll(".support-dm-line")).toHaveLength(2);
    expect(panel().querySelector(".support-dm-line")).toBe(line);
    expect(panel().querySelector(".support-dm-block")).toBe(block);
    app.call.mockResolvedValueOnce(bob(true));
    await s.refreshSupport();
    expect(panel().querySelector(".support-dm-line")).toBe(line);
    expect(panel().querySelector(".support-dm-block")!.textContent).toBe("Unblock");
  });

  it("stays unread and undrawn under a channel's settings, and comes in front when it opens", async () => {
    const { s, panel } = await load();
    const { supportDmPanel, clearForSupport } = await import("./supportDmPanel");
    const { putSettingsInFront } = await import("../settingsFront");
    app.state.selected = "p1";
    try {
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      app.call.mockResolvedValueOnce(page([{ id: 4, as: "member", with: { name: "Bob" }, blocked: false, messages: [{ id: 1, from: "them", body: "hi", created_at: at }] }], "cs_00000000000000aa"));
      await s.refreshSupport();
      s.openSupportConversation(4);
      putSettingsInFront("p1");
      expect(supportDmPanel()).toBeNull();
      expect(s.unreadSupportMessages()).toHaveLength(1);
      clearForSupport();
      expect(panel().querySelector(".support-dm-line .dm-text")!.textContent).toBe("hi");
      expect(s.unreadSupportMessages()).toHaveLength(0);
    } finally {
      app.state.selected = null;
    }
  });
});
