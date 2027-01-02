// @vitest-environment happy-dom
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { TextBox } from "../voice/textBox";
import { encodeReply, decodeReply } from "../replyLogic";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
let next = 0;
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> =>
  cmd === "chat_send" ? { type: "sent", id: `new${next++}`, at: Date.now(), text: a!.text, context: a!.context, to: "p", label: "AD" } : null);
const firstAnswers = call.getMockImplementation()!;
const app = {
  call, render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), setMode: vi.fn(), initBeads: vi.fn(), showNotice: vi.fn(), inboxShown: () => true, statusWriter: vi.fn(), selectedProject: () => p,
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
  const { keepingFocus } = await import("../dom");
  chat.threads.set("p", events as never);
  let beside = "";
  // As the app draws: a first read can answer at any time and ask for a redraw, which takes the focus off the page.
  const draw = () => keepingFocus(() => {
    const on = app.state.projects.find((x) => x.id === app.state.selected)! as never;
    const main = chatView(on);
    const panel = threadPanel(on, beside);
    document.body.replaceChildren(...[main, panel].filter((x) => x !== null));
  });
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
  // The first load reads and transforms every module: done here, it isn't counted in the first test's time.
  beforeAll(async () => { await start(); }, 60_000);
  beforeEach(() => {
    vi.resetModules();
    // Its first answers too, which some tests replace and others build on.
    call.mockReset().mockImplementation(firstAnswers);
    document.body.replaceChildren();
  });

  it("puts the keyboard in the thread of a message asked for that way, once", async () => {
    await start();
    const { showInChat } = await import("./chatView");
    showInChat("p", "a", undefined, true, true);
    app.render();
    await flush();
    expect(document.activeElement).toBe(document.querySelector(".thread-panel .thread-list"));
    box().focus();
    app.render();
    await flush();
    expect(document.activeElement).not.toBe(document.querySelector(".thread-panel .thread-list"));
  });

  it("keeps the open thread a task links to in front of the panel that comes back as the task closes", async () => {
    const { to, setBeside } = await start();
    await to("a");
    const { showInChat } = await import("./chatView");
    setBeside("settings|Channel Settings");
    showInChat("p", "a", undefined, true, true);
    app.render();
    await flush();
    expect(document.activeElement).toBe(document.querySelector(".thread-panel .thread-list"));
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
    const title = () => document.querySelector(".thread-panel .thread-name h3")!;
    expect([title().textContent, title().hasAttribute("data-host-only")]).toEqual(["Book the clinic", true]);
    expect(document.querySelector(".thread-panel")!.textContent).not.toContain("yoke:imessage");
    await to("a");
    expect(inPanel()).toEqual(["a", "a#0", "b", "b#0"]);
    expect(marked()).toEqual([]);
    expect(title().hasAttribute("data-host-only")).toBe(false);
  });

  it("pins a thread's first message, listed below Threads until unpinned, deleted or its channel is unread", async () => {
    const saved = new Map<string, string>();
    const usual = globalThis.localStorage;
    vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
    onTestFinished(() => void vi.stubGlobal("localStorage", usual));
    let read = (_: unknown) => {};
    call.mockImplementation((async (cmd: string) => (cmd === "channels_list" ? new Promise((done) => { read = done; }) : null)) as never);
    saved.set("yoke.threads-pinned.p", '["b2"]');
    const { chat, draw, to, openThread } = await start();
    const bug = [sent("b2", 6, "Fix the footer"), { type: "posted", id: "f", at: 7, file: "f.md", text: "Ship **it**?" }];
    chat.threads.set("p", [...events, ...bug] as never);
    draw();
    const rows = () => [...document.querySelectorAll<HTMLElement>(".pin-list .pin-row")];
    const words = () => rows().map((r) => r.title);
    expect(words(), "channels not read yet").toEqual([]);
    read({ channels: [{ id: "general", name: "General", at: 0 }, { id: "bugs", name: "Bugs", at: 1 }], placed: { b2: "bugs" } });
    await flush();
    expect(words()).toEqual(["Fix the footer\n#Bugs"]);
    await to("f");
    const pin = () => document.querySelector<HTMLButtonElement>(".thread-panel .thread-pin")!;
    expect([pin().getAttribute("aria-label"), pin().getAttribute("aria-pressed")]).toEqual(["Pin message", "false"]);
    pin().click();
    expect(words()).toEqual(["Ship it?\n#General", "Fix the footer\n#Bugs"]);
    expect([pin().getAttribute("aria-pressed"), rows()[0].getAttribute("aria-current")]).toEqual(["true", "true"]);
    pin().click();
    expect(words()).toEqual(["Fix the footer\n#Bugs"]);
    rows()[0].click();
    expect(openThread("p")).toMatchObject({ root: "b2" });
    expect(document.querySelector(".thread-panel .side-panel-kicker")!.textContent).toBe("Bugs");
    document.querySelector<HTMLElement>(".thread-panel .side-panel-close")!.click();
    expect(document.activeElement, "with no reply, it has no line to go back to").toBe(rows()[0]);
    const named = { ...answer("b2", 8, "Done.\n\n<!-- yoke:thread-name Footer links -->"), file: "b2.md" };
    chat.threads.set("p", [...events, ...bug, named] as never);
    draw();
    expect(words(), "a thread's name, though its channel isn't the one on screen").toEqual(["Footer links\n#Bugs"]);
    chat.threads.set("p", [...events, ...bug, { type: "cancelled", id: "b2", at: 8, deleted: true }] as never);
    draw();
    expect(document.querySelector(".pin-list")).toBeNull();
  });

  it("marks a row of the threads list that shows what only the host sees", async () => {
    const { chat } = await start();
    const { threadsView } = await import("./chatView");
    const { listThreads, pickThreads } = await import("../threadOpen");
    pickThreads({ all: true });
    chat.threads.set("p", [
      sent("i", 1, '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook the clinic'), answer("i", 2, "Booked."),
      ...events,
    ] as never);
    listThreads("p");
    const rows = [...threadsView(p as never).querySelectorAll<HTMLElement>(".threads-item")];
    expect(rows.map((r) => [r.dataset.thread, r.hasAttribute("data-host-only")])).toEqual([["a", false], ["i", true]]);
    expect(rows[1].querySelector(".threads-about")!.textContent).toBe("Book the clinic");
  });

  it("says Done in the threads list for an answer that is only STATUS: DONE", async () => {
    const { chat } = await start();
    const { threadsView } = await import("./chatView");
    const { listThreads, pickThreads } = await import("../threadOpen");
    pickThreads({ all: true });
    // A row shows a message's first line, so the status line shows there only when it is all there is.
    chat.threads.set("p", [sent("a", 1, "Ship the logo"), answer("a", 2, "STATUS: DONE")] as never);
    listThreads("p");
    expect(threadsView(p as never).querySelector(".threads-last")!.textContent).toBe("AD: Done.");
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

  it("shows a lead once and quotes it by its name, whatever its messages and answers were saved with", async () => {
    const { chat, draw, to } = await start();
    const { threadsView } = await import("./chatView");
    (await import("../threadOpen")).pickThreads({ all: true });
    const early = { label: "Yoke" };
    chat.threads.set("p", [
      sent("a", 1, "Which logo?", early), { ...answer("a", 2, "Asking."), file: "a.1.md", from: "Concierge" }, answer("a", 3, "This one."),
    ] as never);
    draw();
    expect(document.querySelectorAll(".thread-bar .thread-faces > *")).toHaveLength(1);
    expect(threadsView(p as never).querySelectorAll(".threads-item .thread-faces > *")).toHaveLength(1);
    await to("a");
    write("Make it blue");
    document.querySelector<HTMLButtonElement>(".thread-panel .vc-send")!.click();
    await flush();
    expect(decodeReply(sends()[0].context)).toMatchObject({ id: "a", source: "reply|a|a.md", from: "AD" });
  });

  it("tells apart the unnamed leads one message went to, signed or not, beside the thread and in the list", async () => {
    const { chat, draw } = await start();
    const { threadsView } = await import("./chatView");
    (await import("../threadOpen")).pickThreads({ all: true });
    const other = (id: string, name: string) => ({ ...p, id, name, chief: "" });
    app.state.projects = [p, other("birch", "Birch"), other("cedar", "Cedar")];
    try {
      const both = { group_id: "g" };
      chat.threads.set("p", [
        sent("a", 1, "Ready?", { ...both, to: "birch", label: "Birch" }), sent("c", 1, "Ready?", { ...both, to: "cedar", label: "Cedar" }),
        answer("a", 2, "Yes."), { ...answer("c", 3, "Not yet."), from: "Concierge" },
      ] as never);
      draw();
      const faces = (el: ParentNode) => [...el.querySelectorAll<HTMLElement>(".thread-faces > *")].map((x) => [x.title, x.textContent]);
      const want = [["Concierge (Birch)", "CB"], ["Concierge (Cedar)", "CC"]];
      expect(faces(document.querySelector(".thread-bar")!)).toEqual(want);
      const list = threadsView(p as never);
      expect(faces(list.querySelector(".threads-item")!)).toEqual(want);
      expect(list.querySelector(".threads-last")!.textContent).toBe("Concierge (Cedar): Not yet.");
      // A question is quoted ahead of the newest reply, under the name of the lead that asks it.
      (await import("../chat")).replaceThread("p", [
        sent("a", 1, "Ready?", { ...both, to: "birch", label: "Birch" }), sent("c", 1, "Ready?", { ...both, to: "cedar", label: "Cedar" }),
        answer("a", 2, "<!-- yoke:needs-answer -->\nShip it?"), answer("c", 3, "Not yet."),
      ] as never);
      expect(threadsView(p as never).querySelector(".threads-last")!.textContent).toBe("Concierge (Birch): Ship it?");
    } finally { app.state.projects = [p]; }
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

  it("judges a format in a thread by the agent the thread is with, before it has answered", async () => {
    const real = await vi.importActual<typeof import("../voice/composer")>("../voice/composer");
    let goesTo = (_: string): string => "unset";
    vi.doMock("../voice/composer", () => ({ ...real, createVoiceComposer: (o: Parameters<typeof real.createVoiceComposer>[0]) => {
      goesTo = o.goesTo ?? goesTo;
      return real.createVoiceComposer(o);
    } }));
    try {
      const { chat, to } = await start();
      const now = Date.now();
      const own = (name: string) => ({ cook: name, label: name });
      app.state.status.set("p", { agents: ["birch", "hazel"].map((name) => ({ name, role: "eng", state: "idle", backend: "claude" })) });
      // Hazel's question is the newest thing in the project, so a message in the channel would answer it.
      chat.threads.set("p", [sent("a", now - 9000, "Which logo?", own("birch")), sent("h", now - 7000, "Fix it", own("hazel")), answer("h", now - 5000, "Which branch?")] as never);
      await to("a");
      write("Use the blue one.");
      expect(document.querySelector(".composer-to")?.textContent).toBe("Goes to birch");
      expect(goesTo("Use the blue one.").split("\n").filter(Boolean)).toEqual(["birch"]);
    } finally {
      vi.doUnmock("../voice/composer");
    }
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

  it("answers the newest answer that shows, not one that only marks its message as room conversation", async () => {
    const { chat } = await start();
    const { threadReply } = await import("./chatView");
    chat.threads.set("p", [...events, sent("c", 7, "Lunch?", { cook: "birch", label: "birch", context: encodeReply({ id: "a", source: "reply|a|a.md", from: "AD", text: "This one." }) }), answer("c", 8, "<!-- yoke:room-conversation -->")] as never);
    expect(threadReply(p as never, "a")!.id).toBe("b");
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
    (await import("../threadOpen")).pickThreads({ all: true });
    const now = Date.now();
    replaceThread("p", [
      sent("a", now - 9000, "Which logo?", { cook: "birch", label: "birch" }), answer("a", now - 8000, "This one."),
      { type: "posted", id: "f", at: now - 6000, file: "f.md", text: "<!-- yoke:needs-answer -->\nShip it?", answers: "a" },
    ] as never);
    const row = threadsView(p as never).querySelector<HTMLElement>('.threads-item[data-thread="a"]')!;
    expect(row.querySelector(".threads-last")!.textContent).toBe("AD: Ship it?");
    expect(row.textContent).toContain("2 replies");
    expect(row.querySelector(".threads-needs-you")?.textContent).toBe("Needs you");
    expect([...row.querySelectorAll<HTMLElement>(".thread-faces > *")].map((f) => f.title || f.getAttribute("aria-label") || f.querySelector("[title]")?.getAttribute("title"))).toEqual(["birch", "AD"]);
  });

  it("lists the unread threads until All is picked, and drops one once it is opened, though it waits on the person", async () => {
    const { chat } = await start();
    const { threadsView } = await import("./chatView");
    const { listThreads, markThreadRead, setThread, threadUnread } = await import("../threadOpen");
    threadUnread("p", "a", 0);
    const later = Date.now() + 60_000;
    chat.threads.set("p", [sent("a", 1, "Read already"), answer("a", 2, "Yes."), sent("b", 3, "First"), answer("b", later, "Done."), sent("c", 4, "Second"), answer("c", later + 1, "Done too.")] as never);
    listThreads("p");
    // A press redraws the page, so each look draws the list again.
    const view = () => threadsView(p as never);
    const shown = () => [...view().querySelectorAll<HTMLElement>(".threads-item")].map((r) => r.dataset.thread);
    const press = (words: string) => [...view().querySelectorAll<HTMLButtonElement>(".threads-picks button")].find((b) => b.textContent === words)!.click();
    const pressed = () => [...view().querySelectorAll(".threads-picks [aria-pressed=true]")].map((b) => b.textContent);
    expect(shown()).toEqual(["c", "b"]);
    expect(pressed()).toEqual(["Unread", "Most recent"]);
    setThread("p", "c");
    expect(shown()).toEqual(["b"]);
    const owed = () => view().querySelector<HTMLButtonElement>(".threads-owed");
    expect(owed()).toBeNull();
    // One that waits on them drops out too once read, and a line says how many do.
    (await import("../chat")).replaceThread("p", [...chat.threads.get("p")!, { type: "posted", id: "q", at: later - 1, file: "q.md", text: "<!-- yoke:needs-answer -->\nWhich one?", answers: "a" }] as never);
    expect(shown(), "not read yet").toEqual(["b", "a"]);
    expect(owed()).toBeNull();
    setThread("p", "a");
    expect(shown(), "at once, while it is open").toEqual(["c", "b"]);
    markThreadRead("p", "a", later - 1);
    setThread("p", "c");
    expect(shown(), "and once another is").toEqual(["b"]);
    expect(owed()!.textContent).toBe("1 thread you've read needs you");
    owed()!.click();
    expect(pressed()).toEqual(["All", "Most recent"]);
    expect(owed(), "All lists it").toBeNull();
    expect(view().querySelector('.threads-item[data-thread="a"] .threads-needs-you')).not.toBeNull();
    press("Mentions first");
    expect(shown()).toEqual(["c", "b", "a"]);
    expect(pressed()).toEqual(["All", "Mentions first"]);
    press("Unread");
    chat.threads.set("p", [sent("a", 1, "Read already"), answer("a", 2, "Yes.")] as never);
    expect(shown()).toEqual([]);
    expect(view().querySelector(".threads-list .note")!.textContent).toBe("No unread threads. Pick All to see the rest.");
  });

  it("follows a thread between others, for that person alone, while they can see it", async () => {
    const kept = new Map<string, string>();
    const before = globalThis.localStorage;
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
    onTestFinished(() => { vi.stubGlobal("localStorage", before); });
    const { chat, draw, to } = await start();
    const { threadsView } = await import("./chatView");
    (await import("../threadOpen")).pickThreads({ all: true });
    const kim = { author: { role: "guest", id: "m9", name: "Kim" } };
    const others = [sent("k", 10, "Between others", kim), answer("k", 11, "Noted.")];
    const see = (...more: object[]) => { chat.threads.set("p", [...events, ...more] as never); draw(); };
    const listed = () => [...threadsView(p as never).querySelectorAll<HTMLElement>(".threads-item")].map((r) => [r.dataset.thread, r.classList.contains("unread")]);
    const follow = () => document.querySelector<HTMLButtonElement>(".thread-panel .thread-follow")!;
    see(...others);
    await to("a");
    expect(follow().hidden, "their own thread is in Threads already").toBe(true);
    await to("k");
    expect([follow().hidden, follow().textContent, follow().getAttribute("aria-pressed")]).toEqual([false, "Follow", "false"]);
    expect(listed()).toEqual([["a", false]]);
    follow().click();
    expect([follow().textContent, follow().getAttribute("aria-pressed")]).toEqual(["Following", "true"]);
    await to(null);
    expect(listed()).toEqual([["k", false], ["a", false]]);
    const reply = { ...answer("k", Date.now() + 60_000, "One more thing."), file: "k-2.md" };
    see(...others, reply);
    expect(listed()).toEqual([["k", true], ["a", false]]);
    // Reading it changes nothing else.
    await to("k");
    await to(null);
    expect(listed()).toEqual([["k", false], ["a", false]]);

    // Out of their sight it lists nothing; back in it, it is followed as before.
    see();
    expect(listed()).toEqual([["a", false]]);
    see(...others, reply);
    expect(listed()).toEqual([["k", false], ["a", false]]);

    // Who is signed in on this Mac makes no difference to its host, nor does not knowing.
    const signin = await import("../signin");
    const account = vi.spyOn(signin, "signedInPerson").mockReturnValue({ user_id: "user_dana", name: "Dana", email: "" } as never);
    draw();
    expect(listed()).toEqual([["k", false], ["a", false]]);
    account.mockRestore();

    // Someone else at the same Yoke follows nothing, and unfollows nothing of the first's.
    const host = chat.viewer;
    chat.viewer = { role: "guest", id: "m2", name: "Bo" };
    draw();
    expect(listed()).toEqual([]);
    await to("k");
    expect(follow().textContent).toBe("Follow");
    follow().click();
    follow().click();
    chat.viewer = host;
    await to(null);
    expect(listed()).toEqual([["k", false], ["a", false]]);

    // Once they wrote in it, unfollowing leaves it listed.
    see(...others, reply, sent("mine", 20, "Me too", { context: encodeReply({ id: "k", source: "message|k", from: "Kim", text: "Between others" }) }));
    await to("k");
    follow().click();
    expect(follow().hidden).toBe(true);
    await to(null);
    expect(listed().map(([id]) => id)).toEqual(["k", "a"]);
    see(...others, reply);
    expect(listed()).toEqual([["a", false]]);
  });

  it("says a thread needs you when the post it hangs from asks, though someone else replied", async () => {
    const usual = call.getMockImplementation()!;
    call.mockImplementation(async (cmd, a) => cmd === "host_name" ? "Dana" : usual(cmd, a));
    await start();
    await flush();
    call.mockImplementation(usual);
    const { replaceThread } = await import("../chat");
    const { threadsView } = await import("./chatView");
    (await import("../threadOpen")).pickThreads({ all: true });
    const now = Date.now();
    replaceThread("p", [
      sent("c", now - 9000, "Mine"), answer("c", now - 8000, "Done."),
      { type: "posted", id: "f", at: now - 6000, file: "f.md", text: "<!-- yoke:needs-answer -->\n@Dana ship it?" },
      sent("b", now - 5000, "I would.", { author: { role: "guest", id: "m1", name: "Bo" }, context: encodeReply({ id: "f", source: "posted|f", from: "AD", text: "@Dana ship it?" }) }),
    ] as never);
    const rows = [...threadsView(p as never).querySelectorAll<HTMLElement>(".threads-item")];
    expect(rows.map((r) => [r.dataset.thread, !!r.querySelector(".threads-needs-you")])).toEqual([["f", true], ["c", false]]);
  });

  it("opens a waiting thread at the message that asks, from its row and from the line in the channel", async () => {
    const { chat, draw, openThread } = await start();
    const { threadsView } = await import("./chatView");
    (await import("../threadOpen")).pickThreads({ all: true });
    const now = Date.now();
    chat.threads.set("p", [
      sent("a", now - 9000, "Which logo?"), answer("a", now - 8000, "<!-- yoke:needs-answer -->\nThe round one, or the square one?"),
      sent("b", now - 7000, "I like round.", { author: { role: "guest", id: "m1", name: "Bo" }, context: encodeReply({ id: "a", source: "reply|a|a.md", from: "AD", text: "Which?" }) }), answer("b", now - 6000, "Noted."),
    ] as never);
    const row = threadsView(p as never).querySelector<HTMLElement>(".threads-item")!;
    expect(row.querySelector(".threads-last")!.textContent).toBe("AD: The round one, or the square one?");
    app.render.mockImplementation(() => {});
    row.click();
    expect(openThread("p")).toMatchObject({ root: "a", show: "a#0" });
    (await import("../threadOpen")).dropThread();
    draw();
    document.querySelector<HTMLButtonElement>(".thread .thread-bar")!.click();
    expect(openThread("p")).toMatchObject({ root: "a", show: "a#0" });
  });

  it("opens what the task needs from Needs you, and stops saying it once the task needs nothing", async () => {
    const { chat } = await start();
    const { noteBeads, replaceThread } = await import("../chat");
    const { threadsView } = await import("./chatView");
    const { currentInbox } = await import("./inboxView");
    const { inboxCardOverlay } = await import("./inboxCard");
    (await import("../threadOpen")).pickThreads({ all: true });
    const bead = (labels: string[]) => ({ id: "yoke-k1", title: "Turn the key on", status: "open", issue_type: "task", labels, dependencies: [] }) as never;
    noteBeads("p", [bead(["needs-you"])]);
    const now = Date.now();
    replaceThread("p", [
      sent("a", now - 9000, "Is the key on?"), answer("a", now, "<!-- yoke:needs-answer -->\ntask-k1 needs you."),
      sent("b", now - 7000, "Thanks", { author: { role: "guest", id: "m1", name: "Bo" }, context: encodeReply({ id: "a", source: "reply|a|a.md", from: "AD", text: "x" }) }), answer("b", now - 6000, "Any time."),
    ] as never);
    const needs = () => threadsView(p as never).querySelector<HTMLButtonElement>(".threads-needs-you");
    expect(needs()!.closest(".threads-item")).toBeNull();
    const usual = call.getMockImplementation()!;
    call.mockImplementation(async (cmd, a) => cmd === "bead_show" ? { bead: bead(["needs-you"]), comments: [{ author: "AD", text: "Unblock:\nThe blocker: the key is off.\nProposed fix: turn it on.\nWhat you can do: press On in the console.", created_at: "2026-12-27T00:00:00Z" }] } : usual(cmd, a));
    const shown = vi.spyOn(app, "inboxShown").mockReturnValueOnce(false);
    needs()!.click();
    shown.mockRestore();
    await flush();
    call.mockImplementation(usual);
    expect(app.setMode).toHaveBeenCalledWith({ kind: "inbox" });
    expect(inboxCardOverlay()!.textContent).toContain("press On in the console");
    expect(currentInbox().answer.map((i) => i.key)).toEqual(["a"]);
    const { lightOf } = await import("../statusLights");
    expect(lightOf(p as never)?.why).toContain("question");

    // The next poll still finds it needing them, the ones after don't.
    noteBeads("p", [bead(["needs-you"])]);
    noteBeads("p", [bead([])]);
    expect(needs()?.tagName).toBe("SPAN");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 90_000);
    noteBeads("p", [bead([])]);
    clock.mockReturnValue(now + 180_000);
    expect(noteBeads("p", [bead([])])).toBe(true);
    expect(threadsView(p as never).querySelectorAll(".threads-item")).toHaveLength(1);
    expect(needs()).toBeNull();
    expect(currentInbox().answer).toEqual([]);
    expect(lightOf(p as never)?.why ?? "").not.toContain("question");
    // Asked again after that: a new question, which waits.
    replaceThread("p", [...chat.threads.get("p")!, { ...answer("b", now + 60_000, "<!-- yoke:needs-answer -->\ntask-k1 is done. Shall I ship it?"), file: "b2.md" }] as never);
    expect(needs()?.textContent).toBe("Needs you");
    clock.mockRestore();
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

  describe("its name", () => {
    const heading = () => document.querySelector(".thread-panel .thread-name h3")?.textContent;
    const pencil = () => document.querySelector<HTMLButtonElement>(".thread-panel [aria-label='Rename thread']")!;
    const input = () => document.querySelector<HTMLInputElement>(".thread-panel .thread-name input");
    const note = () => document.querySelector(".thread-panel .thread-name-note")!;
    const press = (key: string) => input()!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    const named = { ...answer("b", 6, "Fixed.\n\n<!-- yoke:thread-name Logo choice -->"), file: "b2.md" };
    /** The names the host's Mac keeps, as channels.rs answers. */
    function host() {
      const threads: Record<string, string> = {};
      const answers = call.getMockImplementation()!;
      call.mockImplementation(async (cmd, a) => {
        const view = () => ({ channels: [{ id: "general", name: "General", at: 0 }], placed: {}, threads: { ...threads } });
        if (cmd === "channels_list") return view();
        if (cmd !== "thread_rename") return answers(cmd, a);
        const { message, name } = a as { message: string; name: string };
        if (name === "refused") throw { kind: "invalid", message: "Not that one." };
        const before = threads[message] ?? null;
        if (name) threads[message] = name;
        else delete threads[message];
        return { view: view(), before };
      });
      return { threads, done: () => call.mockImplementation(answers) };
    }

    it.each([undefined, "Host logo name"])("shows the same name in the cross-channel list (override: %s)", async (override) => {
      const answers = call.getMockImplementation()!;
      call.mockImplementation(async (cmd, a) => cmd === "channels_list" ? {
        channels: [{ id: "general", name: "General", at: 0 }, { id: "design", name: "Design", at: 1 }],
        placed: { a: "design", b: "design" },
        threads: override ? { a: override } : {},
      } : answers(cmd, a));
      try {
        const { chat } = await start();
        await flush();
        chat.threads.set("p", [...events, named] as never);
        const { threadsView } = await import("./chatView");
        const { currentChannel } = await import("./channelsPanel");
        expect(currentChannel("p")).toBe("general");
        (await import("../threadOpen")).pickThreads({ all: true });
        document.body.replaceChildren(threadsView(p as never));
        expect(document.querySelector('[data-thread="a"] .threads-about')?.textContent).toBe(override ?? "Logo choice");
      } finally {
        call.mockImplementation(answers);
      }
    });

    it("is the first message's words, then the name an answer gives", async () => {
      const { chat, draw, to } = await start();
      await to("a");
      expect(heading()).toBe("Which logo?");
      chat.threads.set("p", [...events, named] as never);
      draw();
      expect(heading()).toBe("Logo choice");
      expect(document.querySelector(".thread-panel .thread-list")!.textContent).not.toContain("Logo choice");
    });

    it("is what the host types, over any an answer gives, and Undo sets it back", async () => {
      const mac = host();
      const { chat, draw, to } = await start();
      chat.threads.set("p", [...events, named] as never);
      await to("a");
      pencil().click();
      expect(input()!.value).toBe("Logo choice");
      input()!.value = "New logo";
      draw();
      expect(input()!.value, "typing outlasts a redraw").toBe("New logo");
      press("Enter");
      await flush();
      expect(mac.threads).toEqual({ a: "New logo" });
      expect([heading(), input()]).toEqual(["New logo", null]);
      chat.threads.set("p", [...events, named, { ...named, file: "b3.md", text: "<!-- yoke:thread-name Something else -->" }] as never);
      draw();
      expect(heading()).toBe("New logo");
      note().querySelector("button")!.click();
      await flush();
      expect(call).toHaveBeenLastCalledWith("thread_rename", { id: "p", message: "a", name: "", undo: true });
      expect(mac.threads).toEqual({});
      expect([heading(), note().textContent]).toEqual(["Something else", ""]);
      mac.done();
    });

    it("follows the newest answer for an invited person only where the host's Mac checked its name", async () => {
      const { chat, draw, to } = await start();
      Object.assign(app.state, { role: "guest", joined: [{ room: "p", member: "g1", name: "Sam", access: "member", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox: [] }] });
      try {
        const later = { ...named, file: "b3.md", text: "<!-- yoke:thread-name Something else -->" };
        chat.threads.set("p", [...events, named, later] as never);
        await to("a");
        expect(heading()).toBe("Logo choice");
        chat.threads.set("p", [...events, named, { ...later, text: `${later.text}\n<!-- yoke:thread-name-checked -->` }] as never);
        draw();
        expect(heading()).toBe("Something else");
      } finally {
        Object.assign(app.state, { role: "host", joined: [] });
      }
    });

    it("stays as it was on Escape, which leaves the thread open, and a refused one stays to be changed", async () => {
      const mac = host();
      const { to, openThread } = await start();
      await to("a");
      pencil().click();
      input()!.value = "Nope";
      press("Escape");
      await flush();
      expect([heading(), mac.threads, openThread("p")?.root]).toEqual(["Which logo?", {}, "a"]);
      pencil().click();
      input()!.value = "";
      press("Enter");
      await flush();
      expect([heading(), note().textContent], "nothing to undo").toEqual(["Which logo?", ""]);
      pencil().click();
      input()!.value = "refused";
      press("Enter");
      await flush();
      expect([input()!.value, note().textContent]).toEqual(["refused", "Not that one."]);
      mac.done();
    });

    it("goes on the thread's secret link, and a thread that hangs from a private message can't be renamed", async () => {
      const { registerSecretItemPublisher } = await import("./secretLinkButton");
      const open = vi.fn();
      registerSecretItemPublisher({ canShare: () => true, open });
      const { chat, draw, to } = await start();
      chat.threads.set("p", [...events, named] as never);
      await to("a");
      document.querySelector<HTMLButtonElement>(".thread-panel .side-panel-head [aria-label='Secret link']")!.click();
      expect(open.mock.calls[0][0].title).toMatch(/^Logo choice · Thread started by Owner, /);
      expect(open.mock.calls[0][0].text).not.toContain("Logo choice");
      expect(pencil().hidden).toBe(false);
      chat.threads.set("p", [sent("a", 1, '<!-- yoke:imessage {"sent":"2026-12-22T10:00:00Z"} -->\nPrivate'), ...events.slice(1)] as never);
      draw();
      expect(pencil().hidden).toBe(true);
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

  it("keeps the keyboard on a pasted text's button in the copy it was pressed in, the thread's or the channel's", async () => {
    const { chat, to } = await start();
    const { keepingFocus } = await import("../dom");
    const thread = [sent("a", 1, "Sort these\n\n```pasted\nRow 1\nRow 2\n```"), answer("a", 2, "Sorted.")];
    chat.threads.set("p", thread as never);
    await to("a");
    for (const [n, place] of [".thread-panel", ".thread"].entries()) {
      const inPlace = (button: string) => document.querySelector<HTMLButtonElement>(`${place} [data-msg="a"] ${button}`);
      // A reaction to the message has it made again.
      const react = (on: boolean) => {
        chat.threads.set("p", [...chat.threads.get("p")!, { type: "reaction", id: `r${n}${on}`, at: 10 + n, target: "message|a", emoji: "👍", on }] as never);
        keepingFocus(() => app.render());
      };
      inPlace(".paste-open")!.click();
      [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Show as regular text")!.click();
      const fold = inPlace(".paste-fold");
      expect(document.activeElement, place).toBe(fold);
      react(true);
      expect(fold!.isConnected, place).toBe(false);
      expect(document.activeElement, place).toBe(inPlace(".paste-fold"));
      inPlace(".paste-fold")!.click();
      react(false);
      expect(document.activeElement, place).toBe(inPlace(".paste-open"));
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
    // The thread picked what the first one answers: nobody chose to answer AD.
    expect(decodeReply(sends()[0].context)).toHaveProperty("unchosen", true);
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

  it("a click on the channel's name leaves the thread for a new message there, and keeps the reply being written", async () => {
    call.mockImplementation(async (cmd, a) => (cmd === "chat_send" ? { type: "sent", id: `new${next++}`, at: Date.now(), text: a!.text, context: a!.context, to: "p", label: "AD" } : null));
    const { to } = await start();
    await to("a");
    // Until the box has moved to the thread, it is still the channel's and takes no words.
    await vi.waitFor(() => expect([box().placeholder, box().getAttribute("contenteditable")]).toEqual([expect.stringContaining("in this thread"), expect.not.stringMatching("false")]));
    write("Half a reply");
    const general = () => document.querySelector<HTMLButtonElement>('.channel-row[data-channel="general"]')!;
    // One more redraw, as a slow first read asks for, right after the box takes the focus.
    const redrawn = vi.fn(() => queueMicrotask(() => app.render()));
    box().addEventListener("focus", redrawn, { once: true });
    general().click();
    await flush();
    expect(document.querySelector(".thread-panel")).toBeNull();
    // The box takes the focus once its switch from the thread's draft has ended.
    await vi.waitFor(() => expect([box().placeholder.split(" — ")[0], box().value, document.activeElement === box()]).toEqual(["Message AD in #General", "", true]));
    expect(redrawn).toHaveBeenCalled();
    write("Something new");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0]).toMatchObject({ text: "Something new" });
    expect(sends()[0].context).toBeUndefined();
    await vi.waitFor(() => expect(box().value).toBe(""));
    await to("a");
    await vi.waitFor(() => expect(box().value).toBe("Half a reply"));
  });

  it("a click on another channel leaves a reply being written with its thread, and takes the channel's own words along", async () => {
    const usual = call.getMockImplementation()!;
    call.mockImplementation(async (cmd, a) => cmd === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "launch", at: 1 }], placed: {} } : cmd === "chat_send" ? null : usual(cmd, a));
    try {
      const { to } = await start();
      await vi.waitFor(() => expect(document.querySelectorAll(".channel-row")).toHaveLength(2));
      const row = (id: string) => document.querySelector<HTMLButtonElement>(`.channel-row[data-channel="${id}"]`)!;
      const asks = () => document.querySelector(".words-for-said")?.textContent ?? "";
      write("For everyone");
      await to("a");
      write("Half a reply");
      row("c1").click();
      await flush();
      expect([box().value, box().placeholder.split(" — ")[0], asks()]).toEqual(["For everyone", "Message AD in #launch", ""]);
      row("general").click();
      await to("a");
      await vi.waitFor(() => expect(box().value).toBe("Half a reply"));
      expect(asks()).toBe("");
    } finally {
      call.mockImplementation(usual);
    }
  });

  it("asks nothing about a thread's next reply when another channel is clicked while the last one is still sending", async () => {
    const usual = call.getMockImplementation()!;
    let sentOff = () => {};
    call.mockImplementation(async (cmd, a) => cmd === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "launch", at: 1 }], placed: {} } : cmd === "chat_send" ? new Promise<null>((done) => (sentOff = () => done(null))) : usual(cmd, a));
    try {
      const { to } = await start();
      await vi.waitFor(() => expect(document.querySelectorAll(".channel-row")).toHaveLength(2));
      const row = (id: string) => document.querySelector<HTMLButtonElement>(`.channel-row[data-channel="${id}"]`)!;
      await to("a");
      write("First reply");
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await vi.waitFor(() => expect(box().value).toBe(""));
      write("Second reply");
      row("c1").click();
      await flush();
      expect(document.querySelector(".words-for")).toBeNull();
      sentOff();
      await vi.waitFor(() => expect([box().value, box().placeholder.split(" — ")[0]]).toEqual(["", "Message AD in #launch"]));
      row("general").click();
      await to("a");
      await vi.waitFor(() => expect(box().value).toBe("Second reply"));
      expect(document.querySelector(".words-for")).toBeNull();
    } finally {
      call.mockImplementation(usual);
    }
  });

  it("answers one message picked in the open thread, and says to whom", async () => {
    const { chat, draw, to } = await start();
    const context = encodeReply({ id: "a", source: "reply|a|a.md", from: "AD", text: "This one." });
    chat.threads.set("p", [...events, sent("c", 6, "And you?", { cook: "vale", label: "vale", context }), answer("c", 7, "From another agent.")] as never);
    await to("a");
    expect(box().placeholder).toContain("Reply to vale in this thread…");
    document.querySelector<HTMLButtonElement>(".thread-panel [data-msg='a#0'] .message-reply")!.click();
    draw();
    await flush();
    expect(box().placeholder).toContain("Reply to AD in this thread…");
    write("Bigger");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(decodeReply(sends()[0].context)).toMatchObject({ id: "a", source: "reply|a|a.md" });
  });

  it("takes Reply on an agent's own message in the channel as answering that agent, and opening its thread as not", async () => {
    const { chat, draw, to } = await start();
    chat.threads.set("p", [...events, { type: "posted", id: "o", at: 6, file: "o.md", text: "Shall I ship it?" }] as never);
    draw();
    document.querySelector<HTMLButtonElement>("[data-msg='o#0'] .message-reply")!.click();
    draw();
    await flush();
    expect(document.querySelector(".thread-panel .composer-wrap")!.textContent).toContain("Shall I ship it?");
    const send = async (words: string) => {
      write(words);
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await flush();
      return decodeReply(sends().at(-1)!.context);
    };
    const chosen = await send("Yes. @Lee FYI");
    expect(chosen).toMatchObject({ id: "o", source: "posted|o" });
    expect(chosen).not.toHaveProperty("unchosen");
    await to(null);
    await to("o");
    expect(await send("@Lee ready?")).toMatchObject({ id: "o", source: "posted|o", unchosen: true });
  });

  it("lets Reply on a person's message in the channel take the place of an agent's words chosen before", async () => {
    const { chat, draw, to } = await start();
    chat.threads.set("p", [...events, { type: "posted", id: "o", at: 6, file: "o.md", text: "Shall I ship it?" },
      sent("q", 7, "Not yet?", { author: { id: "g", name: "Lee", role: "guest" }, context: encodeReply({ id: "o", source: "posted|o", from: "AD", text: "Shall I ship it?" }) })] as never);
    const { replyTo } = await import("./composer");
    draw();
    document.querySelector<HTMLButtonElement>("[data-msg='o#0'] .message-reply")!.click();
    draw();
    await flush();
    await to(null);
    replyTo(p as never, { id: "q", source: "message|q", from: "Lee", text: "Not yet?" });
    draw();
    await flush();
    expect(document.querySelector(".thread-panel .composer-wrap")!.textContent).not.toContain("Shall I ship it?");
    write("@Lee soon");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(decodeReply(sends()[0].context)).toMatchObject({ source: "posted|o", unchosen: true });
  });

  describe("an agent's message picked to answer", () => {
    const wait = "wait until @Lee has tested it";
    const post = (text: string) => ({ type: "posted", id: "o", at: 6, file: "o.md", text });
    const begin = async (more: object[]) => {
      const { chat, draw, to } = await start();
      const { writeDecisionChange, replyQuoting, replyTo } = await import("./composer");
      const { sourceAt } = await import("../replySources");
      chat.threads.set("p", [...events, ...more] as never);
      draw();
      return {
        to,
        change: (key: string) => writeDecisionChange(p as never, key, "Ship it"),
        quote: (words: string, key: string) => replyQuoting(p as never, words, key),
        reply: (key: string) => replyTo(p as never, sourceAt(chat.threads.get("p")!, key)!),
        press: async (staged: () => void, words: string) => {
          const before = sends().length;
          staged();
          app.render();
          await vi.waitFor(() => expect(box().value).toMatch(/My choice: $|^> .*\n\n$/));
          write(`${box().value}${words}`);
          document.querySelector<HTMLButtonElement>(".vc-send")!.click();
          await vi.waitFor(() => expect(sends()).toHaveLength(before + 1));
          await flush();
          return decodeReply(sends().at(-1)!.context);
        },
      };
    };

    it.each([{ from: "the channel", open: false }, { from: "its open thread", open: true }])("takes a changed decision, and quoted words, as answering that agent, from $from", async ({ open }) => {
      const { to, change, quote, press } = await begin([post("I decided to ship Friday")]);
      await to(open ? "o" : null);
      const decision = await press(() => change("o#0"), wait);
      expect(decision).toMatchObject({ id: "o", source: "posted|o" });
      expect(decision).not.toHaveProperty("unchosen");
      await to(open ? "a" : null);
      const quoted = await press(() => quote("This one.", "a#0"), wait);
      expect(quoted).toMatchObject({ id: "a", source: "reply|a|a.md" });
      expect(quoted).not.toHaveProperty("unchosen");
    });

    it.each([
      { whose: "a reviewer edited", key: "o#0", source: "posted|o" },
      { whose: "a helper wrote", key: "h#0", source: "reply|h|h.md" },
    ])("does the same for one $whose, with Change decision, a quote and Reply", async ({ key, source }) => {
      const { to, change, quote, reply, press } = await begin([
        post("Ship Monday.\n\n_Reviewer edit: wrong day_\n\n**Original reply**\n\nShip Friday."),
        { type: "sent", id: "h", at: 7, text: "Which day?", to: "k", label: "AD", author: { role: "host", kind: "host", name: "You" } },
        { type: "reply", id: "h", at: 8, file: "h.md", seq: null, is_final: true, text: "Monday.", from: "Grok" },
      ]);
      for (const stage of [() => change(key), () => quote("Monday.", key), () => { reply(key); write("My choice: "); }]) {
        await to(key[0]);
        // The helper's name stays on its words; the message goes to whoever was asked first.
        if (key === "h#0") expect(box().placeholder).toMatch(/^Reply to AD in this thread…/);
        const answered = await press(stage, wait);
        expect(answered).toMatchObject({ id: key[0], source });
        expect(answered).not.toHaveProperty("unchosen");
      }
    });

    it("gives way to a person's own words quoted, which answer no agent", async () => {
      const { to, quote, reply, press } = await begin([]);
      await to(null);
      reply("a#0");
      app.render();
      await flush();
      await to(null);
      expect(await press(() => quote("Nice", "b"), "@Lee look")).toMatchObject({ unchosen: true });
    });
  });

  it("calls a lead with no name Concierge in the box and in words quoted from its answer", async () => {
    const { chat, draw, to } = await start();
    const { replyQuoting } = await import("./composer");
    const [project] = app.state.projects as { chief: string }[];
    const { chief } = project;
    project.chief = "";
    try {
      chat.threads.set("p", [sent("a", 1, "Which logo?", { label: "Yoke" }), answer("a", 2, "This one.")] as never);
      draw();
      await to("a");
      expect(box().placeholder).toMatch(/^Reply to Concierge in this thread…/);
      replyQuoting(p as never, "This one.", "a#0");
      app.render();
      await vi.waitFor(() => expect(box().value).toMatch(/^> .*\n\n$/));
      write(`${box().value}Bigger`);
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await vi.waitFor(() => expect(sends()).toHaveLength(1));
      expect(decodeReply(sends()[0].context)).toMatchObject({ source: "reply|a|a.md", from: "Concierge" });
    } finally {
      project.chief = chief;
    }
  });

  it("takes words quoted from an agent's own line, which has no thread, as answering that agent", async () => {
    const { chat, draw, to } = await start();
    const { replyQuoting } = await import("./composer");
    const line = { type: "agent_chat", id: "n", at: 6, file: "n.md", from: { name: "otter", project: "p" }, to: { name: "you", project: "p" }, text: "<!-- yoke:needs-answer -->\nShall I ship it on Friday?" };
    chat.threads.set("p", [...events, line] as never);
    draw();
    for (const place of [null, "a"]) {
      await to(place);
      const before = sends().length;
      replyQuoting(p as never, "Shall I ship it on Friday?", "n");
      app.render();
      await vi.waitFor(() => expect(box().value).toMatch(/^> .*\n\n$/));
      expect(document.querySelector(".composer-wrap .reply-quote-from")?.textContent).toBe("otter");
      expect(document.querySelector(".composer-wrap")!.textContent).not.toContain("Original unavailable");
      write(`${box().value}wait until @Lee has tested it`);
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await vi.waitFor(() => expect(sends()).toHaveLength(before + 1));
      await flush();
      const answered = decodeReply(sends().at(-1)!.context);
      expect(answered).toMatchObject({ id: "n", source: "agent_chat|n", from: "otter" });
      expect(answered).not.toHaveProperty("unchosen");
    }
    // The line leaves the chat once answered; the agents' log always has it, from the box and from the
    // message sent.
    const { agentChatLogOpen, hideAgentChatLog } = await import("./agentChatLogPanel");
    await to(null);
    replyQuoting(p as never, "Shall I ship it on Friday?", "n");
    draw();
    await flush();
    for (const at of [".composer-wrap", ".msg.me"]) {
      hideAgentChatLog();
      const pill = document.querySelector<HTMLElement>(`${at} .reply-quote-head .msg-pill`)!;
      expect(pill.title).toBe("Show in the agent-to-agent chat log");
      pill.click();
      expect(agentChatLogOpen("p"), at).toBe(true);
    }
  });

  it("opens the agents' log beside the list of threads for a quote of an agent's own line, and leaves the list for a message", async () => {
    await start();
    const { showInChat } = await import("./chatView");
    const { listThreads, setThread, threadsListed } = await import("../threadOpen");
    const { agentChatLogOpen, hideAgentChatLog } = await import("./agentChatLogPanel");
    hideAgentChatLog();
    // The quote is in the thread open beside the list.
    listThreads("p");
    setThread("p", "a");
    showInChat("p", "agent_chat|n");
    expect(agentChatLogOpen("p")).toBe(true);
    expect(threadsListed("p")).toBe(true);
    showInChat("p", "a");
    expect(threadsListed("p")).toBe(false);
  });

  const help = [["me", "@help"], ["bot", "How can I help?"]].map(([role, text], n) => ({ type: "bot", id: "h", at: 8 + n, alias: "help", role, from: role === "bot" ? "Help" : "", text }));
  it.each([
    { who: "from a guest: the Concierge", role: "guest", placed: {}, more: [], bigger: "Bigger", gets: ["AD", "Goes to AD", "the Concierge", "Goes to fern", "fern"] },
    // Help is the Concierge's, so words that go on with it go there too.
    { who: "from a guest, going on with Help: the Concierge", role: "guest", placed: {}, more: help, bigger: "@help Bigger", gets: ["AD", "Goes to AD", "the Concierge"] },
    { who: "from a guest, in a channel that holds vale and not the Concierge: vale", role: "guest", placed: { a: "c1", b: "c1", c: "c1", z: "c1" }, more: [], bigger: "Bigger", gets: ["vale", "Goes to vale", "vale"] },
    { who: "from the host: that agent", role: "host", placed: undefined, more: [], bigger: "Bigger", gets: ["vale", "Goes to vale", "vale", "Goes to fern", "fern"] },
  ])("names who gets a reply to an agent, as the send does: $who", async ({ role, placed, more, bigger, gets }) => {
    const s = app.state as Record<string, unknown>;
    const channels = { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "build", at: 1, agents: ["vale"] }], names: {} };
    const context = encodeReply({ id: "a", source: "reply|a|a.md", from: "AD", text: "This one." });
    const joined = { room: "p", member: "sam", name: "Sam", access: "collaborator", admitted: true, connected: true, host_online: true, outbox: [], host: { name: "Dan" } };
    app.state.status.set("p", { kitchen_id: "k", agents: ["sous", "vale", "fern"].map((name) => ({ name, role: name === "sous" ? "sous" : "eng", state: "idle", active: null })) });
    call.mockImplementation(async (cmd, a) => (cmd === "chat_send" ? { type: "sent", id: `new${next++}`, at: Date.now(), text: a!.text, context: a!.context, to: "p", label: "AD" } : null));
    try {
      s.role = role;
      if (placed) s.joined = [{ ...joined, channels: { ...channels, placed } }];
      if (placed && "a" in placed) (await import("./channelsPanel")).choose("p", "c1");
      const { chat, to } = await start();
      chat.threads.set("p", [...events, sent("c", 6, "And you?", { cook: "vale", label: "vale", context }), answer("c", 7, "From another agent."), ...more] as never);
      await to("a");
      // The box, then the line under it and the agent the message is sent to, for "Bigger" and for words that name fern.
      const out: unknown[] = [/^Reply to (\w+) in this thread…/.exec(box().placeholder)?.[1]];
      for (const words of ["Bigger", "@fern bigger"]) {
        const before = sends().length;
        write(words);
        out.push(document.querySelector<HTMLElement>(".composer-to")!.textContent);
        document.querySelector<HTMLButtonElement>(".vc-send")!.click();
        const went = await vi.waitFor(() => {
          const hit = sends().slice(before).find((x) => x.text === (words === "Bigger" ? bigger : words)) as { cook?: string } | undefined;
          expect(hit).toBeDefined();
          return hit!;
        });
        out.push(went.cook ?? "the Concierge");
        await vi.waitFor(() => expect(box().value).toBe(""));
      }
      expect(out.slice(0, gets.length)).toEqual(gets);
    } finally {
      s.role = "host";
      delete s.joined;
      app.state.status.clear();
    }
  });

  it.each(["host", "guest"])("quotes a researcher's findings, and names the Concierge who gets the reply, for the %s", async (role) => {
    const s = app.state as Record<string, unknown>;
    app.state.status.set("p", { kitchen_id: "k", agents: [["sous", "sous"], ["vale", "eng"], ["researcher-1", "researcher"]].map(([name, r]) => ({ name, role: r, state: "idle", active: null })) });
    call.mockImplementation(async (cmd, a) => (cmd === "chat_send" ? { type: "sent", id: `new${next++}`, at: Date.now(), text: a!.text, context: a!.context, to: "p", label: "AD" } : null));
    try {
      s.role = role;
      if (role === "guest") s.joined = [{ room: "p", member: "sam", name: "Sam", access: "collaborator", admitted: true, connected: true, host_online: true, outbox: [], host: { name: "Dan" } }];
      const { chat, draw, to } = await start();
      const now = Date.now();
      const viewer = role === "guest" ? { id: "sam", name: "Sam", role: "guest" } : { name: "", role: "host" };
      chat.threads.set("p", [
        sent("a", 1, "Which logo?"), { ...answer("a", 2, "The blue one tested best."), file: "f1.md", is_final: false, from: "researcher-1" }, answer("a", 3, "Blue."),
        // Another agent's question to the viewer is newer: the reply still doesn't go there.
        sent("v", now - 2, "@vale build it", { cook: "vale", label: "vale", author: viewer }), answer("v", now - 1, "Which branch?"),
      ] as never);
      await to("a");
      document.querySelector<HTMLButtonElement>(".thread-panel [data-msg='a#0'] .message-reply")!.click();
      draw();
      await flush();
      expect(document.querySelector(".thread-panel .reply-quote")?.textContent).toContain("The blue one tested best.");
      expect(box().placeholder).toMatch(/^Reply to AD in this thread…/);
      write("How many people?");
      expect(document.querySelector<HTMLElement>(".composer-to")!.textContent).toBe("Goes to AD");
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      const went = await vi.waitFor(() => {
        expect(sends()).toHaveLength(1);
        return sends()[0] as { cook?: string; context?: string };
      });
      expect(went.cook).toBeUndefined();
      expect(decodeReply(went.context)).toMatchObject({ id: "a", source: "reply|a|f1.md", from: "researcher-1" });
    } finally {
      s.role = "host";
      delete s.joined;
      app.state.status.clear();
    }
  });

  it("names nobody for an invited person's reply that would be refused: its agent has left, in a channel without the Concierge", async () => {
    const s = app.state as Record<string, unknown>;
    app.state.status.set("p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null }] });
    try {
      s.role = "guest";
      s.joined = [{ room: "p", member: "sam", name: "Sam", access: "collaborator", admitted: true, connected: true, host_online: true, outbox: [], host: { name: "Dan" },
        channels: { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "build", at: 1, agents: ["vale"] }], names: {}, placed: { c: "c1" } } }];
      (await import("./channelsPanel")).choose("p", "c1");
      const { chat, to } = await start();
      chat.threads.set("p", [sent("c", 6, "And you?", { cook: "vale", label: "vale" }), answer("c", 7, "From another agent.")] as never);
      await to("c");
      write("Again?");
      expect(box().placeholder).toMatch(/^Reply in this thread…/);
      expect(document.querySelector<HTMLElement>(".composer-to")!.textContent).toBe("");
    } finally {
      s.role = "host";
      delete s.joined;
      app.state.status.clear();
    }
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
    expect(box().placeholder).toMatch(/^Reply in this thread…/);
    document.querySelector<HTMLButtonElement>(".composer-wrap [aria-label='Cancel reply']")!.click();
    expect(box().placeholder).toMatch(/^Reply to AD in this thread…/);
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
    // A reply half written there, which the sketch waits beside.
    const box = document.querySelector<HTMLTextAreaElement>(".vc-text")!;
    box.value = "Look at this";
    box.dispatchEvent(new Event("input"));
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
    expect(document.querySelector(".attach-note")!.textContent).toBe("Send the sketch you started first, or clear it and its note, then edit this one.");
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

  it.each(["host", "guest"])("sets apart a thread with an unread mention of the %s, until they read it there or in its channel", async (role) => {
    const me = { role, name: "Sam", ...(role === "guest" ? { id: "g1" } : {}) };
    const bo = { author: { role: "guest", id: "m1", name: "Bo" } };
    Object.assign(app.state, { role, joined: role === "host" ? [] : [{ room: "p", member: "g1", name: "Sam", access: "member", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox: [] }] });
    try {
      const { chat } = await start();
      const { threadsView } = await import("./chatView");
      const { listThreads, markThreadRead, pickThreads, threadUnread } = await import("../threadOpen");
      pickThreads({ all: true });
      threadUnread("p", "a", 0);
      const now = Date.now() + 60_000;
      const thread = (id: string, text: string, by: object, reply = "Done.") => [sent(id, now, text, by), answer(id, now + 1, reply)];
      const all = [...thread("person", "@all-people look", bo), ...thread("agent", "Is it up?", { author: me }, "@all it is."), ...thread("mine", "@all-people late", { author: me }),
        ...thread("others", "@all-agents stop, @Boris", bo), ...thread("gone", "@all-people oops", { ...bo, group_id: "g" })];
      chat.threads.set("p", [...all, { type: "cancelled", id: "gone", at: now + 2, deleted: true }] as never);
      listThreads("p");
      const tinted = () => [...threadsView(p as never).querySelectorAll<HTMLElement>(".threads-item.names-you")].map((r) => [r.dataset.thread, r.querySelector(".threads-new")!.textContent]);
      expect(tinted().sort()).toEqual([["agent", "New mention"], ["person", "New mention"]]);
      markThreadRead("p", "agent", now + 1);
      expect(tinted()).toEqual([["person", "New mention"]]);
      vi.stubGlobal("localStorage", { ...localStorage, getItem: (key: string) => (key === "yoke.mentionsOpened" ? '{"p":["person"]}' : null) });
      expect(tinted(), "read in its channel").toEqual([]);
      expect(threadsView(p as never).querySelector('[data-thread="person"] .threads-new')!.textContent).toBe("New");
      vi.stubGlobal("localStorage", { ...localStorage, getItem: () => null });
      chat.threads.set("p", [...chat.threads.get("p")!, { ...answer("agent", now + 9, "@all again."), file: "2.md" }] as never);
      expect(tinted().map(([id]) => id).sort(), "a later mention").toEqual(["agent", "person"]);
    } finally {
      vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
      Object.assign(app.state, { role: "host", joined: [] });
    }
  });

  it("says in a joined person's unread list that a thread they read needs them, while their reply to it didn't go", async () => {
    const context = encodeReply({ id: "m", source: "reply|m|m.md", from: "AD", text: "Yes." });
    const outbox: unknown[] = [];
    Object.assign(app.state, { role: "guest", joined: [{ room: "p", member: "g1", name: "Sam", access: "member", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox }] });
    try {
      const { chat } = await start();
      const { threadsView } = await import("./chatView");
      chat.threads.set("p", [sent("m", 1, "Ready?", { author: { role: "guest", id: "g1", name: "Sam" } }), answer("m", 2, "Yes.")] as never);
      const rows = () => [...threadsView(p as never).querySelectorAll<HTMLElement>(".threads-item")].map((r) => [r.dataset.thread, !!r.querySelector(".threads-needs-you")]);
      expect(rows()).toEqual([]);
      outbox.push({ id: "o", at: 9, text: "Send it", context });
      expect(rows()).toEqual([]);
      outbox.splice(0, 1, { id: "o", at: 9, text: "Send it", context, ack: { status: "refused", message: "No" } });
      expect(rows()).toEqual([]);
      const owed = () => threadsView(p as never).querySelector<HTMLButtonElement>(".threads-owed");
      expect(owed()?.textContent).toBe("1 thread you've read needs you");
      owed()!.click();
      expect(rows()).toEqual([["m", true]]);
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
      // Their scroll has begun, and hasn't moved the list yet. It counts as scrolling for READER_MS of
      // real time, which a slow Mac can outlast, so the clock stands still, and runs again for the wait below.
      const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now());
      try {
        list.dispatchEvent(new Event("wheel"));
        sized(458);
        expect(list.scrollTop).toBe(1521);
      } finally {
        clock.mockRestore();
      }
      // Nothing more comes of it: the list follows after all.
      await vi.waitFor(() => expect(list.scrollTop).toBe(1542), 2000);
      list.scrollTop = 900;
      sized(437);
      expect(list.scrollTop).toBe(900);
    } finally {
      vi.stubGlobal("ResizeObserver", real);
    }
  });

  /** The open thread of "a" in a list 100 tall, whose rows are 60 tall each. */
  async function laidOut() {
    const { chat, draw, to } = await start();
    await to("a");
    const list = document.querySelector<HTMLElement>(".thread-list")!;
    const rows = () => [...list.children].filter((el) => el.matches("[data-msg], .working, .chat-fold"));
    Object.defineProperty(list, "clientHeight", { get: () => 100 });
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => rows().length * 60 });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === list) return { top: 0, bottom: 100, height: 100 } as DOMRect;
      const top = rows().indexOf(this) * 60 - list.scrollTop;
      return { top, bottom: top + 60, height: 60 } as DOMRect;
    });
    list.scrollBy = ((o: ScrollToOptions) => { list.scrollTop += o.top!; }) as never;
    const scrollTo = (top: number) => {
      list.scrollTop = top;
      list.dispatchEvent(new Event("scroll"));
    };
    const now = [...events] as object[];
    const arrive = async (...more: object[]) => {
      now.push(...more);
      chat.threads.set("p", [...now] as never);
      draw();
      await flush();
    };
    const offer = () => { const b = document.querySelector<HTMLButtonElement>(".thread-new-replies")!; return b.hidden ? null : b.textContent; };
    // The panel writes a position only in a frame, so with the frames held a slow machine can't run
    // it before the test's own scroll. `frame` runs those held so far, `letGo` ends the hold.
    const hold = () => {
      const held = new Map<number, FrameRequestCallback>();
      let id = 0;
      const ask = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((then) => (held.set(--id, then), id));
      const cancel = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => void held.delete(id));
      const restore = () => { ask.mockRestore(); cancel.mockRestore(); };
      onTestFinished(restore);
      const frame = () => {
        const due = [...held.values()];
        held.clear();
        for (const then of due) then(performance.now());
        return due.length;
      };
      return { frame, letGo: () => { restore(); frame(); } };
    };
    return { list, scrollTo, arrive, offer, hold, press: () => document.querySelector<HTMLButtonElement>(".thread-new-replies")!.click() };
  }
  const post = (id: string, at: number) => ({ type: "posted", id, at, file: `${id}.md`, text: `Post ${id}.`, answers: "b" });

  it("says how many replies came in below a reader further up, and goes to the first", async () => {
    const { list, scrollTo, arrive, offer, press } = await laidOut();
    scrollTo(20);
    await arrive(post("f", 6));
    expect(offer()).toBe("1 new reply");
    await arrive(post("g", 7), post("h", 8));
    expect(offer()).toBe("3 new replies");
    expect(list.scrollTop, "the reader stays put").toBe(20);
    // f, the fifth row, goes near the top; g starts in view with it, h doesn't.
    press();
    expect(list.scrollTop).toBe(4 * 60 - 8);
    expect(offer()).toBe("2 new replies");
    scrollTo(7 * 60 - 100);
    expect(offer()).toBeNull();
    scrollTo(0);
    expect(offer(), "seen once is enough").toBeNull();
    // A progress note is no reply yet.
    const at = Date.now();
    await arrive(sent("c", at, "And the font?", { context: encodeReply({ id: "b", source: "reply|b|b.md", from: "AD", text: "Thanks." }) }), { ...answer("c", at, "Looking."), is_final: false });
    expect(list.querySelector(':scope > .progress[data-msg="c#0"]')).not.toBeNull();
    expect(offer()).toBeNull();
  });

  it("lets a scroll that has just left the end run on, and follows once it is over if it came back", async () => {
    const { list, scrollTo, arrive, offer, hold } = await laidOut();
    for (const [back, id] of [[false, "f"], [true, "g"]] as const) {
      const end = list.scrollHeight - 100;
      scrollTo(end - 10);
      // The wheel step stays a recent one until the clock goes on.
      const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now());
      onTestFinished(() => clock.mockRestore());
      list.dispatchEvent(new Event("wheel"));
      const { frame, letGo } = hold();
      await arrive(post(id, id === "f" ? 6 : 7));
      expect(frame(), "a frame the panel waited for").toBeGreaterThan(0);
      expect(list.scrollTop, "nothing written under the scroll").toBe(end - 10);
      clock.mockRestore();
      scrollTo(back ? end : end - 100);
      letGo();
      if (back) await vi.waitFor(() => expect(list.scrollTop).toBe(end + 160), 2000);
      else {
        await new Promise((done) => setTimeout(done, 500));
        expect(list.scrollTop).toBe(end - 100);
      }
      expect(offer()).toBe(back ? null : "1 new reply");
    }
  });

  it("puts the keyboard in a thread asked for as a new reply takes its list to the end", async () => {
    const { list, scrollTo, arrive } = await laidOut();
    scrollTo(list.scrollHeight - 100);
    expect(document.activeElement).not.toBe(list);
    (await import("../threadOpen")).openThread("p")!.focus = true;
    await arrive(post("f", 6));
    expect(document.activeElement).toBe(list);
    await vi.waitFor(() => expect(list.scrollTop).toBe(list.scrollHeight), 2000);
  });

  it("follows a reader who went on to the new end before the next reply came", async () => {
    const { list, scrollTo, arrive, offer, hold } = await laidOut();
    const end = list.scrollHeight - 100;
    scrollTo(end);
    list.dispatchEvent(new Event("wheel"));
    const { letGo } = hold();
    await arrive(post("f", 6));
    scrollTo(end + 60);
    list.dispatchEvent(new Event("wheel"));
    await arrive(post("g", 7));
    letGo();
    await vi.waitFor(() => expect(list.scrollTop).toBe(list.scrollHeight), 2000);
    expect(offer()).toBeNull();
  });

  it.each([0, 40])("goes by where a scroll under way as a reply came stops: %ipx short of the end", async (short) => {
    const { list, scrollTo, arrive, offer, hold } = await laidOut();
    const end = list.scrollHeight - 100;
    scrollTo(end - 60);
    const { letGo } = hold();
    await arrive(post("f", 6));
    // No wheel step or key: the glide outlasts them.
    scrollTo(end - short);
    letGo();
    if (short) await new Promise((done) => setTimeout(done, 300));
    else await vi.waitFor(() => expect(list.scrollTop).toBe(list.scrollHeight), 2000);
    expect(list.scrollTop).toBe(short ? end - short : list.scrollHeight);
    expect(offer()).toBe(short ? "1 new reply" : null);
  });

  it("follows two replies that come before it has gone to the first, and offers one further up at once", async () => {
    const { list, scrollTo, arrive, offer, hold } = await laidOut();
    scrollTo(list.scrollHeight - 100);
    const { letGo } = hold();
    await arrive(post("f", 6));
    await arrive(post("g", 7));
    letGo();
    await vi.waitFor(() => expect(list.scrollTop).toBe(list.scrollHeight), 2000);
    expect(offer()).toBeNull();
    scrollTo(0);
    const again = hold();
    await arrive(post("h", 8));
    expect(offer()).toBe("1 new reply");
    again.letGo();
  });

  it("gives a scroll it hasn't heard of yet time to arrive before it follows", async () => {
    const { list, scrollTo, arrive, offer, hold } = await laidOut();
    const end = list.scrollHeight - 100;
    scrollTo(end);
    const { letGo } = hold();
    await arrive(post("f", 6));
    expect(list.scrollTop, "not written at once").toBe(end);
    list.scrollTop = end - 60;
    letGo();
    await vi.waitFor(() => expect(offer()).toBe("1 new reply"), 2000);
    expect(list.scrollTop).toBe(end - 60);
  });

  it("leaves a reader who went down into the new replies where they are", async () => {
    const { list, scrollTo, arrive, offer, hold } = await laidOut();
    const end = list.scrollHeight - 100;
    scrollTo(end);
    list.dispatchEvent(new Event("wheel"));
    const { letGo } = hold();
    await arrive(post("f", 6), post("g", 7), post("h", 8));
    scrollTo(end + 60);
    letGo();
    await new Promise((done) => setTimeout(done, 500));
    expect(list.scrollTop).toBe(end + 60);
    expect(offer()).toBe("2 new replies");
  });

  it("goes to the first new reply on the page, whichever came first", async () => {
    const { list, scrollTo, arrive, offer, press } = await laidOut();
    scrollTo(0);
    await arrive(post("later", 9));
    await arrive(post("earlier", 8));
    expect(inPanel().slice(-2)).toEqual(["earlier#0", "later#0"]);
    expect(offer()).toBe("2 new replies");
    press();
    expect(list.scrollTop).toBe(4 * 60 - 8);
  });

  it.each(["chat", "thread"])("goes to the end of the %s as Send is pressed, even for one that waits, and leaves a reader who scrolls up after", async (where) => {
    const { list } = await laidOut();
    const feed = document.querySelector<HTMLElement>(".thread")!;
    Object.defineProperties(feed, { scrollHeight: { get: () => 1000 }, clientHeight: { get: () => 100 } });
    feed.scrollBy = ((o: ScrollToOptions) => { feed.scrollTop += o.top!; }) as never;
    if (where === "chat") (await import("../threadOpen")).dropThread();
    app.render();
    const [here, other] = where === "chat" ? [feed, list] : [list, feed];
    const up = () => [here, other].forEach((el) => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
    const answers: ((ok: boolean) => void)[] = [];
    call.mockImplementation((cmd, a) => cmd !== "chat_send" ? Promise.resolve(null) : new Promise((yes, no) => answers.push((ok) => ok ? yes(sent("n", 9, String(a!.text))) : no({ kind: "send", message: "offline" }))));
    for (const press of [() => box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })), () => document.querySelector<HTMLButtonElement>(".vc-send")!.click()]) {
      await flush();
      up();
      write("One more thing");
      press();
      expect([here.scrollTop >= here.scrollHeight - 100, other.scrollTop]).toEqual([true, 0]);
    }
    await flush();
    up();
    // The first goes, then the one that waited for it, which fails.
    for (const ok of [true, false]) {
      answers.shift()!(ok);
      await flush();
      expect(here.scrollTop).toBe(0);
    }
  });

  it("offers nothing for the person's own message, or for a reply that is taken away", async () => {
    const { scrollTo, arrive, offer } = await laidOut();
    const { chat } = await import("../chat");
    scrollTo(0);
    await arrive(sent("mine", 6, "One more thing", { context: encodeReply({ id: "b", source: "reply|b|b.md", from: "AD", text: "Thanks." }) }));
    expect(inPanel()).toContain("mine");
    expect([offer(), document.querySelector(".thread-list")!.scrollTop]).toEqual([null, 0]);
    await arrive(post("f", 7));
    expect(offer()).toBe("1 new reply");
    chat.threads.set("p", events as never);
    app.render();
    await flush();
    expect(offer()).toBeNull();
  });

  it("follows an answer that takes the place of the line that waited for it", async () => {
    const { list, scrollTo, arrive, offer } = await laidOut();
    const height = vi.fn(() => 360);
    Object.defineProperty(list, "scrollHeight", { get: height });
    await arrive(sent("c", Date.now(), "And the font?", { context: encodeReply({ id: "b", source: "reply|b|b.md", from: "AD", text: "Thanks." }) }));
    const rows = list.children.length;
    expect(list.querySelector(".working")).not.toBeNull();
    scrollTo(260);
    // Taller than the line it replaces.
    height.mockImplementation(() => (list.querySelector('[data-msg="c#0"]') ? 500 : 360));
    await arrive(answer("c", Date.now(), "Inter."));
    expect(list.children.length).toBe(rows);
    await vi.waitFor(() => expect(list.scrollTop).toBe(500), 2000);
    expect(offer()).toBeNull();
  });

  it("counts as hiding the replies of a thread until it is open, and never the channel's own messages", async () => {
    const attention = await import("../attention");
    const from = vi.spyOn(attention, "channelsFrom");
    const { to } = await start();
    const { folded } = from.mock.calls.at(-1)![0];
    // An answer, a reply, its answer; then what the channel itself shows, and a message that isn't here.
    const each = () => ([["a", true], ["b", false], ["b", true], ["a", false], ["z", false], ["gone", false]] as const).map(([id, answer]) => folded!("p")(id, answer ? `reply|${id}|${id}.md` : null));
    expect(each()).toEqual([true, true, true, false, false, false]);
    await to("a");
    expect(each()).toEqual([false, false, false, false, false, false]);
    await to("z");
    expect(each()).toEqual([true, true, true, false, false, false]);
  });

  it("counts no message as on screen while New chat covers the channel", async () => {
    const attention = await import("../attention");
    const from = vi.spyOn(attention, "channelsFrom");
    await start();
    const { showNewChat, closeThreadList } = await import("../threadOpen");
    const { listed } = from.mock.calls.at(-1)![0];
    expect(listed!("p")).toBeNull();
    showNewChat("p");
    expect(listed!("p")?.("a")).toBe(false);
    closeThreadList();
    expect(listed!("p")).toBeNull();
  });

  it("shows the front line's own answer in the channel, wherever it is looked for", async () => {
    const attention = await import("../attention");
    const from = vi.spyOn(attention, "channelsFrom");
    const { chat, draw, openThread } = await start();
    const { folded } = from.mock.calls.at(-1)![0];
    const at = Date.now();
    chat.threads.set("p", [
      sent("f", at, "Why is it slow?"),
      { type: "reply", id: "f", at: at + 1, file: "front-f", seq: null, is_final: true, text: "It is the badge." },
      { ...answer("f", at + 2, "Fixed."), file: "f.md" },
    ] as never);
    draw();
    // Not hidden: a mention in it counts as seen.
    expect([folded!("p")("f", "reply|f|front-f"), folded!("p")("f", "reply|f|f.md")]).toEqual([false, true]);
    expect(document.querySelector(".thread")!.textContent).toContain("It is the badge.");
    expect(document.querySelector(".thread-bar")!.textContent).toContain("1 reply");
    // Opened from elsewhere, it needs no panel; the agent's answer does.
    attention.bringIntoView("p", "f#0");
    draw();
    expect(openThread("p")).toBeNull();
    attention.bringIntoView("p", "f#1");
    draw();
    expect(openThread("p")?.root).toBe("f");
  });
});
