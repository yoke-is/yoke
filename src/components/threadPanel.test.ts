// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";
import { encodeReply, decodeReply } from "../replyLogic";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
let next = 0;
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> =>
  cmd === "chat_send" ? { type: "sent", id: `new${next++}`, at: Date.now(), text: a!.text, context: a!.context, to: "p", label: "AD" } : null);
const app = {
  call, render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), setMode: vi.fn(), initBeads: vi.fn(), showNotice: vi.fn(), statusWriter: vi.fn(), selectedProject: () => p,
  state: { role: "host", projects: [p], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), rooms: new Map(), mode: { kind: "view" } },
};
vi.mock("../app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });

const png = "data:image/png;base64,iVBORw0KGgo=";
const sent = (id: string, at: number, text: string, over: object = {}) => ({ type: "sent", id, at, text, to: "p", label: "AD", ...over });
const answer = (id: string, at: number, text: string) => ({ type: "reply", id, at, file: `${id}.md`, seq: null, is_final: true, text });
const events = [
  sent("a", 1, "Which logo?"), answer("a", 2, `This one.\n\n![Logo](${png})`),
  sent("b", 3, "Nice", { context: encodeReply({ id: "a", source: "reply|a|a.md", from: "AD", text: "This one." }) }), answer("b", 4, "Thanks."),
  sent("z", 5, "Something else"),
];

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };
const box = () => document.querySelector<TextBox>(".vc-text")!;
const write = (words: string) => {
  box().value = words;
  box().dispatchEvent(new Event("input", { bubbles: true }));
};
const sends = () => call.mock.calls.filter(([cmd]) => cmd === "chat_send").map(([, a]) => a as { text: string; context?: string });

async function start() {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { threadPanel } = await import("./threadPanel");
  const { setThread, dropThread, openThread } = await import("../threadOpen");
  chat.threads.set("p", events as never);
  let beside = "";
  const draw = () => {
    const on = app.state.projects.find((x) => x.id === app.state.selected)! as never;
    const main = chatView(on);
    const panel = threadPanel(on, beside);
    document.body.replaceChildren(...[main, panel].filter((x) => x !== null));
  };
  app.render.mockImplementation(draw);
  draw();
  const to = async (root: string | null) => {
    if (root) setThread("p", root);
    else dropThread();
    draw();
    await flush();
  };
  return { chat, draw, to, openThread, setBeside: (name: string) => { beside = name; } };
}
const inPanel = () => [...document.querySelectorAll<HTMLElement>(".thread-panel [data-msg]")].map((m) => m.dataset.msg);

