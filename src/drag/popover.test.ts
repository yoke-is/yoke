// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = { call: vi.fn(async (_cmd: string): Promise<unknown> => null), render: vi.fn(), state: { projects: [] as unknown[], role: "host" } };
vi.mock("../app", () => app);
vi.mock("../components/composer", () => ({
  parkComposer: async () => {},
  unparkComposer: async (_t: unknown, release: () => Promise<void>) => release(),
}));
const sent = vi.fn(async (..._args: unknown[]) => true);
vi.mock("../chat", async (real) => ({ ...(await real<typeof import("../chat")>()), sendMessage: (...a: unknown[]) => sent(...a) }));
const noted = vi.fn();
let unsentAtClose = "";
const handBack = vi.fn();
let composerSend: ((text: string) => void | Promise<void>) | null = null;
vi.mock("../voice/composer", () => ({
  createVoiceComposer: (opts: { send: (text: string) => void | Promise<void> }) => (composerSend = opts.send, {
    el: document.createElement("div"),
    focus: () => {},
    refresh: () => {},
    destroy: () => {},
    noteRoomConversation: noted,
    controller: { release: async () => unsentAtClose, handBack, holdSend: () => {} },
  }),
}));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };

describe("selection popover", () => {
  beforeEach(() => { composerSend = null; unsentAtClose = ""; handBack.mockClear(); });
  // A failed assertion mustn't leave fake timers for the next test.
  afterEach(() => { vi.useRealTimers(); });

  it("says nothing about screening secrets, with or without redactions", async () => {
    const { openPopover } = await import("./popover");
    app.state.projects = [p];
    for (const block of ["[Selected in Yoke]\nhello", "[Selected in Yoke]\n[REDACTED SECRET]"]) {
      const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 }, block, () => {});
      expect(pop.el.textContent).not.toMatch(/screened|may miss secrets|markers/);
      expect(pop.el.querySelector('[role="status"]')).toBeNull();
      await pop.close();
    }
  });

  it("looks up what an answer names as its own project's", async () => {
    const { chat } = await import("../chat");
    const { openPopover } = await import("./popover");
    app.state.projects = [p];
    const at = Date.now() + 1000;
    chat.threads.set("p", [
      { type: "sent", id: "m0", at, text: "Is PR #12 in?", to: "p", label: "Concierge", context: "[Selected] pr" },
      { type: "reply", id: "m0", at: at + 1, file: "m0.md", seq: null, is_final: true, text: "PR #34 replaced it." },
    ]);
    const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] pr", () => {});
    await vi.waitFor(() => expect((app.call.mock.calls as unknown[][]).filter((c) => c[0] === "pull_request").map((c) => c[1])).toEqual([expect.objectContaining({ id: "p" })]));
    await pop.close();
  });

  it("names a lead with no name Concierge, and another project's by its project too", async () => {
    const { chat } = await import("../chat");
    const { openPopover } = await import("./popover");
    app.state.projects = [p, { ...p, id: "q", name: "Birch" }];
    const at = Date.now() + 1000;
    chat.threads.set("p", [
      { type: "sent", id: "n1", at, text: "Which?", to: "p", label: "Yoke", context: "[Selected] n" },
      { type: "reply", id: "n1", at: at + 1, file: "n1.md", seq: null, is_final: true, text: "This one." },
      { type: "sent", id: "n2", at: at + 2, text: "And you?", to: "q", label: "Birch", context: "[Selected] n" },
    ]);
    const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] n", () => {});
    await vi.waitFor(() => expect(pop.el.querySelector(".msg .who b")?.textContent).toBe("Concierge"));
    expect(pop.el.querySelector(".working")?.textContent).toContain("Waiting for Concierge (Birch), ");
    await pop.close();
  });

  it("shows the front line's first word as a message, not as progress", async () => {
    const { chat } = await import("../chat");
    const { openPopover } = await import("./popover");
    app.state.projects = [p];
    const at = Date.now() + 1000;
    const reply = (file: string, text: string) => ({ type: "reply" as const, id: "m0", at: at + 1, file, seq: null, is_final: false, text });
    chat.threads.set("p", [
      { type: "sent", id: "m0", at, text: "Why is it slow?", to: "p", label: "Concierge", context: "[Selected] bar" },
      reply("front-m0", "Passing it on."), reply("m0.1.md", "Looking."),
    ]);
    const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] bar", () => {});
    expect([...pop.el.querySelectorAll(".msg.progress")].map((m) => m.textContent)).toEqual([expect.stringContaining("Looking.")]);
    expect(pop.el.textContent).toContain("Passing it on.");
    await pop.close();
  });

  it("says as a detail of its wait that a question may not have arrived, also once the note comes later", async () => {
    const { chat } = await import("../chat");
    const { openPopover } = await import("./popover");
    app.state.projects = [p];
    const asked = { type: "sent", id: "u1", at: Date.now() + 1000, text: "What is this?", to: "p", label: "Concierge", context: "[Selected] u" } as const;
    chat.threads.set("p", [asked]);
    const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] u", () => {});
    const wait = () => pop.el.querySelector<HTMLElement>(".working")!.title;
    expect(wait()).toBe("");
    chat.threads.set("p", [asked, { type: "posted", id: "un", at: asked.at, file: "send-unconfirmed-u1.md", text: "x" }]);
    await vi.waitFor(() => expect(wait()).toMatch(/^Yoke couldn't confirm that Concierge got this message\./), { timeout: 2000 });
    chat.threads.set("p", [{ ...asked, text: "@help What is this?" }, { type: "posted", id: "un", at: asked.at, file: "send-unconfirmed-u1.md", text: "x" }]);
    await vi.waitFor(() => expect(wait()).toMatch(/^Yoke couldn't confirm that Help got this message\./), { timeout: 2000 });
    await pop.close();
  });

  it("says when a question is still being sent, and when it couldn't be", async () => {
    const { chat } = await import("../chat");
    const { openPopover } = await import("./popover");
    app.state.projects = [p];
    const at = Date.now() + 1000;
    const step = (state: string) => ({ type: "delivery", id: "s1", at, attempt: 1, state });
    const says = async (...steps: object[]) => {
      chat.threads.set("p", [{ type: "sent", id: "s1", at, text: "What is this?", to: "p", label: "Concierge", context: "[Selected] s" }, ...steps] as never);
      const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] s", () => {});
      const words = pop.el.querySelector(".working")!.textContent!.replace(/, .*$/, "");
      await pop.close();
      return words;
    };
    expect(await says(step("saved"))).toBe("Sending to Concierge");
    expect(await says(step("saved"), step("refused"))).toBe("Not sent to Concierge. Ask again in the chat.");
    expect(await says(step("saved"), step("queued"))).toBe("Waiting for Concierge");
  });

  it("counts its project's room-conversation answers while open, and hides the marker", async () => {
    const { chat } = await import("../chat");
    const { ROOM_MARKER } = await import("../thread");
    const { openPopover } = await import("./popover");
    app.state.projects = [p];
    const main = vi.fn();
    chat.onRoomConversation = main;
    const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] x", () => {});
    await new Promise((r) => setTimeout(r, 0));
    chat.onRoomConversation?.("other");
    chat.onRoomConversation?.("p");
    expect(noted).toHaveBeenCalledTimes(1);
    expect(main).not.toHaveBeenCalled();

    const at = Date.now() + 1000;
    chat.threads.set("p", [
      { type: "sent", id: "m1", at, text: "they're talking about lunch", to: "p", label: "Concierge", context: "[Selected] x" },
      { type: "reply", id: "m1", at: at + 1, file: "m1.md", seq: null, is_final: true, text: `_Unreviewed: reply review is paused._\n\n${ROOM_MARKER}\nRoom talk; leaving it.` },
    ]);
    await new Promise((r) => setTimeout(r, 600));
    expect(pop.el.textContent).toContain("Room talk; leaving it.");
    expect(pop.el.innerHTML).not.toContain("yoke:room-conversation");
    expect(pop.el.textContent).not.toMatch(/review/i);
    expect(pop.el.querySelectorAll(".msg .who")).toHaveLength(1);
    chat.threads.set("p", [
      { type: "sent", id: "m3", at, text: "see you at noon", to: "p", label: "Concierge", context: "[Selected] x" },
      { type: "reply", id: "m3", at: at + 1, file: "m3.md", seq: null, is_final: true, text: ROOM_MARKER },
    ]);
    await new Promise((r) => setTimeout(r, 600));
    expect(pop.el.textContent).toContain("see you at noon");
    expect(pop.el.querySelectorAll(".msg .who")).toHaveLength(0);

    chat.threads.set("p", [
      { type: "sent", id: "m2", at, text: "@help why is this offline?", to: "p", label: "Concierge", context: "[Selected] x" },
      { type: "reply", id: "m2", at: at + 1, file: "m2.md", seq: null, is_final: true, text: "Looks like a bug.\n\n<!-- yoke:ticket\nsubject: Offline\nsummary: shows offline\n-->" },
    ]);
    await new Promise((r) => setTimeout(r, 600));
    expect(pop.el.textContent).toContain("Looks like a bug.");
    expect(pop.el.innerHTML).not.toContain("yoke:ticket");
    expect(pop.el.textContent).toContain("Help wrote a support ticket for this. File it in the project’s chat.");
    await pop.close();
    // An invited person's chat has no card to file it from.
    Object.assign(app.state, { joined: [{ room: "p" }] });
    const guest = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] x", () => {});
    expect(guest.el.textContent).toContain("Looks like a bug.");
    expect(guest.el.textContent).not.toContain("support ticket");
    await guest.close();
    Object.assign(app.state, { joined: [] });

    expect(chat.onRoomConversation).toBe(main);
  });

  it("opens inside a dialog that is up, and closes with it, asking nothing", async () => {
    const { openPopover, OPENING_GRACE_MS } = await import("./popover");
    app.state.projects = [p];
    sent.mockClear();
    const dialog = document.createElement("dialog");
    document.body.append(dialog);
    dialog.showModal();
    vi.useFakeTimers();
    const closed = vi.fn();
    const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] over a dialog", closed);
    expect(pop.el.parentElement).toBe(dialog);
    dialog.close();
    await vi.advanceTimersByTimeAsync(OPENING_GRACE_MS + 1);
    expect(closed).toHaveBeenCalledOnce();
    expect(pop.el.isConnected).toBe(false);
    expect(sent).not.toHaveBeenCalled();
    dialog.remove();
  });

  it("asks the opening question with the selection after a short grace, and keeps the box for follow-ups", async () => {
    const { openPopover, OPENING_QUESTION, OPENING_GRACE_MS } = await import("./popover");
    app.state.projects = [p];
    sent.mockClear();
    vi.useFakeTimers();
    const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] y", () => {});
    expect(OPENING_QUESTION).toBe("Tell me about this.");
    vi.advanceTimersByTime(OPENING_GRACE_MS - 1);
    expect(sent).not.toHaveBeenCalled();
    const counted: string[] = [];
    (await import("../called")).onUsed((f) => counted.push(f));
    vi.advanceTimersByTime(1);
    vi.useRealTimers();
    expect(sent).toHaveBeenCalledWith(p, "Tell me about this.", "[Selected] y", true, undefined, [], false);
    await new Promise((r) => setTimeout(r, 0));
    expect(counted, "Yoke asked that by itself").toEqual([]);
    await composerSend!("And who wrote it?");
    expect(counted).toEqual(["message_sent"]);
    expect(pop.el.querySelector(".yk-pop-composer")!.children).toHaveLength(1);
    expect(pop.el.querySelector(".yk-pop-composer .muted")).toBeNull();
    // Wide enough for the controls in one row, Auto-send included.
    expect(pop.el.style.width).toBe("520px");
    await pop.close();
  });

  it("asks Help in its own name, the opening question once and what is typed after", async () => {
    const { chat } = await import("../chat");
    const { openPopover, OPENING_GRACE_MS } = await import("./popover");
    app.state.projects = [p];
    sent.mockClear();
    chat.threads.set("p", []);
    vi.useFakeTimers();
    const open = () => openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] h", () => {}, undefined, "selection", "help");
    let pop = open();
    expect(pop.el.getAttribute("aria-label")).toBe("Ask Help about the selection");
    expect(pop.el.querySelector(".yk-pop-head b")!.textContent).toBe("Ask Help about");
    vi.advanceTimersByTime(OPENING_GRACE_MS);
    vi.useRealTimers();
    await vi.waitFor(() => expect(composerSend).not.toBeNull());
    await composerSend!("why is it grey?");
    await composerSend!("@app can you look?");
    expect(sent.mock.calls.map((c) => c.slice(1, 3))).toEqual([
      ["@help Tell me about this.", "[Selected] h"], ["@help why is it grey?", "[Selected] h"], ["@app can you look?", "[Selected] h"],
    ]);
    await pop.close();
    // Asked before: it shows, under Help's name, and isn't asked again.
    chat.threads.set("p", [{ type: "sent", id: "h1", at: Date.now(), text: "@help Tell me about this.", to: "p", label: "Dragon", context: "[Selected] h" }]);
    sent.mockClear();
    vi.useFakeTimers();
    pop = open();
    expect(pop.el.querySelector(".working")!.textContent).toContain("Waiting for Help, ");
    vi.advanceTimersByTime(OPENING_GRACE_MS + 1);
    vi.useRealTimers();
    expect(sent).not.toHaveBeenCalled();
    await pop.close();
  });

  it("opened again on the same selection, shows what was asked before and doesn't ask it again", async () => {
    const { chat } = await import("../chat");
    const { openPopover, OPENING_GRACE_MS } = await import("./popover");
    app.state.projects = [p];
    sent.mockClear();
    const block = "[Selected] autonomy";
    // Asked an hour ago, in an Ask window since closed.
    const at = Date.now() - 3_600_000;
    chat.threads.set("p", [
      { type: "sent", id: "h1", at, text: "Tell me about this.", to: "p", label: "Concierge", context: block },
      { type: "reply", id: "h1", at: at + 1, file: "h1.md", seq: null, is_final: true, text: "It sets how freely agents act." },
      { type: "sent", id: "h2", at, text: "Tell me about this.", to: "p", label: "Concierge", context: "[Selected] other" },
      { type: "reply", id: "h2", at: at + 1, file: "h2.md", seq: null, is_final: true, text: "About something else." },
    ]);
    vi.useFakeTimers();
    try {
      const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, block, () => {});
      expect(pop.el.textContent).toContain("It sets how freely agents act.");
      expect(pop.el.textContent).not.toContain("About something else.");
      await vi.advanceTimersByTimeAsync(OPENING_GRACE_MS * 2);
      expect(sent).not.toHaveBeenCalled();
      await pop.close();
    } finally {
      vi.useRealTimers();
      chat.threads.delete("p");
    }
  });

  it("asks again when the earlier opening question went unanswered and is past waiting for", async () => {
    const { chat } = await import("../chat");
    const { openPopover, OPENING_GRACE_MS } = await import("./popover");
    app.state.projects = [p];
    sent.mockClear();
    const block = "[Selected] stale";
    chat.threads.set("p", [{ type: "sent", id: "u1", at: Date.now() - 3_600_000, text: "Tell me about this.", to: "p", label: "Concierge", context: block }]);
    vi.useFakeTimers();
    try {
      const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, block, () => {});
      await vi.advanceTimersByTimeAsync(OPENING_GRACE_MS);
      expect(sent.mock.calls.map((c) => c[1])).toEqual(["Tell me about this."]);
      await pop.close();
    } finally {
      vi.useRealTimers();
      chat.threads.delete("p");
    }
  });

  it("opened over the chat, asks in the channel on screen then, even once another is shown", async () => {
    const { openPopover } = await import("./popover");
    const { channelsOf, choose } = await import("../components/channelsPanel");
    app.state.projects = [p];
    app.call.mockImplementation(async (cmd: string) => (cmd === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "people", at: 1 }], placed: {} } : null));
    try {
      channelsOf(p.id);
      await vi.waitFor(() => expect(channelsOf(p.id).channels).toHaveLength(2));
      choose(p.id, "c1");
      Object.assign(app.state, { view: "chat" });
      sent.mockClear();
      const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] secret", () => {});
      choose(p.id, "general");
      await vi.waitFor(() => expect(composerSend).not.toBeNull());
      await composerSend!("What is this?");
      // The opening question goes first, from the same place.
      expect(sent.mock.calls.map((c) => [c[1], c[6]])).toEqual([["Tell me about this.", "c1"], ["What is this?", "c1"]]);
      await pop.close();
    } finally {
      choose(p.id, "general");
      Object.assign(app.state, { view: undefined });
      app.call.mockImplementation(async () => null);
    }
  });

  it("asks where to send when its channel goes, and sends nothing until the person chooses", async () => {
    const { openPopover } = await import("./popover");
    const { choose } = await import("../components/channelsPanel");
    app.state.projects = [p];
    const general = { id: "general", name: "General", at: 0 };
    const joined = (channels: unknown[]) => ({ room: "p", member: "sam", outbox: [], host: { name: "Dan" }, channels: { channels, placed: {}, names: {} } });
    Object.assign(app.state, { view: "chat", role: "guest", joined: [joined([general, { id: "c1", name: "secret", at: 1 }])] });
    try {
      choose(p.id, "c1");
      sent.mockClear();
      const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] secret", () => {});
      await vi.waitFor(() => expect(composerSend).not.toBeNull());
      Object.assign(app.state, { joined: [joined([general])] });
      await expect(composerSend!("What is this?")).rejects.toMatchObject({ message: "secret is gone, or you’re not in it any more." });
      expect(sent).not.toHaveBeenCalled();
      expect(pop.el.querySelector(".words-for-said")?.textContent).toContain("secret is gone");
      pop.el.querySelector<HTMLButtonElement>('.words-for [data-to="general"]')!.click();
      expect(pop.el.querySelector(".words-for")).toBeNull();
      await composerSend!("What is this?");
      expect(sent.mock.calls.map((c) => [c[1], c[6]])).toEqual([["What is this?", "general"]]);
      // Left unsent for the channel picked, so they come back there.
      unsentAtClose = "And who made it?";
      await pop.close();
      unsentAtClose = "";
      choose(p.id, "general");
      const again = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] secret", () => {});
      await vi.waitFor(() => expect(handBack.mock.calls).toEqual([["And who made it?"]]));
      await again.close();
    } finally {
      choose(p.id, "general");
      Object.assign(app.state, { view: undefined, role: "host", joined: [] });
    }
  });

  it("choosing another channel doesn't send the opening question there", async () => {
    const { openPopover, OPENING_GRACE_MS } = await import("./popover");
    const { choose } = await import("../components/channelsPanel");
    app.state.projects = [p];
    const general = { id: "general", name: "General", at: 0 };
    const joined = (channels: unknown[]) => ({ room: "p", member: "sam", outbox: [], host: { name: "Dan" }, channels: { channels, placed: {}, names: {} } });
    Object.assign(app.state, { view: "chat", role: "guest", joined: [joined([general, { id: "c1", name: "secret", at: 1 }])] });
    choose(p.id, "c1");
    sent.mockClear();
    vi.useFakeTimers();
    try {
      const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] our secret", () => {});
      Object.assign(app.state, { joined: [joined([general])] });
      await vi.advanceTimersByTimeAsync(600);
      pop.el.querySelector<HTMLButtonElement>('.words-for [data-to="general"]')!.click();
      await vi.advanceTimersByTimeAsync(OPENING_GRACE_MS * 4);
      expect(sent).not.toHaveBeenCalled();
      await pop.close();
    } finally {
      choose(p.id, "general");
      Object.assign(app.state, { view: undefined, role: "host", joined: [] });
    }
  });

  it("sends nothing when it closes (Esc, ×) before the opening question goes", async () => {
    const { openPopover, OPENING_GRACE_MS } = await import("./popover");
    app.state.projects = [p];
    sent.mockClear();
    vi.useFakeTimers();
    try {
      const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] w", () => {});
      vi.advanceTimersByTime(OPENING_GRACE_MS - 100);
      await pop.close();
      vi.advanceTimersByTime(OPENING_GRACE_MS * 4);
      expect(sent).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("sends the opening question first when the person asks their own in the grace", async () => {
    const { openPopover, OPENING_GRACE_MS } = await import("./popover");
    app.state.projects = [p];
    sent.mockClear();
    vi.useFakeTimers();
    const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] v", () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(composerSend).not.toBeNull();
    await composerSend!("Is this broken?");
    expect(sent.mock.calls.map((c) => c[1])).toEqual(["Tell me about this.", "Is this broken?"]);
    await vi.advanceTimersByTimeAsync(OPENING_GRACE_MS * 2);
    expect(sent).toHaveBeenCalledTimes(2);
    await pop.close();
  });

  it("asks nothing from a send that its closing flushes", async () => {
    const { openPopover } = await import("./popover");
    app.state.projects = [p];
    sent.mockClear();
    vi.useFakeTimers();
    const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] u", () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(composerSend).not.toBeNull();
    await pop.close();
    await composerSend!("half-dictated words");
    expect(sent).not.toHaveBeenCalled();
  });

  it("keeps unsent words for the next time it is opened on the same thing in the same project, once", async () => {
    const { openPopover } = await import("./popover");
    app.state.projects = [p];
    const open = async (block: string, project = p) => {
      const pop = openPopover(project as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, block, () => {});
      await new Promise((r) => setTimeout(r, 0));
      return pop;
    };
    const first = await open("[Selected] keep");
    unsentAtClose = "Is this the one that";
    await first.close();
    unsentAtClose = "";
    await (await open("[Selected] other")).close();
    await (await open("[Selected] keep", { ...p, id: "q" })).close();
    expect(handBack).not.toHaveBeenCalled();
    await (await open("[Selected] keep")).close();
    expect(handBack.mock.calls).toEqual([["Is this the one that"]]);
    // Sent or cleared since, they don't come back.
    await (await open("[Selected] keep")).close();
    expect(handBack).toHaveBeenCalledOnce();
    // A send its closing cut short sent nothing, so its words are kept as well.
    vi.useFakeTimers();
    const cut = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] keep", () => {});
    await vi.advanceTimersByTimeAsync(0);
    await cut.close();
    await composerSend!("cut short");
    const again = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] keep", () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(handBack).toHaveBeenLastCalledWith("cut short");
    await again.close();
  });

  it("keeps words whose send fails after the window closed", async () => {
    const { openPopover } = await import("./popover");
    app.state.projects = [p];
    vi.useFakeTimers();
    const open = async () => {
      const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] failing", () => {});
      await vi.advanceTimersByTimeAsync(0);
      return pop;
    };
    const first = await open();
    let fail!: (went: boolean) => void;
    sent.mockResolvedValueOnce(true).mockImplementationOnce(() => new Promise<boolean>((r) => (fail = r)));
    const sending = Promise.resolve(composerSend!("Is it safe?")).catch((e) => e);
    await vi.advanceTimersByTimeAsync(0);
    // Typed after it, so it comes back after it.
    unsentAtClose = "And cheap?";
    await first.close();
    unsentAtClose = "";
    fail(false);
    expect(await sending).toMatchObject({ kind: "send" });
    await (await open()).close();
    expect(handBack.mock.calls).toEqual([["Is it safe? And cheap?"]]);
    // Opened again before its send failed, that window's own words join them.
    handBack.mockClear();
    const second = await open();
    sent.mockResolvedValueOnce(true).mockImplementationOnce(() => new Promise<boolean>((r) => (fail = r)));
    const slow = Promise.resolve(composerSend!("Who wrote it?")).catch((e) => e);
    await vi.advanceTimersByTimeAsync(0);
    await second.close();
    const third = await open();
    fail(false);
    expect(await slow).toMatchObject({ kind: "send" });
    unsentAtClose = "And when?";
    await third.close();
    unsentAtClose = "";
    await (await open()).close();
    expect(handBack.mock.calls).toEqual([["Who wrote it? And when?"]]);
  });

  it("gives words kept from one channel to no other", async () => {
    const { openPopover } = await import("./popover");
    const { choose } = await import("../components/channelsPanel");
    app.state.projects = [p];
    Object.assign(app.state, { view: "chat" });
    const visit = async (channel: string, leaves = "") => {
      choose("p", channel);
      const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] private", () => {});
      await new Promise((r) => setTimeout(r, 0));
      unsentAtClose = leaves;
      await pop.close();
      unsentAtClose = "";
    };
    await visit("secret", "Only for us");
    await visit("general");
    expect(handBack).not.toHaveBeenCalled();
    await visit("secret");
    expect(handBack.mock.calls).toEqual([["Only for us"]]);
    choose("p", "general");
    Object.assign(app.state, { view: undefined });
  });

  it("waits for a screenshot attachment and sends nothing if closed during preparation", async () => {
    const { openPopover, OPENING_GRACE_MS } = await import("./popover");
    app.state.projects = [p];
    sent.mockClear();
    vi.useFakeTimers();
    let finish!: (message: string) => void;
    const prepare = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    const pop = openPopover(p, { left: 0, top: 0, right: 10, bottom: 10 }, "[Selected] screenshot", () => {}, prepare);
    await vi.advanceTimersByTimeAsync(OPENING_GRACE_MS);
    expect(prepare).toHaveBeenCalledWith("Tell me about this.");
    expect(sent).not.toHaveBeenCalled();
    await pop.close();
    finish("Tell me about this.\n\nAttached:\n- /tmp/screenshot.png");
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).not.toHaveBeenCalled();
  });

  it("shows the screenshot in Ask without exposing its attachment path", async () => {
    const { chat } = await import("../chat");
    const { openPopover } = await import("./popover");
    const context = "[Selected] screenshot attachment";
    const picture = "data:image/png;base64,cGljdHVyZQ==";
    chat.threads.set(p.id, [{
      type: "sent", id: "screenshot-ask", at: Date.now() + 1000, to: p.id, label: "Concierge", context,
      text: `Tell me about this.\n\nAttached:\n- /tmp/yoke-shots/Drawing-2.png\n\n![Screenshot-1.png](${picture})`,
    }]);
    const pop = openPopover(p, { left: 0, top: 0, right: 10, bottom: 10 }, context, () => {}, async (text) => text);
    try {
      expect(pop.el.textContent).toContain("Tell me about this.");
      expect(pop.el.textContent).not.toContain("/tmp/yoke-shots/");
      expect(pop.el.querySelector<HTMLImageElement>('img[alt="Screenshot-1.png"]')?.src).toBe(picture);
    } finally {
      await pop.close();
      chat.threads.delete(p.id);
    }
  });

  it("says so when the opening question can't be sent", async () => {
    const { chat } = await import("../chat");
    const { openPopover, OPENING_GRACE_MS } = await import("./popover");
    app.state.projects = [p];
    sent.mockImplementationOnce(async () => (chat.sendError.set("p", "Kitchen is down."), false));
    vi.useFakeTimers();
    const pop = openPopover(p as never, { left: 0, top: 0, right: 10, bottom: 10 } as never, "[Selected] z", () => {});
    await vi.advanceTimersByTimeAsync(OPENING_GRACE_MS);
    vi.useRealTimers();
    expect(pop.el.textContent).toContain("Couldn't ask “Tell me about this.”: Kitchen is down.");
    expect(chat.sendError.has("p")).toBe(false);
    await pop.close();
  });
});
