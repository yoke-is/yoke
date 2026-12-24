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
        sent("i", 6, "<!-- yoke:imessage quoted Private: this names or quotes the host's iMessage. -->\nPrivate words", quoting("a")), answer("i", 7, "Private answer"),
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
    // Marked as the thread's own: nobody chose to answer AD.
    expect(decodeReply(sends()[0].context)).toMatchObject({ id: "b", source: "reply|b|b.md", thread: true });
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
    expect(decodeReply(sends()[0].context)).not.toHaveProperty("thread");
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
    expect(chosen).not.toHaveProperty("thread");
    await to(null);
    await to("o");
    expect(await send("@Lee ready?")).toMatchObject({ id: "o", source: "posted|o", thread: true });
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
    expect(decodeReply(sends()[0].context)).toMatchObject({ source: "posted|o", thread: true });
  });

  it("takes a changed decision, and words quoted from an agent's message, as answering that agent", async () => {
    const { chat, draw, to } = await start();
    const { writeDecisionChange, replyQuoting } = await import("./composer");
    chat.threads.set("p", [...events, { type: "posted", id: "o", at: 6, file: "o.md", text: "I decided to ship Friday" }] as never);
    draw();
    const press = async (staged: () => void, words: string) => {
      const before = sends().length;
      staged();
      app.render();
      await vi.waitFor(() => expect(box().value).toMatch(/My choice: $|^> .*\n\n$/));
      write(`${box().value}${words}`);
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await vi.waitFor(() => expect(sends()).toHaveLength(before + 1));
      await flush();
      return decodeReply(sends().at(-1)!.context);
    };
    const wait = "wait until @Lee has tested it";
    for (const open of [false, true]) {
      await to(open ? "o" : null);
      const decision = await press(() => writeDecisionChange(p as never, "o#0", "Ship Friday"), wait);
      expect(decision).toMatchObject({ id: "o", source: "posted|o" });
      expect(decision).not.toHaveProperty("thread");
      await to(open ? "a" : null);
      const quoted = await press(() => replyQuoting(p as never, "This one.", "a#0"), wait);
      expect(quoted).toMatchObject({ id: "a", source: "reply|a|a.md" });
      expect(quoted).not.toHaveProperty("thread");
    }
    // The same for an answer a reviewer edited, and one a helper wrote.
    chat.threads.set("p", [...events,
      { type: "posted", id: "o", at: 6, file: "o.md", text: "Ship Monday.\n\n_Reviewer edit: wrong day_\n\n**Original reply**\n\nShip Friday." },
      { type: "sent", id: "h", at: 7, text: "Which day?", to: "k", label: "AD", author: { role: "host", kind: "host", name: "You" } },
      { type: "reply", id: "h", at: 8, file: "h.md", seq: null, is_final: true, text: "Monday.", from: "Grok" },
    ] as never);
    draw();
    const { replyTo } = await import("./composer");
    const { sourceAt } = await import("../replySources");
    for (const [key, source] of [["o#0", "posted|o"], ["h#0", "reply|h|h.md"]]) {
      for (const stage of [
        () => writeDecisionChange(p as never, key, "Ship Monday"),
        () => replyQuoting(p as never, "Monday.", key),
        () => { replyTo(p as never, sourceAt(chat.threads.get("p")!, key)!); write("My choice: "); },
      ]) {
        await to(key[0]);
        // The helper's name stays on its words; the message goes to whoever was asked first.
        if (key === "h#0") expect(box().placeholder).toMatch(/^Reply to AD…/);
        const answered = await press(stage, wait);
        expect(answered).toMatchObject({ id: key[0], source });
        expect(answered).not.toHaveProperty("thread");
      }
    }
    // A person's own words quoted are no answer to an agent, even one chosen there before.
    await to(null);
    replyTo(p as never, sourceAt(chat.threads.get("p")!, "a#0")!);
    app.render();
    await flush();
    await to(null);
    expect(await press(() => replyQuoting(p as never, "Nice", "b"), "@Lee look")).toMatchObject({ thread: true });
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
      expect(answered).not.toHaveProperty("thread");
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
    Object.assign(app.state, { role: "guest", joined: { room: "p", member: "g1", name: "Sam", access: "member", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0,
      outbox: [{ id: "o", at: 9, text: "Hi", context, ack: { status: "refused", message: "No" } }] } });
    try {
      await start();
      const bar = document.querySelector<HTMLElement>(".thread .thread-bar[data-thread='z']")!;
      expect(bar.textContent).toContain("Not sent");
      expect(document.querySelector(".thread .msg.pending")).toBeNull();
      bar.click();
      await flush();
      expect(document.querySelector(".thread-panel .msg.pending")!.textContent).toContain("Hi");
    } finally {
      Object.assign(app.state, { role: "host", joined: undefined });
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
});