describe("the thread panel", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    document.body.replaceChildren();
  });

  it("marks the rows of a message only the host sees, as the channel does", async () => {
    const { chat, to } = await start();
    const quote = encodeReply({ id: "i", source: "reply|i|i.md", from: "AD", text: "Booked." });
    chat.threads.set("p", [
      sent("i", 1, '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook the clinic'), answer("i", 2, "Booked."),
      sent("q", 3, "<!-- yoke:imessage quoted Private. -->\nThanks", { context: quote }), answer("q", 4, "Any time."),
      ...events,
    ] as never);
    const marked = () => [...document.querySelectorAll<HTMLElement>(".thread-panel [data-msg][data-host-only]")].map((m) => m.dataset.msg);
    await to("i");
    expect(marked()).toEqual(["i", "i#0", "q", "q#0"]);
    expect(document.querySelector(".thread-panel")!.textContent).not.toContain("yoke:imessage");
    await to("a");
    expect(inPanel()).toEqual(["a", "a#0", "b", "b#0"]);
    expect(marked()).toEqual([]);
  });

  it("marks a row of the threads list that shows what only the host sees", async () => {
    const { chat } = await start();
    const { threadsView } = await import("./chatView");
    const { listThreads } = await import("../threadOpen");
    chat.threads.set("p", [
      sent("i", 1, '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook the clinic'), answer("i", 2, "Booked."),
      ...events,
    ] as never);
    listThreads("p");
    const rows = [...threadsView(p as never).querySelectorAll<HTMLElement>(".threads-item")];
    expect(rows.map((r) => [r.dataset.thread, r.hasAttribute("data-host-only")])).toEqual([["a", false], ["i", true]]);
    expect(rows[1].querySelector(".threads-about")!.textContent).toBe("Book the clinic");
  });

  it("opens from the line under a message, with the whole thread in it and none of it in the channel", async () => {
    await start();
    const line = document.querySelector<HTMLButtonElement>(".thread .thread-bar")!;
    expect(line.textContent).toContain("3 replies");
    line.click();
    await flush();
    expect(inPanel()).toEqual(["a", "a#0", "b", "b#0"]);
    expect(document.querySelector(".thread-panel .thread-count")!.textContent).toBe("3 replies");
    expect([...document.querySelectorAll<HTMLElement>(".thread [data-msg]")].map((m) => m.dataset.msg)).toEqual(["a", "z"]);
  });

  it("holds what an agent posts to answer a message in it, and a link to that post opens it there", async () => {
    const { chat, draw, openThread } = await start();
    chat.threads.set("p", [...events, { type: "posted", id: "f", at: 6, file: "f.md", text: "It is live.", answers: "b" }] as never);
    draw();
    const channel = () => [...document.querySelectorAll<HTMLElement>(".thread [data-msg]")].map((m) => m.dataset.msg);
    expect(channel()).toEqual(["a", "z"]);
    expect(document.querySelector(".thread .thread-bar")!.textContent).toContain("4 replies");
    const { showInChat, threadReply } = await import("./chatView");
    showInChat("p", "f");
    draw();
    expect(openThread("p")).toMatchObject({ root: "a" });
    await flush();
    expect(inPanel()).toEqual(["a", "a#0", "b", "b#0", "f#0"]);
    expect(document.querySelector('.thread-panel [data-msg="f#0"]')!.classList).toContain("shown");
    expect(threadReply(p as never, "a"), "the newest answer, which a reply goes to").toMatchObject({ id: "f" });
  });

  it("keeps talking to the agent that was asked after a post, which only the Concierge answers for", async () => {
    const { chat } = await start();
    const { threadReply } = await import("./chatView");
    const post = { type: "posted", id: "f", at: 6, file: "f.md", text: "It is live.", answers: "a" };
    const target = (...own: object[]) => {
      chat.threads.set("p", own as never);
      return threadReply(p as never, "a")!.source;
    };
    const birch = sent("a", 1, "Which logo?", { cook: "birch", label: "birch" });
    expect(target(birch, answer("a", 2, "This one."), post)).toBe("reply|a|a.md");
    expect(target(birch, post), "not answered yet").toBe("message|a");
    expect(target(sent("a", 1, "Which logo?"), { ...answer("a", 2, "This one."), from: "birch" }, post), "a helper answered for the Concierge").toBe("posted|f");
    const plow = { type: "bot", id: "a", at: 1, alias: "ap", role: "me", from: "", text: "Hi" };
    expect(target(plow, post)).toBe("message|a");
    expect(target(sent("a", 1, "Which logo?"), post)).toBe("posted|f");
    const asks = { ...post, text: "<!-- yoke:needs-answer -->\nShip it?" };
    expect(target(birch, answer("a", 2, "This one."), asks), "a question it still waits on").toBe("posted|f");
    expect(target(birch, answer("a", 2, "This one."), asks, { ...post, id: "g", at: 7 }), "past what came after it").toBe("posted|f");
  });

  it("sends what is written under a post to the agent the thread is with, before it has answered", async () => {
    const { chat, draw, to } = await start();
    const now = Date.now();
    const own = (name: string) => ({ cook: name, label: name });
    app.state.status.set("p", { agents: ["birch", "hazel"].map((name) => ({ name, role: "eng", state: "idle", backend: "claude" })) });
    const post = { type: "posted", id: "f", at: now - 6000, file: "f.md", text: "It is live.", answers: "a" };
    // Hazel's question is the newest thing in the project, so a message in the channel would answer it.
    const elsewhere = [sent("h", now - 7000, "Fix it", own("hazel")), answer("h", now - 5000, "Which branch?")];
    const goes = async (...root: object[]) => {
      call.mockClear();
      chat.threads.set("p", [...root, post, ...elsewhere] as never);
      await to(null);
      await to("a");
      draw();
      write("Use the blue one.");
      const said = document.querySelector<HTMLElement>(".composer-to")?.textContent ?? "";
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await flush();
      expect(sends()).toHaveLength(1);
      return [(sends()[0] as { cook?: string }).cook ?? null, said, decodeReply(sends()[0].context)?.source];
    };
    expect(await goes(sent("a", now - 9000, "Which logo?", own("birch")))).toEqual(["birch", "Goes to birch", "message|a"]);
    expect(await goes(sent("a", now - 9000, "Which logo?", own("birch")), { ...answer("a", now - 8000, "Looking."), is_final: false })).toEqual(["birch", "Goes to birch", "message|a"]);
    expect(await goes(sent("a", now - 9000, "Which logo?"))).toEqual([null, "", "posted|f"]);
    const both = ["birch", "hazel"].map((name) => sent(name === "birch" ? "a" : "a2", now - 9000, "@birch @hazel Which logo?", { ...own(name), group_id: "g" }));
    expect(await goes(...both), "asked of both").toEqual([null, "", "message|a"]);
    const { replyTo } = await import("./composer");
    call.mockClear();
    chat.threads.set("p", [sent("a", now - 9000, "Which logo?", own("birch")), answer("a", now - 8000, "This one."), post, ...elsewhere] as never);
    draw();
    replyTo(p as never, { id: "a", source: "message|a", from: "Owner", text: "Which logo?" });
    await flush();
    write("I meant the blue one.");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(sends().map((s) => [(s as { cook?: string }).cook, decodeReply(s.context)?.source]), "a Reply picked in the thread").toEqual([["birch", "message|a"]]);
    app.state.status.clear();
  });

  it("sends the answer to a question posted in an agent's thread to the Concierge, past another agent's newer one", async () => {
    const { chat, to } = await start();
    const now = Date.now();
    const own = (name: string) => ({ cook: name, label: name });
    app.state.status.set("p", { agents: ["birch", "hazel"].map((name) => ({ name, role: "eng", state: "idle", backend: "claude" })) });
    chat.threads.set("p", [
      sent("a", now - 9000, "Which logo?", own("birch")), answer("a", now - 8000, "This one."), sent("h", now - 7000, "Fix it", own("hazel")),
      { type: "posted", id: "f", at: now - 6000, file: "f.md", text: "<!-- yoke:needs-answer -->\nShip it?", answers: "a" },
      answer("h", now - 5000, "Which branch?"),
    ] as never);
    await to("a");
    write("yes");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    app.state.status.clear();
    expect(sends()).toHaveLength(1);
    expect(decodeReply(sends()[0].context)).toMatchObject({ source: "posted|f" });
    expect((sends()[0] as { cook?: string }).cook ?? null).toBeNull();
  });

  it("never makes a post the target in a channel the Concierge isn't in", async () => {
    const view = { channels: [{ id: "general", name: "General", at: 0 }, { id: "bugs", name: "Bugs", at: 1, agents: ["hazel", "birch"] }], placed: { a: "bugs", f: "bugs" } };
    const usual = call.getMockImplementation()!;
    call.mockImplementation(async (cmd, a) => cmd === "channels_list" ? view : usual(cmd, a));
    const { chat, to } = await start();
    await flush();
    call.mockImplementation(usual);
    const { choose } = await import("./channelsPanel");
    const { threadReply } = await import("./chatView");
    chat.threads.set("p", [
      sent("a", 1, "Which logo?", { cook: "birch", label: "birch" }), answer("a", 2, "This one."),
      { type: "posted", id: "f", at: 6, file: "f.md", text: "<!-- yoke:needs-answer -->\nShip it?", answers: "a" },
    ] as never);
    choose("p", "bugs");
    expect(threadReply(p as never, "a")!.source).toBe("reply|a|a.md");
    app.state.status.set("p", { agents: ["birch", "hazel"].map((name) => ({ name, role: "eng", state: "idle", backend: "claude" })) });
    await to("a");
    write("yes");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    app.state.status.clear();
    choose("p", "general");
    expect(sends().map((s) => (s as { cook?: string }).cook)).toEqual(["birch"]);
  });

  it("lists a thread by the post that asks in it, with who posted it and that it waits", async () => {
    await start();
    const { replaceThread } = await import("../chat");
    const { threadsView } = await import("./chatView");
    const now = Date.now();
    replaceThread("p", [
      sent("a", now - 9000, "Which logo?", { cook: "birch", label: "birch" }), answer("a", now - 8000, "This one."),
      { type: "posted", id: "f", at: now - 6000, file: "f.md", text: "<!-- yoke:needs-answer -->\nShip it?", answers: "a" },
    ] as never);
    const row = threadsView(p as never).querySelector<HTMLElement>('.threads-item[data-thread="a"]')!;
    expect(row.querySelector(".threads-last")!.textContent).toBe("AD: Ship it?");
    expect(row.textContent).toContain("2 replies");
    expect(row.querySelector(".thread-waiting")?.textContent).toBe("Needs your answer");
    expect([...row.querySelectorAll<HTMLElement>(".thread-faces > *")].map((f) => f.title || f.getAttribute("aria-label") || f.querySelector("[title]")?.getAttribute("title"))).toEqual(["birch", "AD"]);
  });

  it("names the Concierge on a post's face before the agents are read", async () => {
    const { chat, draw } = await start();
    chat.threads.set("p", [sent("a", 1, "Which logo?"), { type: "posted", id: "f", at: 6, file: "f.md", text: "It is live.", answers: "a" }] as never);
    draw();
    expect(document.querySelector(".thread .thread-faces")!.textContent).toBe("A");
  });

  describe("its secret link", () => {
    const link = () => document.querySelector<HTMLButtonElement>(".thread-panel .side-panel-head [aria-label='Secret link']");
    const quoting = (id: string) => ({ context: encodeReply({ id, source: `message|${id}`, from: "Owner", text: "x" }) });
    async function shared(own: unknown[] = events, may = true) {
      const { registerSecretItemPublisher } = await import("./secretLinkButton");
      const open = vi.fn();
      registerSecretItemPublisher({ canShare: () => may, open });
      const t = await start();
      t.chat.threads.set("p", own as never);
      await t.to("a");
      return { ...t, open };
    }

    it("shares every message in the thread, in order, and nothing else", async () => {
      const { open, draw } = await shared();
      const button = link()!;
      draw();
      expect(link(), "kept across redraws").toBe(button);
      button.click();
      const { text, ...target } = open.mock.calls[0][0] as { text: string };
      expect(target).toEqual({ project: "p", kind: "message", id: "thread-a", title: expect.stringMatching(/^Thread started by Owner, .*\d:\d\d/), author: "Owner" });
      const when = "[^*\\n]*\\d:\\d\\d[^\\n]*";
      const said = [`Which logo\\?`, `\\*\\*AD\\*\\* · ${when}\n\nThis one\\.\n\n\\[Image: Logo\\]`, `\\*\\*Owner\\*\\* · ${when}\n\nNice`, `\\*\\*AD\\*\\* · ${when}\n\nThanks\\.`];
      expect(text).toMatch(new RegExp(`^${said.join("\n\n---\n\n")}$`));
    });

    it("keeps the first message first, and what one leaves open away from the next", async () => {
      const { open } = await shared([
        sent("a", 50, "The question"), ...["Run:\n- this\n    ```\n    npm test", "```\nls\n``` x", "Done <!-- yoke:note", "The end"].map((text, i) => ({ ...answer("a", 2 + i, text), file: `a-${i}.md` })),
      ]);
      link()!.click();
      const { text } = open.mock.calls[0][0] as { text: string };
      expect(text).toMatch(/^The question\n\n---\n/);
      expect(text).toContain("npm test\n```\n\n---");
      expect(text, "closed already, as the page reads it").toContain("ls\n``` x\n\n---");
      expect(text).toMatch(/Done\n\n---\n\n[^\n]*\n\nThe end$/);
    });

    it("leaves out what only the host may see, and what answers it", async () => {
      const { open } = await shared([
        ...events,
        sent("i", 6, "<!-- yoke:imessage quoted Private: this names or quotes the owner's iMessage. -->\nPrivate words", quoting("a")), answer("i", 7, "Private answer"),
        sent("j", 8, "On the private one", quoting("i")), answer("j", 9, "More of it"),
        sent("k", 10, "For everyone", quoting("a")),
      ]);
      link()!.click();
      const { text } = open.mock.calls[0][0] as { text: string };
      expect(text).toContain("For everyone");
      expect(text).not.toMatch(/rivate|More of it/);
      for (const id of ["i", "i#0", "j", "j#0"]) expect(document.querySelector(`.thread-panel [data-msg="${id}"] .message-secret-link`), id).toBeNull();
      expect(document.querySelector('.thread-panel [data-msg="k"] .message-secret-link')).not.toBeNull();
    });

    it("isn't there for whoever can't share the project's messages", async () => {
      await shared(events, false);
      expect(document.querySelector(".thread-panel")).not.toBeNull();
      expect(link()).toBeNull();
    });

    it("isn't there for a thread that hangs from a private message", async () => {
      await shared([sent("a", 1, '<!-- yoke:imessage {"sent":"2026-12-22T10:00:00Z"} -->\nPrivate'), ...events.slice(1)]);
      expect(document.querySelector(".thread-panel")).not.toBeNull();
      expect(link()).toBeNull();
    });
  });

  it("keeps the messages it shows when a new one comes, so a picture isn't loaded again", async () => {
    const { chat, draw, to } = await start();
    await to("a");
    const picture = document.querySelector(".thread-panel [data-msg='a#0']");
    chat.threads.set("p", [...events, { ...answer("b", 6, "One more thing."), file: "b2.md" }] as never);
    draw();
    expect(inPanel()).toHaveLength(5);
    expect(document.querySelector(".thread-panel [data-msg='a#0']")).toBe(picture);
  });

  const channelKeys = () => [...document.querySelectorAll<HTMLElement>(".thread [data-msg]")].map((m) => m.dataset.msg);
  const links = () => [...document.querySelectorAll<HTMLElement>(".thread .replied-to-thread")];
  const also = () => document.querySelector<HTMLInputElement>(".also-channel input")!;

  it("shows a reply also sent to the channel there too, with a link that opens its thread at it", async () => {
    const { chat, draw, openThread } = await start();
    const mine = sent("b", 3, "Nice", { context: encodeReply({ id: "a", source: "reply|a|a.md", from: "AD", text: "This one.", channel: true }) });
    chat.threads.set("p", [events[0], events[1], mine, events[3], events[4], { type: "posted", id: "f", at: 6, file: "f.md", text: "It is live.", answers: "a", also_channel: true }] as never);
    draw();
    expect(channelKeys(), "its answers stay in the thread").toEqual(["a", "b", "z", "f#0"]);
    expect(links().map((l) => [l.textContent, (l.nextElementSibling as HTMLElement).dataset.msg])).toEqual([["Replied to a thread: Which logo?", "b"], ["Replied to a thread: Which logo?", "f#0"]]);
    expect(document.querySelectorAll(".thread .thread-bar"), "counted once, under the message the thread hangs from").toHaveLength(1);
    expect(document.querySelector(".thread .thread-bar")!.textContent).toContain("4 replies");
    const kept = document.querySelector('.thread [data-msg="b"]');
    draw();
    expect(document.querySelector('.thread [data-msg="b"]')).toBe(kept);
    links()[1].click();
    await flush();
    expect(openThread("p")).toMatchObject({ root: "a" });
    expect(inPanel()).toEqual(["a", "a#0", "b", "b#0", "f#0"]);
    expect(document.querySelector('.thread-panel [data-msg="f#0"]')!.classList).toContain("shown");
  });

  it("takes a link to a reply also sent to the channel to it there", async () => {
    const { chat, draw, openThread } = await start();
    chat.threads.set("p", [...events, { type: "posted", id: "f", at: 6, file: "f.md", text: "It is live.", answers: "a", also_channel: true }] as never);
    const { showInChat } = await import("./chatView");
    showInChat("p", "f");
    draw();
    expect(openThread("p")).toBeNull();
    expect(document.querySelector('.thread [data-msg="f#0"]')!.classList).toContain("shown");
  });

  it("takes a link to a reply also sent to the channel to it in its thread, where that is open over the channel", async () => {
    const { chat, draw, to, openThread } = await start();
    chat.threads.set("p", [...events, { type: "posted", id: "f", at: 6, file: "f.md", text: "It is live.", answers: "a", also_channel: true }] as never);
    await to("a");
    const { showInChat } = await import("./chatView");
    showInChat("p", "f");
    draw();
    expect(openThread("p")).toMatchObject({ root: "a" });
    await flush();
    expect(document.querySelector('.thread-panel [data-msg="f#0"]')!.classList).toContain("shown");
  });

  it("offers to also send to the channel only in a thread, for one reply at a time, each thread on its own", async () => {
    const { to } = await start();
    const offered = () => !document.querySelector<HTMLElement>(".also-channel")!.hidden;
    expect(offered(), "the channel's own box").toBe(false);
    await to("a");
    expect(document.querySelector(".also-channel")!.textContent).toBe("Also send to channel");
    expect([offered(), also().checked]).toEqual([true, false]);
    also().click();
    await to("z");
    expect([offered(), also().checked], "another thread").toEqual([true, false]);
    await to("a");
    expect(also().checked, "waits with the words there").toBe(true);
    write("For everyone.");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(also().checked, "one reply").toBe(false);
    write("Just here.");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(sends().map((s) => [s.text, decodeReply(s.context)?.channel])).toEqual([["For everyone.", true], ["Just here.", undefined]]);
  });

  it("keeps the choice with the words of a reply that didn't go, and one made since for the next", async () => {
    const { to } = await start();
    await to("a");
    let settle!: (ok: boolean) => void;
    const was = call.getMockImplementation()!;
    const held = () => call.mockImplementation(async (cmd, a) => {
      if (cmd !== "chat_send") return was(cmd, a);
      if (!await new Promise<boolean>((done) => { settle = done; })) throw new Error("no");
      return { type: "sent", id: "n", at: Date.now(), text: a!.text, context: a!.context, to: "p", label: "AD" };
    });
    const press = async (words: string) => {
      held();
      write(words);
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await flush();
    };
    also().click();
    await press("For everyone.");
    settle(false);
    await flush();
    expect([box().value, also().checked]).toEqual(["For everyone.", true]);
    also().click();
    await press("Just here.");
    also().click();
    settle(true);
    await flush();
    expect(also().checked, "picked for the next reply").toBe(true);
    call.mockImplementation(was);
  });

  it("can't be picked while the box still belongs to the thread before", async () => {
    const { to } = await start();
    await to("a");
    let settle!: () => void;
    const was = call.getMockImplementation()!;
    call.mockImplementation(async (cmd, a) => {
      if (cmd === "chat_send") await new Promise<void>((done) => { settle = done; });
      return was(cmd, a);
    });
    try {
      write("On its way.");
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await flush();
      await to("z");
      await vi.waitFor(() => expect(document.querySelector(".thread-panel .composer-wrap")!.textContent).toContain("Sending your last message…"));
      expect(also().disabled).toBe(true);
      settle();
      await vi.waitFor(() => expect(also().disabled).toBe(false));
    } finally {
      call.mockImplementation(was);
    }
  });

  it("isn't offered in a project on the server, where a reply is in the channel already", async () => {
    Object.assign(app.state, { role: "guest", joined: { room: "p", name: "Sam", access: "member", connected: true, host_online: true, admitted: true, outbox: [], problem: null, removed: false, omitted_beads: 0, server: { requests: {}, mine: false, people: [] } } });
    try {
      const { to } = await start();
      await to("a");
      expect(document.querySelector<HTMLElement>(".also-channel")!.hidden).toBe(true);
    } finally {
      Object.assign(app.state, { role: "host", joined: undefined });
    }
  });

  it("isn't offered to the host of a project that moved to its server, and is where it hasn't", async () => {
    const usual = call.getMockImplementation()!;
    for (const moved of [true, false]) {
      vi.resetModules();
      call.mockImplementation(async (cmd, a) => cmd === "channels_list" ? { channels: [{ id: "general", name: "General", agents: null, people: null, by: "Yoke", at: 0 }], placed: {}, moved } : usual(cmd, a));
      try {
        const { to } = await start();
        await flush();
        await to("a");
        expect(document.querySelector<HTMLElement>(".also-channel")!.hidden, `moved: ${moved}`).toBe(moved);
      } finally {
        call.mockImplementation(usual);
      }
    }
  });

  it("goes with the reply it was picked for, where one pressed after it waited and the first didn't go", async () => {
    const { draw, to } = await start();
    const { parkComposer, unparkComposer } = await import("./composer");
    await to("a");
    const ends: ((ok: boolean) => void)[] = [];
    const usual = call.getMockImplementation()!;
    call.mockImplementation(async (cmd, a) => {
      if (cmd === "chat_send" && !await new Promise<boolean>((done) => ends.push(done))) throw new Error("no");
      return usual(cmd, a);
    });
    try {
      const press = async (words: string) => {
        write(words);
        document.querySelector<HTMLButtonElement>(".thread-panel .vc-send")!.click();
        await flush();
      };
      also().click();
      await press("For everyone.");
      const by = {};
      await parkComposer(by);
      await unparkComposer(by, async () => {});
      draw();
      await flush();
      await press("Just here.");
      ends[0](false);
      await flush();
      await flush();
      ends[1]?.(true);
      await flush();
      const went = sends().map((s) => [s.text, decodeReply(s.context)?.channel]);
      expect(went[0]).toEqual(["For everyone.", true]);
      expect(went.slice(1)).not.toContainEqual(["Just here.", true]);
      expect(box().value).toContain("For everyone.");
      expect(also().checked).toBe(true);
    } finally {
      call.mockImplementation(usual);
    }
  });

  it("names the thread in words where its first message is a picture, a link or an agent's post", async () => {
    const { chat, draw } = await start();
    for (const [text, words] of [
      [`![Screen](${png})`, "[Image: Screen]"],
      ["See [the plan](docs/plan.md)", "See the plan"],
      ["**birch:**\n\nIt is live.", "birch: It is live."],
      ["```\n```", ""],
      ["---", ""],
    ]) {
      chat.threads.set("p", [{ type: "posted", id: "r", at: 1, file: "r.md", text }, { type: "posted", id: "f", at: 6, file: "f.md", text: "More.", answers: "r", also_channel: true }] as never);
      draw();
      expect(links().map((l) => l.textContent)).toEqual([words ? `Replied to a thread: ${words}` : "Replied to a thread"]);
    }
  });

  it("keeps the first message, which says an answer is owed, where what asks is under a reply also sent to the channel", async () => {
    const { draw } = await start();
    const { replaceThread } = await import("../chat");
    const mine = sent("b", 3, "Nice", { context: encodeReply({ id: "a", source: "reply|a|a.md", from: "AD", text: "This one.", channel: true }) });
    const later = Array.from({ length: 60 }, (_, i) => ({ type: "posted", id: `k${i}`, at: 10 + i, file: `k${i}.md`, text: `Post ${i}` }));
    replaceThread("p", [events[0], events[1], mine, answer("b", 4, "<!-- yoke:needs-answer -->\nWhich blue?"), ...later] as never);
    draw();
    expect(channelKeys().slice(0, 2)).toEqual(["a", "b"]);
    expect(document.querySelector(".thread .thread-bar")!.textContent).toContain("Needs your answer");
  });

  it("says in the channel too that a reply also sent there was cancelled, or its question settled, once under its link", async () => {
    const { chat, draw } = await start();
    const mine = sent("b", 3, "Nice", { context: encodeReply({ id: "a", source: "reply|a|a.md", from: "AD", text: "This one.", channel: true }) });
    const asks = { type: "posted", id: "f", at: 6, file: "f.md", text: "<!-- yoke:needs-answer -->\nShip it?", answers: "a", also_channel: true };
    const settles = { type: "posted", id: "g", at: 7, file: "g.md", text: "<!-- yoke:resolved msg-f -->\nShipped." };
    const under = () => links().map((l) => {
      const [msg, note] = [l.nextElementSibling as HTMLElement, l.nextElementSibling!.nextElementSibling as HTMLElement | null];
      return [msg.dataset.msg, note?.matches(".working.note") ? note.textContent!.trim().split(" ").slice(0, 2).join(" ") : ""];
    });
    chat.threads.set("p", [events[0], events[1], mine, asks] as never);
    draw();
    expect(under()).toEqual([["b", ""], ["f#0", ""]]);
    chat.threads.set("p", [events[0], events[1], mine, { type: "cancelled", id: "b", at: 4 }, asks, settles] as never);
    draw();
    expect(under()).toEqual([["b", "Cancelled"], ["f#0", "Settled in"]]);
  });

  it("comes back unticked with an unticked reply that didn't go, whatever was picked since", async () => {
    const { to } = await start();
    await to("a");
    let fail!: () => void;
    const usual = call.getMockImplementation()!;
    call.mockImplementation((cmd, a) => cmd === "chat_send" ? new Promise((_, reject) => { fail = () => reject(new Error("no")); }) : usual(cmd, a));
    try {
      write("Just here.");
      document.querySelector<HTMLButtonElement>(".thread-panel .vc-send")!.click();
      await flush();
      also().click();
      fail();
      await flush();
      expect([box().value, also().checked]).toEqual(["Just here.", false]);
    } finally {
      call.mockImplementation(usual);
    }
  });

  it("comes back unticked with an unticked reply that waited while the chat moved, whatever was picked since", async () => {
    const usual = call.getMockImplementation()!;
    const channels = [{ id: "general", name: "General", at: 0 }, { id: "bugs", name: "Bugs", at: 1 }];
    let arrive!: () => void;
    call.mockImplementation(async (cmd, a) => {
      if (cmd === "channels_list") return { channels, placed: {} };
      if (cmd === "chat_send") await new Promise<void>((done) => { arrive = done; });
      return usual(cmd, a);
    });
    try {
      const { draw, to } = await start();
      const { parkComposer, unparkComposer } = await import("./composer");
      const { choose } = await import("./channelsPanel");
      await flush();
      await to("a");
      const press = async (words: string) => {
        write(words);
        document.querySelector<HTMLButtonElement>(".thread-panel .vc-send")!.click();
        await flush();
      };
      await press("On its way.");
      const by = {};
      await parkComposer(by);
      await unparkComposer(by, async () => {});
      draw();
      await flush();
      await press("Just here.");
      also().click();
      choose("p", "bugs");
      draw();
      arrive();
      await flush();
      choose("p", "general");
      await to("a");
      await vi.waitFor(() => expect(box().value).toBe("Just here."));
      expect(sends()).toHaveLength(1);
      expect(also().checked).toBe(false);
    } finally {
      call.mockImplementation(usual);
    }
  });

  it("holds its own words, apart from the channel's and another thread's", async () => {
    const { to } = await start();
    write("for the channel");
    await to("a");
    expect(document.querySelectorAll(".vc-text")).toHaveLength(1);
    expect(box().closest(".thread-panel")).not.toBeNull();
    expect(box().value).toBe("");
    write("for the logo");
    await to("z");
    expect(box().value).toBe("");
    await to(null);
    expect(box().value).toBe("for the channel");
    expect(box().closest(".thread-panel")).toBeNull();
    await to("a");
    expect(box().value).toBe("for the logo");
  });

  it("sends to whoever answered last, and leaves the channel's words alone", async () => {
    const { to } = await start();
    write("for the channel");
    await to("a");
    write("Make it blue");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(sends().map((s) => s.text)).toEqual(["Make it blue"]);
    expect(decodeReply(sends()[0].context)).toMatchObject({ id: "b", source: "reply|b|b.md" });
    expect(box().value).toBe("");
    await to(null);
    expect(box().value).toBe("for the channel");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(sends()[1].text).toBe("for the channel");
    expect(sends()[1].context ?? null).toBeNull();
  });

  it("takes words quoted from a message into its thread, after what was drafted there", async () => {
    const { to } = await start();
    const { replyQuoting } = await import("./composer");
    write("for the channel");
    await to("a");
    write("Before");
    await to(null);
    replyQuoting(p as never, "This one.", "b");
    app.render();
    await flush();
    expect(box().closest(".thread-panel")).not.toBeNull();
    expect(box().value).toBe("Before\n\n> This one.\n\n");
    replyQuoting(p as never, "Nice", "a");
    expect(box().value).toBe("Before\n\n> This one.\n\n> Nice\n\n");
    await to(null);
    expect(box().value).toBe("for the channel");
  });

  it("puts words that didn't go back in the channel's box from an open thread, never over what is drafted there or in the thread", async () => {
    const { to, openThread } = await start();
    const { editAgain } = await import("./composer");
    write("for the channel");
    await to("a");
    write("for the logo");
    expect(editAgain(p as never, "@finch look")).toBe("Send or clear what's in the channel's message box first, then press Edit.");
    expect(box().value).toBe("for the logo");
    await to(null);
    expect(box().value).toBe("for the channel");
    write("");
    await to("a");
    expect(editAgain(p as never, "@finch look")).toBeNull();
    app.render();
    await flush();
    expect(openThread("p")).toBeNull();
    expect(box().value).toBe("@finch look");
    await to("a");
    expect(box().value).toBe("for the logo");
  });

  it("doesn't put words that didn't go over a thread's while its reply is still going", async () => {
    const { to } = await start();
    const { editAgain } = await import("./composer");
    call.mockImplementation((cmd) => (cmd === "chat_send" ? new Promise(() => {}) : Promise.resolve(null)));
    await to("a");
    write("in the thread");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    write("next reply");
    expect(editAgain(p as never, "@finch look")).toBe("Your reply in the thread is still sending. Press Edit again once it has gone.");
    expect(box().value).toBe("next reply");
  });

  it("answers the first message where nothing has answered it", async () => {
    const { to } = await start();
    await to("z");
    write("Never mind");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(decodeReply(sends()[0].context)).toMatchObject({ id: "z", source: "message|z" });
  });

  it("gives its place to a side panel opened after it, and closes when its message goes", async () => {
    const { chat, draw, to, openThread, setBeside } = await start();
    await to("a");
    setBeside("memory|Memory");
    draw();
    expect(document.querySelector(".thread-panel")).toBeNull();
    expect(openThread("p")).toBeNull();
    await to("a");
    expect(document.querySelector(".thread-panel")).not.toBeNull();
    chat.threads.set("p", [events[4]] as never);
    draw();
    expect(document.querySelector(".thread-panel")).toBeNull();
    expect(openThread("p")).toBeNull();
  });

  it("answers one message picked in the open thread, and says to whom", async () => {
    const { chat, draw, to } = await start();
    const context = encodeReply({ id: "a", source: "reply|a|a.md", from: "AD", text: "This one." });
    chat.threads.set("p", [...events, sent("c", 6, "And you?", { cook: "vale", label: "vale", context }), answer("c", 7, "From another agent.")] as never);
    await to("a");
    expect(box().placeholder).toContain("Reply to vale…");
    document.querySelector<HTMLButtonElement>(".thread-panel [data-msg='a#0'] .message-reply")!.click();
    draw();
    await flush();
    expect(box().placeholder).toContain("Reply to AD…");
    write("Bigger");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(decodeReply(sends()[0].context)).toMatchObject({ id: "a", source: "reply|a|a.md" });
  });

  it("answers whichever message was picked last, and the newest again once that is taken back", async () => {
    const { draw, to } = await start();
    const pick = async (key: string) => {
      document.querySelector<HTMLButtonElement>(`.thread-panel [data-msg='${key}'] .message-reply`)!.click();
      draw();
      await flush();
    };
    await to("a");
    await pick("a#0");
    await pick("b");
    expect(document.querySelector(".thread-panel .composer-wrap")!.textContent).toContain("Nice");
    expect(box().placeholder).toMatch(/^Reply…/);
    document.querySelector<HTMLButtonElement>(".composer-wrap [aria-label='Cancel reply']")!.click();
    expect(box().placeholder).toMatch(/^Reply to AD…/);
  });

  it.each([[true, true], [false, true], [true, false], [false, false]])("finishes a thread's message where it was written, after another project was open (sent: %s, its box had settled: %s)", async (ok, settle) => {
    const { draw, to } = await start();
    const q = { ...p, id: "q", name: "Other" };
    app.state.projects.push(q);
    let done!: () => void;
    call.mockImplementation((cmd, a) => cmd !== "chat_send" ? Promise.resolve(null) : new Promise((resolve, reject) => {
      done = () => (ok ? resolve({ type: "sent", id: "n", at: Date.now(), text: a!.text, context: a!.context, to: "p", label: "AD" }) : reject(new Error("offline")));
    }));
    try {
      write("for the channel");
      await to("a");
      write("in the thread");
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await flush();
      const { dropThread } = await import("../threadOpen");
      dropThread();
      app.state.selected = "q";
      draw();
      if (settle) {
        await vi.waitFor(() => expect(box().placeholder).toContain("Message"));
        write("for the other project");
      }
      app.state.selected = "p";
      await to(null);
      // Long enough for the box to have moved, had it not waited.
      await new Promise((r) => setTimeout(r, 300));
      expect(box().value).not.toContain("other project");
      expect(document.querySelector(".composer-wrap")!.textContent).toContain("Sending your last message…");
      done();
      await flush();
      await vi.waitFor(() => expect(box().value).toBe("for the channel"));
      await to("a");
      expect(box().value).toBe(ok ? "" : "in the thread");
    } finally {
      app.state.selected = "p";
      app.state.projects.pop();
    }
  });

  it("gives a project opened, or the thread reopened, during that wait its box at once", async () => {
    const { draw, to } = await start();
    app.state.projects.push({ ...p, id: "q", name: "Other" });
    call.mockImplementation((cmd) => (cmd === "chat_send" ? new Promise(() => {}) : Promise.resolve(null)));
    const waits = () => vi.waitFor(() => expect(document.querySelector(".composer-wrap")!.textContent).toContain("Sending your last message…"));
    const free = () => vi.waitFor(() => expect(box().getAttribute("contenteditable")).not.toBe("false"));
    try {
      await to("a");
      write("in the thread");
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await flush();
      write("next reply");
      await to(null);
      await waits();
      await to("a");
      await free();
      expect(box().value).toBe("next reply");
      await to(null);
      await waits();
      app.state.selected = "q";
      draw();
      await free();
      expect(box().value).toBe("");
      expect(box().placeholder).toMatch(/^Message/);
    } finally {
      app.state.selected = "p";
      app.state.projects.pop();
    }
  });

  it("comes back from being lent out to the thread a message is still being sent from", async () => {
    const { draw, to } = await start();
    const { parkComposer, unparkComposer } = await import("./composer");
    let fail!: () => void;
    call.mockImplementation((cmd) => (cmd === "chat_send" ? new Promise((_, reject) => { fail = () => reject(new Error("offline")); }) : Promise.resolve(null)));
    write("for the channel");
    await to("a");
    write("in the thread");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    const by = {};
    await parkComposer(by);
    await to(null);
    await unparkComposer(by, async () => {});
    draw();
    await flush();
    fail();
    await vi.waitFor(() => expect(box().value).toBe("for the channel"));
    await to("a");
    expect(box().value).toBe("in the thread");
  });

  it("writes a changed decision in the thread of the message it is about", async () => {
    const { to } = await start();
    const { writeDecisionChange } = await import("./composer");
    await to("a");
    write("for the logo");
    writeDecisionChange(p as never, "z#0", "Ship it");
    app.render();
    await flush();
    expect(box().value).toBe("Change the decision in msg-z#0: Ship it\nMy choice: ");
    await to("a");
    expect(box().value).toBe("for the logo");
  });

  it("attaches to the message box a file was asked for in, wherever the person is by then", async () => {
    const { to } = await start();
    const { attachPngFiles } = await import("./attachments");
    const chips = () => [...document.querySelectorAll(".attach-name")].map((c) => c.textContent);
    call.mockImplementation(async (cmd) => (cmd === "drawing_save" ? "/tmp/a.png" : cmd === "chat_attach" ? { path: "/tmp/a.png", name: "a.png" } : null));
    await to("a");
    const png = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "logo.png");
    const attaching = attachPngFiles(p as never, [png]);
    await to(null);
    await attaching;
    await flush();
    expect(chips()).toEqual([]);
    // Kept with the channel it was asked for in, for when the box is back there.
    const { channelsWritten } = await import("./channelsPanel");
    expect(channelsWritten("p\0a")).toEqual(["general"]);
    await to("a");
    expect(chips()).toEqual(["logo.png"]);
  });

  it("opens an attached sketch again in the message box it was in, wherever the person is by then", async () => {
    const { to } = await start();
    const { attachPngFiles, editSketch, messageFor, useCanvasAdapter } = await import("./attachments");
    (await import("../stopSignal")).observeStop(false);
    const scene = JSON.stringify({ type: "excalidraw", elements: [{ id: "stroke" }], files: {} });
    useCanvasAdapter(async () => ({ mount: () => ({ destroy: vi.fn(), toScene: () => scene, toPng: async () => new Blob(["picture"]) }), preview: async () => new Blob(["picture"]) }) as never);
    const [first, second] = ["01JF0000000000000000000001", "01JF0000000000000000000002"];
    const saves = [first, second];
    let opened: (scene: string) => void = () => {};
    call.mockImplementation(async (cmd, a) => {
      if (cmd === "drawing_save") return `/store/sketches/Sketch-${saves.shift()}.png`;
      if (cmd === "sketch_scene") return new Promise((done) => (opened = done));
      if (cmd === "chat_attach") return { path: a!.path, name: String(a!.path).split("/").pop() };
      return null;
    });
    await to("a");
    await attachPngFiles(p as never, [new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "logo.png")]);
    const editing = editSketch(p as never, first, "Sketch feedback");
    await to(null);
    opened(scene);
    await editing;
    await flush();
    expect(document.querySelector(".inline-sketch")).toBeNull();
    await to("a");
    document.querySelector<HTMLButtonElement>(".inline-sketch .primary")!.click();
    await flush();
    expect(messageFor("p", "").sent.map((f) => f.path)).toEqual([`/store/sketches/Sketch-${second}.png`, `/store/sketches/Sketch-${second}.excalidraw`]);
  });

  it("brings the sketch under way to the message box it is asked for in", async () => {
    const { to } = await start();
    const { draw, useCanvasAdapter } = await import("./attachments");
    const scene = JSON.stringify({ type: "excalidraw", elements: [{ id: "stroke" }], files: {} });
    let change: (value: { text: string; empty: boolean }) => void = () => {};
    useCanvasAdapter(async () => ({ mount: (_h: unknown, _s: unknown, on: typeof change) => ((change = on), { destroy: vi.fn(), toScene: () => scene, toPng: async () => new Blob(["picture"]) }), preview: async () => new Blob(["picture"]) }) as never);
    await draw(p as never);
    await flush();
    change({ text: scene, empty: false });
    await to("a");
    expect(document.querySelector(".inline-sketch")).toBeNull();
    await draw(p as never);
    app.render();
    await flush();
    expect(document.querySelector(".inline-sketch")).not.toBeNull();
    await to(null);
    expect(document.querySelector(".inline-sketch")).toBeNull();
  });

  it("leaves a sketch started elsewhere while an attached one was opening where it is", async () => {
    const { to } = await start();
    const { draw, editSketch, useCanvasAdapter } = await import("./attachments");
    const scene = (id: string) => JSON.stringify({ type: "excalidraw", elements: [{ id }], files: {} });
    let change: (value: { text: string; empty: boolean }) => void = () => {};
    useCanvasAdapter(async () => ({ mount: (_h: unknown, _s: unknown, on: typeof change) => ((change = on), { destroy: vi.fn(), toScene: () => scene("new"), toPng: async () => new Blob(["picture"]) }), preview: async () => new Blob(["picture"]) }) as never);
    let opened: (scene: string) => void = () => {};
    call.mockImplementation(async (cmd) => (cmd === "sketch_scene" ? new Promise((done) => (opened = done)) : null));
    await to("a");
    const editing = editSketch(p as never, "01JF0000000000000000000001", "Sketch feedback");
    await to(null);
    await draw(p as never);
    await flush();
    change({ text: scene("new"), empty: false });
    opened(scene("old"));
    await editing;
    app.render();
    await flush();
    expect(document.querySelector(".inline-sketch")).not.toBeNull();
    expect(document.querySelector(".attach-note")).toBeNull();
    await to("a");
    expect(document.querySelector(".inline-sketch")).toBeNull();
    expect(document.querySelector(".attach-note")!.textContent).toBe("Attach the sketch you started first, or clear it and its note, then edit this one.");
  });

  it("keeps in its thread why an attached sketch can't be opened", async () => {
    const { to } = await start();
    const { editSketch } = await import("./attachments");
    let fail: (why: unknown) => void = () => {};
    call.mockImplementation(async (cmd) => (cmd === "sketch_scene" ? new Promise((_, no) => (fail = no)) : null));
    await to("a");
    const editing = editSketch(p as never, "01JF0000000000000000000001", "Sketch feedback");
    await to(null);
    fail({ kind: "invalid", message: "its drawing isn't on this Mac." });
    await editing;
    await flush();
    expect(document.querySelector(".attach-note")).toBeNull();
    await to("a");
    expect(document.querySelector(".attach-note")!.textContent).toContain("Couldn't open that sketch: its drawing isn't on this Mac.");
  });

  it("keeps an attachment's error in its thread while the channel is drawn", async () => {
    const { draw, to } = await start();
    const { attachPngFiles } = await import("./attachments");
    const { dropComposers } = await import("./composer");
    await to("a");
    await attachPngFiles(p as never, [new File(["words"], "a.png")]);
    await to(null);
    expect(document.querySelector(".attach-note")).toBeNull();
    dropComposers(new Set(["p"]));
    draw();
    await to("a");
    expect(document.querySelector(".attach-note")!.textContent).toContain("isn't a readable PNG");
  });

  it("shows your own picture on the closed thread's line, and names each agent rather than what runs it", async () => {
    const signin = await import("../signin");
    const me = vi.spyOn(signin, "signedInPerson").mockReturnValue({ user_id: "u1", name: "Ana Lee" } as never);
    let photo: string | null = "data:me";
    call.mockImplementation(async (cmd) => (cmd === "auth_photo" ? photo : null));
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous", state: "idle", backend: "claude" }, { name: "researcher-1", role: "eng", state: "idle", backend: "codex" }, { name: "w-2", role: "eng", state: "idle", backend: "claude" }] });
    const faces = () => [...document.querySelectorAll<HTMLElement>(".thread .thread-bar[data-thread='a'] .thread-faces > *")];
    const you = () => faces().find((f) => f.classList.contains("member-avatar"))!;
    const context = encodeReply({ id: "b", source: "message|b", from: "You", text: "Nice" });
    const more = [sent("r", 6, "And the font?", { cook: "researcher-1", label: "researcher-1", context }), answer("r", 7, "Inter."),
      // Renamed in Yoke; one that answered in another's place; and one no longer on the roster.
      sent("s", 8, "And the color?", { cook: "w-2", label: "Scout", context }), answer("s", 9, "Green."),
      sent("t", 10, "Sure?", { cook: "w-2", label: "Scout", context }), { ...answer("t", 11, "Yes."), from: "gone-3" }];
    const open = async () => {
      const { chat, draw } = await start();
      chat.threads.set("p", [...events, ...more] as never);
      draw();
    };
    try {
      await open();
      await vi.waitFor(() => expect(you().querySelector("img")?.getAttribute("src")).toBe("data:me"));
      expect(you().title).toBe("Ana Lee");
      // As their messages are headed: the Concierge by its name in the project, another agent by its own.
      const said = (attr: string) => faces().filter((f) => f.classList.contains("thread-agent"))
        .map((f) => [f, ...f.querySelectorAll("*")].map((e) => e.getAttribute(attr)).filter(Boolean));
      expect(said("title")).toEqual([["AD"], ["researcher-1"], ["Scout"]]);
      expect(said("aria-label")).toEqual([["AD"], ["researcher-1"], ["Scout"]]);
      const gone = faces().at(-1)!;
      expect([gone.className, gone.title, gone.getAttribute("aria-label")]).toEqual(["member-avatar", "gone-3", "gone-3"]);

      // Without a picture, the letters.
      vi.resetModules();
      document.body.replaceChildren();
      vi.spyOn(await import("../signin"), "signedInPerson").mockReturnValue({ user_id: "u1", name: "Ana Lee" } as never);
      photo = null;
      call.mockClear();
      await open();
      await vi.waitFor(() => expect(call.mock.calls.some(([cmd]) => cmd === "auth_photo")).toBe(true));
      await flush();
      expect(you().querySelector("img")).toBeNull();
      expect(you().textContent).toBe("AL");
    } finally {
      me.mockRestore();
      app.state.status.clear();
    }
  });

  it("says on the closed thread's line that a reply is going, or got no answer", async () => {
    const { chat, to } = await start();
    const bar = () => document.querySelector<HTMLElement>(".thread .thread-bar[data-thread='a']")!.textContent;
    expect(bar()).not.toContain("No answer");
    const context = encodeReply({ id: "a", source: "message|a", from: "You", text: "Which logo?" });
    chat.sending.set("p", [{ id: "s", at: 9, text: "Hello?", context, channel: "general" }] as never);
    await to(null);
    await vi.waitFor(() => expect(bar()).toContain("Sending…"));
    chat.sending.clear();
    chat.threads.set("p", [...events, sent("c", 7, "Hello?", { context })] as never);
    await to(null);
    await vi.waitFor(() => expect(bar()).toContain("No answer yet"));
  });

  it("shows a joined person that their first reply in a thread didn't go", async () => {
    const context = encodeReply({ id: "z", source: "message|z", from: "Owner", text: "Something else" });
    Object.assign(app.state, { role: "guest", joined: [{ room: "elsewhere", outbox: [] }, { room: "p", member: "g1", name: "Sam", access: "member", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0,
      outbox: [{ id: "o", at: 9, text: "Hi", context, ack: { status: "refused", message: "No" } }] }] });
    try {
      await start();
      const bar = document.querySelector<HTMLElement>(".thread .thread-bar[data-thread='z']")!;
      expect(bar.textContent).toContain("Not sent");
      expect(document.querySelector(".thread .msg.pending")).toBeNull();
      bar.click();
      await flush();
      expect(document.querySelector(".thread-panel .msg.pending")!.textContent).toContain("Hi");
    } finally {
      Object.assign(app.state, { role: "host", joined: [] });
    }
  });

  it("stays on its newest message as the message box takes room, unless the reader is further up or scrolling", async () => {
    const watched = new Map<Element, () => void>();
    const real = globalThis.ResizeObserver;
    vi.stubGlobal("ResizeObserver", class { constructor(private cb: () => void) {} observe(el: Element) { watched.set(el, this.cb); } disconnect() {} });
    try {
      const { to } = await start();
      await to("a");
      const list = document.querySelector<HTMLElement>(".thread-list")!;
      let view = 500;
      Object.defineProperty(list, "scrollHeight", { get: () => 2000 });
      Object.defineProperty(list, "clientHeight", { get: () => view });
      const sized = (height: number) => { view = height; watched.get(list)!(); };
      list.scrollTop = 1500;
      sized(500);
      sized(479);
      expect(list.scrollTop).toBe(1521);
      // Their scroll has begun, and hasn't moved the list yet.
      list.dispatchEvent(new Event("wheel"));
      sized(458);
      expect(list.scrollTop).toBe(1521);
      // Nothing more comes of it: the list follows after all.
      await vi.waitFor(() => expect(list.scrollTop).toBe(1542), 2000);
      list.scrollTop = 900;
      sized(437);
      expect(list.scrollTop).toBe(900);
    } finally {
      vi.stubGlobal("ResizeObserver", real);
    }
  });

  it("counts as hiding the replies of a thread until it is open, and never the channel's own messages", async () => {
    const attention = await import("../attention");
    const from = vi.spyOn(attention, "channelsFrom");
    const { to } = await start();
    const { folded } = from.mock.calls.at(-1)![0];
    // An answer, a reply, its answer; then what the channel itself shows, and a message that isn't here.
    const each = () => ([["a", true], ["b", false], ["b", true], ["a", false], ["z", false], ["gone", false]] as const).map(([id, answer]) => folded!("p")(id, answer));
    expect(each()).toEqual([true, true, true, false, false, false]);
    await to("a");
    expect(each()).toEqual([false, false, false, false, false, false]);
    await to("z");
    expect(each()).toEqual([true, true, true, false, false, false]);
  });
});
