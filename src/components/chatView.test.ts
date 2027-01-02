// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map(), mode: { kind: "view" } } };
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };

// The first import of chatView (and the app it draws from) takes seconds on a loaded Mac. Paid here,
// under the hook's own timeout, it isn't charged to whichever test happens to run first.
beforeAll(async () => {
  await import("./threadTestHelpers");
}, 30_000);

describe("the thread's prompt rail", () => {
  it("is the same rail from one render to the next, so a scrub on it survives", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    chat.threads.set("p", [{ type: "sent", id: "m1", at: 1, text: "first", to: "p", label: "Concierge" }]);
    const rail = chatView(p as never).querySelector(".rail");
    chat.threads.set("p", [...chat.threads.get("p")!, { type: "sent", id: "m2", at: 2, text: "second", to: "p", label: "Concierge" }]);
    expect(chatView(p as never).querySelector(".rail")).toBe(rail);
    expect(chatView({ ...p, id: "q" } as never).querySelector(".rail")).not.toBe(rail);
  });
});

describe("what only the host sees", () => {
  it("marks the row of the host's iMessage, its answer, and their message that quotes it, and no other", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    app.state.role = "host";
    const at = Date.now();
    const sent = (id: string, text: string) => ({ type: "sent" as const, id, at, text, to: "p", label: "Concierge" });
    const reply = (id: string) => ({ type: "reply" as const, id, at, file: `${id}.md`, seq: null, is_final: true, text: "Booked." });
    const who = (name: string) => ({ name, project: "p" });
    const note = (id: string, about: string) => ({ type: "agent_chat" as const, id, at, from: who("Yoke"), to: who("you"), reply_to: about, text: "<!-- yoke:needs-answer -->\nNot picked up: your message waits." });
    chat.threads.set("p", [
      sent("i1", '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook the clinic'), reply("i1"),
      sent("q1", "<!-- yoke:imessage quoted Private. -->\nThanks"),
      sent("m1", "Ship it"), reply("m1"),
      note("n1", "i1"), note("n2", "m1"),
    ]);
    const view = chatView(p as never);
    expect([...view.querySelectorAll("[data-host-only]")].map((el) => el.getAttribute("data-msg"))).toEqual(["i1", "i1#0", "q1", "n1"]);
    expect(view.querySelector('[data-msg="n2"]')).not.toBeNull();
    const { agentMessage } = await import("./chatView");
    for (const [about, marked] of [["i1", true], ["m1", false]] as const) expect(agentMessage(p as never, note(`c-${about}`, about), false).matches("details[data-host-only]")).toBe(marked);
    const quoted = view.querySelector('[data-msg="q1"] .bubble')!.textContent;
    expect(quoted).toContain("Only you see this: it quotes your iMessage");
    expect(quoted).toContain("Thanks");
    expect(quoted).not.toContain("yoke:imessage");
  });
});

it("shows an agent's answer without the STATUS: DONE line it ends with", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  app.state.projects = [p];
  chat.threads.set("p", [
    { type: "sent", id: "m1", at: 1, text: "Show the total", to: "p", label: "Concierge" },
    { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: "The total shows.\n\nSTATUS: DONE" },
  ]);
  expect(chatView(p as never).querySelector('[data-msg="m1#0"] > .reply-body')!.textContent).toBe("The total shows.");
});

describe("a message to an Owner's own agent", () => {
  it("shows under it how it stands, only the newest, until the answer opens its thread", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    const line = (role: "me" | "note" | "bot", at: number, text: string) => ({ type: "bot" as const, id: "b1", at, alias: "finch", role, from: role === "me" ? "me" : "finch (Dana's agent)", text });
    const show = (...events: ReturnType<typeof line>[]) => {
      chat.threads.set("p", events);
      return [...chatView(p as never).querySelectorAll(".working.note")].map((n) => n.textContent);
    };
    const asked = line("me", 1, "@finch check the page");
    const waits = line("note", 2, "Waiting for Dana to approve this for finch.");
    const has = line("note", 3, "Dana's Mac has this for finch. The answer comes here.");
    expect(show(asked, waits)).toEqual(["Waiting for Dana to approve this for finch."]);
    expect(show(asked, waits, has)).toEqual(["Dana's Mac has this for finch. The answer comes here."]);
    expect(show(asked, waits, has, line("bot", 4, "It works."))).toEqual([]);
  });
});

describe("cancelling a message still being worked on", () => {
  const sent = { type: "sent", id: "m1", at: Date.now(), text: "Rewrite the relay", to: "p", label: "Concierge" } as const;

  it("puts a red trash button behind the working dots that cancels it", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    app.state.role = "host";
    chat.threads.set("p", [sent]);
    const cancelled = [sent, { type: "cancelled", id: "m1", at: Date.now() }];
    app.call.mockImplementation((async (cmd: string) => (cmd === "chat_cancel" ? cancelled : null)) as never);
    const view = chatView(p as never);
    const trash = view.querySelector<HTMLButtonElement>(".working .dots-cancel .cancel")!;
    expect(trash.getAttribute("aria-label")).toBe("Cancel this message");
    trash.click();
    // A second click while the first is in flight sends nothing more.
    trash.click();
    expect(chatView(p as never).querySelector<HTMLButtonElement>(".working .cancel")!.disabled).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect((app.call.mock.calls as unknown[][]).filter((c) => c[0] === "chat_cancel")).toHaveLength(1);
    expect(app.call).toHaveBeenCalledWith("chat_cancel", { id: "p", message: "m1" });
    const after = chatView(p as never);
    expect(after.querySelector(".working .dots")).toBeNull();
    expect(after.querySelector(".working.note.cancelled")?.textContent).toBe("Cancelled");
  });

  it("offers the trash on a message to a cook too", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    chat.threads.set("p", [{ ...sent, cook: "eng1" }]);
    app.call.mockImplementation((async () => [{ ...sent, cook: "eng1" }, { type: "cancelled", id: "m1", at: Date.now() }]) as never);
    const view = chatView(p as never);
    expect(view.querySelector(".working .dots")).not.toBeNull();
    view.querySelector<HTMLButtonElement>(".working .cancel")!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(app.call).toHaveBeenCalledWith("chat_cancel", { id: "p", message: "m1" });
    expect(chatView(p as never).querySelector(".working.note.cancelled")?.textContent).toBe("Cancelled");
  });

  it("offers no trash on someone else's message", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    chat.threads.set("p", [{ ...sent, author: { id: "g1", name: "Sam", role: "guest" } }]);
    const view = chatView(p as never);
    expect(view.querySelector(".working .dots")).not.toBeNull();
    expect(view.querySelector(".working .cancel")).toBeNull();
  });
});

describe("an answer the host alone sees", () => {
  it("says so once the channels are read, under that answer and not under one from before", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const q = { ...p, id: "host-only" };
    app.state.projects = [q];
    app.state.role = "host";
    const reply = (at: number, text: string) => ({ type: "reply", id: "m1", at, file: `${at}.md`, seq: null, is_final: true, text }) as const;
    chat.threads.set(q.id, [{ type: "sent", id: "m1", at: 1, text: "The plan", to: q.id, label: "Concierge" }, reply(10, "Early"), reply(60, "Late")]);
    const channels = { channels: [{ id: "general", name: "General", at: 0 }], placed: {}, host_only: { m1: 50 } };
    app.call.mockImplementation((async (cmd: string) => (cmd === "channels_list" ? channels : null)) as never);
    expect(chatView(q as never).querySelector(".host-only")).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    const notes = [...chatView(q as never).querySelectorAll(".host-only")];
    expect(notes.map((n) => n.textContent)).toEqual(["Only you can see this answer: an older Yoke didn't keep who its message was for."]);
    expect(notes[0].previousElementSibling?.querySelector(".reply-body")?.textContent).toBe("Late");
  });
});

describe("a message sent to several agents", () => {
  const sent = (at: number) => {
    const shared = { type: "sent" as const, at, text: "Check the relay", to: "p", group_id: "relay-check" };
    return [
      { ...shared, id: "to-build", label: "Build", cook: "build" },
      { ...shared, id: "to-ops", label: "Operations", cook: "ops" },
    ];
  };

  it("shows one bubble and can cancel one recipient while the other still waits", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const [build, ops] = sent(Date.now());
    app.state.projects = [p];
    chat.threads.set("p", [build, ops]);
    app.call.mockClear();
    app.call.mockImplementation((async (cmd: string) => cmd === "chat_cancel" ? [build, ops, { type: "cancelled", id: ops.id, at: Date.now() }] : null) as never);

    const view = chatView(p as never);
    expect(view.querySelectorAll(".msg.me")).toHaveLength(1);
    expect([...view.querySelectorAll(".working .cancel")].map((b) => b.getAttribute("aria-label"))).toEqual(["Cancel message to Build", "Cancel message to Operations"]);
    view.querySelector<HTMLButtonElement>('[aria-label="Cancel message to Operations"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(app.call).toHaveBeenCalledWith("chat_cancel", { id: "p", message: ops.id });
    const after = chatView(p as never);
    expect(after.querySelector(".working.cancelled")?.textContent).toBe("Cancelled for Operations");
    expect(after.querySelector('[aria-label="Cancel message to Build"]')).not.toBeNull();
  });

  it("marks only the addressed occurrence when code splits the same handle into two text runs", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const [build, ops] = sent(Date.now());
    app.state.projects = [p];
    const text = "touch`readme`@yoke and then @yoke";
    chat.threads.set("p", [{ ...build, text }, { ...ops, text }]);
    const view = chatView(p as never);
    expect([...view.querySelectorAll(".msg.me .bubble :is(.mention, .agent-pill)")].map((n) => n.textContent)).toEqual(["@yoke"]);
  });

  it("keeps literal mentions in links and image captions intact", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const [build, ops] = sent(Date.now());
    app.state.projects = [p];
    const text = "[Ask @yoke now](https://example.com)\n\n![Diagram by @yoke](data:image/png;base64,YQ==)";
    chat.threads.set("p", [{ ...build, text }, { ...ops, text }]);
    const bubble = chatView(p as never).querySelector(".msg.me .bubble");
    expect(bubble?.querySelector("[role=link]")?.textContent).toBe("Ask @yoke now");
    expect(bubble?.querySelector("img")?.alt).toBe("Diagram by @yoke");
    expect(bubble?.querySelector(".media-caption")?.textContent).toBe("Diagram by @yoke");
  });

  it("distinguishes cancellation controls for recipients that share a display name", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const [build, ops] = sent(Date.now());
    app.state.projects = [p];
    chat.threads.set("p", [build, { ...ops, label: build.label }]);
    const view = chatView(p as never);
    expect([...view.querySelectorAll(".working .cancel")].map((b) => b.getAttribute("aria-label"))).toEqual([
      "Cancel message to Build (@build)",
      "Cancel message to Build (@ops)",
    ]);
  });

  it("keeps a late recipient reply beneath its shared bubble when another message was sent", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const at = Date.now() - 1000;
    const [build, ops] = sent(at);
    app.state.projects = [p];
    const later = { type: "sent" as const, id: "later", to: "p", label: "AD", at: at + 100, text: "Another question" };
    chat.threads.set("p", [build, ops, later, { type: "reply", id: ops.id, at: at + 200, file: "ops.md", seq: null, is_final: true, text: "The relay is healthy." }]);

    const view = chatView(p as never);
    expect([...view.querySelectorAll(".msg[data-msg]")].map((node) => node.getAttribute("data-msg"))).toEqual([build.id, `${ops.id}#0`, later.id]);
  });

  it("names the agent who replied and asks only its unanswered sibling again", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const [build, ops] = sent(Date.now() - 11 * 60_000);
    app.state.projects = [p];
    chat.threads.set("p", [build, ops, { type: "reply", id: ops.id, at: Date.now(), file: "ops.md", seq: null, is_final: true, text: "The relay is healthy." }]);
    chat.stillAsking.set("p", new Set());
    app.call.mockClear();
    app.call.mockImplementation((async () => ({ type: "asked_again", id: build.id, at: Date.now(), resent: false })) as never);

    const view = chatView(p as never);
    expect(view.querySelector('[data-msg="to-ops#0"] .who b')?.textContent).toBe("Operations");
    const again = [...view.querySelectorAll<HTMLButtonElement>(".working button")].filter((b) => b.textContent?.includes("again"));
    expect(again.map((b) => b.textContent)).toEqual(["Ask Build again"]);
    again[0].click();
    await new Promise((r) => setTimeout(r, 0));
    expect(app.call).toHaveBeenCalledOnce();
    expect(app.call.mock.calls[0]).toEqual(["chat_ask_again", { id: "p", message: build.id, text: "Check the relay" }]);
  });
});

describe("a message Yoke says wasn't picked up", () => {
  it("isn't also shown as being worked on while its agent looks busy", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    app.state.role = "host";
    app.state.status = new Map([["p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "busy", active: null }] }]]);
    const sent = { type: "sent", id: "m1", at: Date.now(), text: "Fix the login page", to: "p", label: "Concierge" } as const;
    const yoke = { type: "agent_chat", at: Date.now(), from: { name: "Yoke", project: "p" }, to: { name: "you", project: "p" }, reply_to: "m1", is_final: false } as const;
    const note = { ...yoke, id: "not-picked-up-m1", text: "<!-- yoke:needs-answer -->\nNot picked up: Concierge isn't working on your message." } as const;
    const wait = (id = "m1") => chatView(p as never).querySelector(`.working[data-for="${id}"]`)!.textContent;
    // Busy may be on someone else's message: only a pickup note or a progress reply says it's this one.
    chat.threads.set("p", [sent]);
    expect(wait()).toMatch(/^Waiting for Concierge, who is busy, /);
    chat.threads.set("p", [sent, note]);
    expect(wait()).toMatch(/^Waiting for Concierge, \d/);
    const pickedUp = { ...yoke, id: "picked-up-m1", text: "Concierge has now picked up your message." } as const;
    const progress = { type: "reply", id: "m1", at: Date.now(), file: "m1.1.md", seq: 1, is_final: false, text: "Looking at it now" } as const;
    const ownLine = { ...yoke, id: "a1", from: { name: "Concierge", project: "p" }, file: "a1.md", text: "On it: checking the login page" } as const;
    for (const since of [pickedUp, progress, ownLine]) {
      chat.threads.set("p", [sent, note, since]);
      expect(wait(), since.type).toMatch(/^Concierge is working on it, /);
    }
    // Progress on m1 is stale once the lead has answered a later message: it may be busy on a third.
    const m2 = { ...sent, id: "m2", at: Date.now() + 1, text: "And the signup page" } as const;
    const m2Done = { type: "reply", id: "m2", at: Date.now() + 2, file: "m2.md", seq: null, is_final: true, text: "Signup is fixed." } as const;
    const m3 = { ...sent, id: "m3", at: Date.now() + 3, text: "Now the footer" } as const;
    chat.threads.set("p", [sent, progress, m2, m2Done, m3]);
    expect([...chatView(p as never).querySelectorAll<HTMLElement>(".working")].map((w) => w.dataset.for)).toEqual(["m1", "m3"]);
    for (const id of ["m1", "m3"]) expect(wait(id), id).toMatch(/^Waiting for Concierge, who is busy, /);
    // Idle or blocked again with no answer, the lead isn't working on it, but it did pick it up.
    for (const state of ["idle", "blocked"]) {
      app.state.status = new Map([["p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state, active: null }] }]]);
      chat.threads.set("p", [sent, progress]);
      expect(wait(), state).toMatch(/^Waiting for Concierge, \d/);
    }
    // Nothing on the message yet: idle, it still has to pick it up.
    chat.threads.set("p", [sent]);
    expect(wait()).toMatch(/^Waiting for Concierge to pick it up, /);
    // Yoke cut the ticket short: the lead may have started on it, so it isn't said to have to pick it up.
    const cutShort = { ...yoke, id: "cut-short-m1", text: "<!-- yoke:needs-answer -->\nConcierge isn't working on your message." } as const;
    for (const state of ["idle", "busy"]) {
      app.state.status = new Map([["p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state, active: null }] }]]);
      chat.threads.set("p", [sent, cutShort]);
      expect(wait(), state).toMatch(/^Waiting for Concierge, \d/);
    }
    app.state.status = new Map();
  });
});

describe("a message to a cook", () => {
  it("doesn't say an idle cook has yet to pick it up once it said something on it, or Yoke cut it short", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    app.state.role = "host";
    app.state.status = new Map([["p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "busy", active: null }, { name: "build", role: "cook", state: "idle", active: null }] }]]);
    const sent = { type: "sent", id: "m1", at: Date.now(), text: "Fix the login page", to: "p", label: "Concierge", cook: "build" } as const;
    const yoke = { type: "agent_chat", at: Date.now(), from: { name: "Yoke", project: "p" }, to: { name: "you", project: "p" }, reply_to: "m1", is_final: false } as const;
    const wait = () => chatView(p as never).querySelector(".working")!.textContent!.replace(/, \d.*/, "");
    try {
      chat.threads.set("p", [sent]);
      const name = wait().match(/^Waiting for (.+) to pick it up$/)?.[1];
      expect(name).toBeTruthy();
      const progress = { type: "reply", id: "m1", at: Date.now(), file: "m1.1.md", seq: 1, is_final: false, text: "Looking at it now" } as const;
      const pickedUp = { ...yoke, id: "picked-up-m1", text: "build has now picked up your message." } as const;
      const cutShort = { ...yoke, id: "cut-short-m1", text: "<!-- yoke:needs-answer -->\nbuild isn't working on your message." } as const;
      for (const since of [progress, pickedUp, cutShort]) {
        chat.threads.set("p", [sent, since]);
        expect(wait(), since.type === "reply" ? "progress" : since.id).toBe(`Waiting for ${name}`);
      }
      // Yoke's note that it wasn't picked up still says it has to be.
      chat.threads.set("p", [sent, progress, { ...yoke, id: "not-picked-up-m1", text: "<!-- yoke:needs-answer -->\nNot picked up: build isn't working on your message." }]);
      expect(wait()).toBe(`Waiting for ${name} to pick it up`);
    } finally {
      app.state.status = new Map();
    }
  });
});

describe("a message Yoke couldn't confirm was delivered", () => {
  it("says so only as a detail of its own waiting line, which claims nothing about its agent having it", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    app.state.role = "host";
    const words = "Yoke couldn't confirm that Concierge got this message. It may have arrived: check before sending it again.";
    const at = Date.now();
    const agents = (state: string) => new Map([["p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state, active: null }, { name: "build", role: "cook", state, active: null }] }]]);
    const line = () => chatView(p as never).querySelector<HTMLElement>('.working[data-for="m1"]')!;
    try {
      for (const cook of [undefined, "build"]) for (const state of ["idle", "busy"]) {
        const sent = { type: "sent", id: "m1", at, text: "Fix the login page", to: "p", label: "Concierge", ...(cook ? { cook } : {}) } as const;
        const note = { type: "posted", id: "n1", at, file: "send-unconfirmed-m1.md", text: `<!-- yoke:urgent -->\n${words}` } as const;
        app.state.status = agents(state);
        chat.threads.set("p", [sent, note]);
        const view = chatView(p as never);
        expect([...view.querySelectorAll(".msg[data-msg]")].map((m) => m.getAttribute("data-msg"))).toEqual(["m1"]);
        expect(view.textContent).not.toContain("couldn't confirm");
        const name = line().textContent!.match(/^Waiting for (\w+)(, who is busy)?, \d/)?.[1];
        expect(line().title).toBe(words.replace("Concierge", name!));
        // Its agent wrote something on it, so it did get it.
        chat.threads.set("p", [sent, note, { type: "reply", id: "m1", at, file: "m1.1.md", seq: 1, is_final: false, text: "Looking at it now" }]);
        expect(line().title).toBe("");
      }
      // So does a handoff's receipt, Yoke's line that it was picked up, asking again and cancelling.
      const sent = { type: "sent", id: "m1", at, text: "Fix the login page", to: "p", label: "Concierge" } as const;
      const note = { type: "posted", id: "n1", at, file: "send-unconfirmed-m1.md", text: words } as const;
      const hints = () => [...chatView(p as never).querySelectorAll<HTMLElement>("[title]")].filter((el) => el.title.includes("couldn't confirm")).length;
      chat.threads.set("p", [sent, note]);
      expect(hints()).toBe(1);
      for (const since of [
        { type: "reply", id: "m1", at, file: "m1.1.md", seq: 1, is_final: false, text: "<!-- yoke:front-desk-receipt -->Queued with @fern" },
        { type: "agent_chat", id: "picked-up-m1", at, from: { name: "Yoke", project: "p" }, to: { name: "you", project: "p" }, reply_to: "m1", is_final: false, text: "Concierge has now picked up your message." },
        { type: "asked_again", id: "m1", at, resent: true, ticket: "t2" },
        { type: "cancelled", id: "m1", at },
      ]) {
        chat.threads.set("p", [sent, note, since] as never);
        expect(hints(), since.type).toBe(0);
      }
      // Of several agents, only the one it may not have reached.
      chat.threads.set("p", [{ ...sent, group_id: "g", cook: "build", label: "build" }, { ...sent, id: "m2", group_id: "g", cook: "ops", label: "ops" }, note]);
      expect([...chatView(p as never).querySelectorAll<HTMLElement>(".working")].map((w) => [w.dataset.for, w.title !== ""])).toEqual([["m1", true], ["m2", false]]);
      // With no answer after a while, the person is told, and can ask again.
      chat.threads.set("p", [{ type: "sent", id: "m1", at: at - 11 * 60_000, text: "Fix the login page", to: "p", label: "Concierge" }, { type: "posted", id: "n1", at, file: "send-unconfirmed-m1.md", text: words }]);
      expect(line().textContent).toBe("No answer from Concierge after 10 minutes.Ask again");
      expect(line().title).toBe(words);
      // Also while Yoke still means to ask by itself: it can't, as long as the agent's Mac doesn't answer.
      chat.stillAsking.set("p", new Set(["m1"]));
      expect(line().textContent).toBe("No answer from Concierge after 10 minutes.Ask again");
      expect(line().title).toBe(words);
      // Once it has asked again, however long ago, it is still trying.
      chat.threads.set("p", [
        { type: "sent", id: "m1", at: at - 30 * 60_000, text: "Fix the login page", to: "p", label: "Concierge" },
        { type: "posted", id: "n1", at: at - 30 * 60_000, file: "send-unconfirmed-m1.md", text: words },
        { type: "asked_again", id: "m1", at: at - 11 * 60_000, resent: true, ticket: "t2", retry: 1 },
      ]);
      const asked = chatView(p as never).textContent;
      expect(asked).toContain("Still trying: retry 1 of 13");
      expect(asked).not.toMatch(/No answer|Ask again/);
    } finally {
      chat.stillAsking.set("p", new Set());
      app.state.status = new Map();
    }
  });
});

describe("what stays out of the chat when a message may not have arrived", () => {
  const words = "Yoke couldn't confirm that Concierge got this message. It may have arrived: check before sending it again.";
  const note = { type: "posted", id: "n1", at: 2, file: "send-unconfirmed-m1.md", text: words } as const;

  it("brings an Inbox card's own message to the chat only once it is long unanswered, to ask again", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { encodeCardChat } = await import("../cardChatLogic");
    app.state.projects = [p];
    app.state.role = "host";
    const said = (ago: number) => ({ type: "sent", id: "m1", at: Date.now() - ago, text: "Why now?", to: "p", label: "Concierge", context: encodeCardChat({ card: "ask:p:q", about: "A question" }) }) as const;
    const text = (...events: unknown[]) => { chat.threads.set("p", events as never); return chatView(p as never).textContent; };
    expect(text(said(60_000), note)).not.toContain("Why now?");
    expect(text(said(11 * 60_000))).not.toContain("Why now?");
    expect(text(said(11 * 60_000), note)).toContain("No answer from Concierge after 10 minutes.Ask again");
    expect(text(said(11 * 60_000), note, { type: "asked_again", id: "m1", at: Date.now(), resent: true, ticket: "t2" })).toContain("Why now?");
    // Taken to the chat already: the message that took it says it, once.
    const moved = { type: "sent", id: "mv", at: Date.now(), text: "Taking it here. Dana: Why now?", to: "p", label: "Concierge", context: encodeCardChat({ card: "ask:p:q", about: "A question", moved: ["m1"] }) };
    expect(text(said(11 * 60_000), note, moved)!.split("Why now?")).toHaveLength(2);
    expect(text(said(11 * 60_000), note, moved, { type: "cancelled", id: "mv", at: Date.now() })).toContain("No answer from Concierge after 10 minutes.Ask again");
    expect(text(said(11 * 60_000), note, { type: "reply", id: "m1", at: Date.now(), file: "m1.md", seq: null, is_final: true, text: "Because." })).not.toContain("Why now?");
  });

  it("brings an Inbox card's message that couldn't be sent to the chat at once, until it is answered", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { encodeCardChat } = await import("../cardChatLogic");
    app.state.projects = [p];
    app.state.role = "host";
    const at = Date.now() - 60_000;
    const said = { type: "sent", id: "m1", at, text: "Why now?", to: "p", label: "Concierge", context: encodeCardChat({ card: "ask:p:q", about: "A question" }) };
    const step = (state: string, attempt = 1) => ({ type: "delivery", id: "m1", at, attempt, state });
    const text = (...events: unknown[]) => { chat.threads.set("p", events as never); return chatView(p as never).textContent; };
    expect(text(said, step("saved"))).not.toContain("Why now?");
    expect(text(said, step("saved"), step("refused"))).toContain("Not sent to Concierge.Ask again");
    // While it goes again, and when that may or may not have worked.
    expect(text(said, step("saved"), step("refused"), step("sending", 2))).toContain("Why now?ReceivedSending to Concierge");
    expect(text(said, step("saved"), step("refused"), step("unconfirmed", 2))).toContain("Why now?");
    const again = [step("queued", 2), { type: "asked_again", id: "m1", at: Date.now(), resent: true, ticket: "t2" }];
    expect(text(said, step("saved"), step("refused"), ...again)).toContain("Why now?");
    expect(text(said, step("saved"), step("refused"), ...again, { type: "reply", id: "m1", at: Date.now(), file: "m1.md", seq: null, is_final: true, text: "Because." })).not.toContain("Why now?");
  });

  it("keeps a question asked in the Ask window in the chat once it couldn't be sent", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    app.state.role = "host";
    const at = Date.now() - 60_000;
    const asked = { type: "sent", id: "m1", at, text: "What is this?", to: "p", label: "Concierge", context: "[Selected in Yoke]\n- Button" };
    const step = (state: string, attempt = 1) => ({ type: "delivery", id: "m1", at, attempt, state });
    const text = (...events: unknown[]) => { chat.threads.set("p", events as never); return chatView(p as never).textContent; };
    expect(text(asked, step("saved"), step("queued"))).not.toContain("What is this?");
    expect(text(asked, step("saved"), step("refused"))).toContain("Not sent to Concierge.");
    expect(text(asked, step("saved"), step("refused"), step("sending", 2))).toContain("What is this?");
    expect(text(asked, step("saved"), step("refused"), step("queued", 2))).toContain("What is this?");
  });

  it("doesn't quote the note above a reply whose message isn't there", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { encodeReply } = await import("../replyLogic");
    app.state.projects = [p];
    chat.threads.set("p", [note, { type: "sent", id: "r1", at: 3, text: "Did it get there?", to: "p", label: "Concierge", context: encodeReply({ id: "n1", source: "posted|n1", from: "Concierge", text: words }) }] as never);
    const text = chatView(p as never).textContent;
    expect(text).toContain("Did it get there?");
    expect(text).not.toContain("couldn't confirm");
  });
});

describe("a message that is saved before it is sent", () => {
  afterEach(() => {
    app.state.status = new Map();
  });

  it("isn't said to be with its agent until it went, and says when it couldn't be sent", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    app.state.role = "host";
    app.state.status = new Map([["p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "busy", active: null }] }]]);
    const at = Date.now() - 1_000;
    const step = (state: string, attempt = 1) => ({ type: "delivery", id: "m1", at, attempt, state });
    const line = (...steps: object[]) => {
      chat.threads.set("p", [{ type: "sent", id: "m1", at, text: "Is the relay up?", to: "p", label: "Concierge" }, ...steps] as never);
      return [...chatView(p as never).querySelectorAll(".working")].map((w) => w.textContent!.replace(/, \d+ s$/, "")).at(-1);
    };
    expect(line(step("saved"))).toBe("Sending to Concierge");
    expect(line(step("saved"), step("sending"))).toBe("Sending to Concierge");
    expect(line(step("saved"), step("sending"), step("queued"))).toBe("Waiting for Concierge, who is busy");
    expect(line(step("saved"), step("refused"))).toBe("Not sent to Concierge.Ask againCancel");
    expect(line(step("saved"), step("refused"), step("queued", 2))).toBe("Waiting for Concierge, who is busy");
    // One sent before steps were kept.
    expect(line()).toBe("Waiting for Concierge, who is busy");
  });
});

describe("an invited person's message the lead has picked up", () => {
  it("isn't said to be queued behind someone else's, even once the lead goes idle", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    const sam = { id: "g1", name: "Sam", role: "guest" } as const;
    // This Mac joined Sam's way into the project, as the room's guest.
    (app.state as Record<string, unknown>).joined = [{ room: "p", member: "g1", name: "Sam", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox: [] }];
    const now = Date.now();
    const theirs = { type: "sent", id: "b", at: now - 60_000, text: "Ship it", to: "p", label: "Concierge", author: { id: "", name: "DROdio", role: "host" } } as const;
    const mine = { type: "sent", id: "c", at: now - 30_000, text: "Can I help?", to: "p", label: "Concierge", author: sam } as const;
    const progress = { type: "reply", id: "c", at: now, file: "c.1.md", seq: 1, is_final: false, text: "Looking at it now" } as const;
    const line = () => [...chatView(p as never).querySelectorAll(".working")].map((w) => w.textContent).at(-1);
    try {
      app.state.status = new Map([["p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null }] }]]);
      chat.threads.set("p", [theirs, mine]);
      expect(line()).toMatch(/^Queued behind DROdio's message, /);
      chat.threads.set("p", [theirs, mine, progress]);
      expect(line()).toMatch(/^Waiting for Concierge, \d/);
    } finally {
      delete (app.state as Record<string, unknown>).joined;
      app.state.status = new Map();
    }
  });
});

describe("an invited person's chat before the channel list comes", () => {
  it("says the list hasn't arrived where the channels go", async () => {
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    (app.state as Record<string, unknown>).joined = [{ room: "p", member: "g1", name: "Sam", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox: [], channels: null }];
    try {
      expect(chatView(p as never).querySelector(".thread-box > .channels")?.textContent).toContain("The channel list hasn't arrived yet");
    } finally {
      delete (app.state as Record<string, unknown>).joined;
    }
  });
});

describe("a host's message to a lead that is mid-turn", () => {
  afterEach(() => {
    app.state.status = new Map();
    delete (app.state as Record<string, unknown>).statusReadAt;
  });

  it("says at once that the lead has it and how much waits behind its turn, until a turn starts on it", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    app.state.role = "host";
    const now = Date.now();
    const sent = { type: "sent", id: "m1", at: now - 1_000, text: "Is the relay up?", to: "p", label: "Concierge" } as const;
    const lead = (state: string, queued?: number) => new Map([["p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state, active: null, queued }] }]]);
    const line = () => chatView(p as never).querySelector('.working[data-for="m1"]')!.textContent!.replace(/, \d+ s$/, "");
    chat.threads.set("p", [sent]);
    const readAt = (at: number) => ((app.state as Record<string, unknown>).statusReadAt = new Map([["p", at]]));

    // Read after the send: the swarm's count of tickets behind the lead's turn holds this one.
    readAt(now);
    app.state.status = lead("busy", 1);
    expect(line()).toBe("Waiting for Concierge, who is busy with 1 ticket waiting");
    app.state.status = lead("busy", 3);
    expect(line()).toBe("Waiting for Concierge, who is busy with 3 tickets waiting");
    app.state.status = lead("busy", 0);
    expect(line()).toBe("Waiting for Concierge, who is busy");
    // A read from before the send doesn't count this message yet, so it says nothing about the queue.
    readAt(now - 5_000);
    app.state.status = lead("busy", 1);
    expect(line()).toBe("Waiting for Concierge, who is busy");
    // An idle lead hasn't got to it: no line says it has it.
    readAt(now);
    app.state.status = lead("idle", 1);
    expect(line()).toBe("Waiting for Concierge to pick it up");
    // Once a turn starts on it, the line says so instead.
    app.state.status = lead("busy", 0);
    chat.threads.set("p", [sent, { type: "agent_chat", id: "picked-up-m1", at: now, from: { name: "Yoke", project: "p" }, to: { name: "you", project: "p" }, reply_to: "m1", is_final: false, text: "Concierge has now picked up your message." }] as never);
    expect(line()).toBe("Concierge is working on it");
  });
});

describe("the line under a waiting message", () => {
  // Every agent state against the last word on the message. `past`: the agent has answered a later
  // message since its progress; `past cut`: since Yoke's note that it cut the ticket short.
  const words = ["none", "progress", "picked up", "not picked up", "cut short", "past", "past cut"] as const;
  type Word = (typeof words)[number];
  const all = (line: string) => Object.fromEntries(words.map((w) => [w, line])) as Record<Word, string>;
  const [plain, busy, pick, on] = ["Waiting for X", "Waiting for X, who is busy", "Waiting for X to pick it up", "X is working on it"];
  const idle = { none: pick, progress: plain, "picked up": plain, "not picked up": pick, "cut short": plain, past: pick, "past cut": pick };
  const queued = "Queued behind DROdio's message";
  const grid: Record<string, Record<string, Record<Word, string>>> = {
    cook: { unknown: all(plain), gone: all("X isn't in this project's swarm any more"), busy: all(busy), idle, blocked: idle },
    lead: {
      unknown: all(plain),
      gone: all(plain),
      busy: { none: busy, progress: on, "picked up": on, "not picked up": plain, "cut short": plain, past: busy, "past cut": plain },
      idle,
      blocked: idle,
    },
    "lead, for an invited person behind someone else": {
      unknown: { ...all(queued), progress: plain, "picked up": plain, "cut short": plain },
      gone: { ...all(queued), progress: plain, "picked up": plain, "cut short": plain },
      busy: { ...all(queued), progress: on, "picked up": on, "cut short": plain },
      idle: { ...all(queued), progress: plain, "picked up": plain, "cut short": plain },
      blocked: { ...all(queued), progress: plain, "picked up": plain, "cut short": plain },
    },
  };

  it.each(Object.keys(grid))("says one true thing in every state: %s", async (to) => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const cook = to === "cook" ? { cook: "build" } : {};
    const guest = to.includes("invited");
    const sam = { id: "g1", name: "Sam", role: "guest" } as const;
    const now = Date.now();
    const sent = (id: string, at: number) => ({ type: "sent", id, at, text: id, to: "p", label: "X", ...cook, ...(guest ? { author: sam } : {}) }) as const;
    const ahead = { type: "sent", id: "m0", at: now - 60_000, text: "First", to: "p", label: "X", author: { id: "", name: "DROdio", role: "host" } } as const;
    const progress = { type: "reply", id: "m1", at: now, file: "m1.1.md", seq: 1, is_final: false, text: "Looking at it now" } as const;
    const yoke = (id: string, text: string) => ({ type: "agent_chat", id: `${id}-m1`, at: now, from: { name: "Yoke", project: "p" }, to: { name: "you", project: "p" }, reply_to: "m1", is_final: false, text }) as const;
    const cut = yoke("cut-short", "<!-- yoke:needs-answer -->\nX isn't working on your message.");
    const later = [sent("m2", now + 1), { type: "reply", id: "m2", at: now + 2, file: "m2.md", seq: null, is_final: true, text: "Done." }];
    const said: Record<Word, unknown[]> = {
      none: [],
      progress: [progress],
      "picked up": [yoke("picked-up", "X has now picked up your message.")],
      "not picked up": [yoke("not-picked-up", "<!-- yoke:needs-answer -->\nNot picked up: X isn't working on your message.")],
      "cut short": [cut],
      past: [progress, ...later],
      "past cut": [cut, ...later],
    };
    const name = to === "cook" ? "build" : "sous";
    const status = (state: string) => {
      if (state === "unknown") return new Map();
      const other = { name: "elm", role: "cook", state: "idle", active: null };
      const mine = { name, role: to === "cook" ? "cook" : "sous", state, active: null };
      return new Map([["p", { kitchen_id: "k", agents: state === "gone" ? [other] : [other, mine] }]]);
    };
    app.state.projects = [p];
    app.state.role = "host";
    if (guest) (app.state as Record<string, unknown>).joined = [{ room: "p", member: "g1", name: "Sam", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox: [] }];
    try {
      const got: typeof grid[string] = {};
      for (const state of Object.keys(grid[to])) {
        app.state.status = status(state);
        got[state] = {} as Record<Word, string>;
        for (const word of words) {
          chat.threads.set("p", [...(guest ? [ahead] : []), sent("m1", now - 30_000), ...said[word]] as never);
          const line = [...chatView(p as never).querySelectorAll(".working")].at(-1)!.textContent!.replace(/, \d.*/, "");
          got[state][word] = line.replace(/Concierge|Build(?!\w)|build/, "X");
        }
      }
      expect(got).toEqual(grid[to]);
    } finally {
      delete (app.state as Record<string, unknown>).joined;
      app.state.status = new Map();
    }
  });
});

describe("a sent message's attachments", () => {
  const pic = "data:image/png;base64,AAAA";
  const text = `Look\n\nAttached:\n- /private/var/folders/x/Shot-1.png\n\n![Shot-1.png](${pic})`;

  it("show the host a Finder link under their own picture, and a guest's file name as plain text", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    app.state.role = "host";
    const sent = { type: "sent", id: "m1", at: 1, text, to: "p", label: "Concierge" } as const;
    chat.threads.set("p", [sent]);
    let view = chatView(p as never);
    expect(view.querySelector("button.attach-caption")?.textContent).toBe("Shot-1.png");
    expect(view.textContent).not.toContain("/private");
    // A guest chose the path their message names: the host's Finder doesn't go there.
    chat.threads.set("p", [{ ...sent, author: { id: "g1", name: "Sam", role: "guest" } }]);
    view = chatView(p as never);
    expect(view.querySelector("button.attach-caption")).toBeNull();
    expect(view.querySelector(".attach-caption")?.textContent).toBe("Shot-1.png");
  });

  it("offer Edit sketch on the host's own sketch, also one copied to another Mac, and on nothing else", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    app.state.role = "host";
    const id = "01JF0000000000000000000001";
    const edits = (path: string, author?: object) => {
      chat.threads.set("p", [{ type: "sent", id: "m1", at: 1, text: `Look\n\nAttached:\n- ${path}\n\n![Make it blue](${pic})`, to: "p", label: "Concierge", ...(author ? { author } : {}) } as never]);
      const root = document.body.appendChild(document.createElement("main"));
      root.append(chatView(p as never));
      root.querySelector<HTMLButtonElement>(".attach-open")!.click();
      expect(document.querySelector(".image-scrim")).not.toBeNull();
      const edit = document.querySelector<HTMLButtonElement>(".viewer-edit");
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      root.remove();
      return edit;
    };
    expect(edits("/private/Shot-1.png")).toBeNull();
    // A guest chose the path their message names.
    expect(edits(`/store/sketches/Sketch-${id}.png`, { id: "g1", name: "Sam", role: "guest" })).toBeNull();
    expect(edits(`/tmp/yoke-attach-01JF000000000000000000000A-Sketch-${id}.png`)?.textContent).toBe("Edit sketch");
    app.call.mockClear();
    edits(`/store/sketches/Sketch-${id}.png`)!.click();
    expect(app.call).toHaveBeenCalledWith("sketch_scene", { id: "p", sketch: id });
    await vi.waitFor(async () => expect((await import("./inlineSketch")).inlineSketch("p")).not.toBeNull());
    (await import("./attachments")).resetAttachments();
  });

  it("keep focus on a file name through a redraw, and don't take it back once it moved", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    app.state.role = "host";
    chat.threads.set("p", [{ type: "sent", id: "m1", at: 1, text, to: "p", label: "Concierge" }]);
    const { keepingFocus } = await import("../dom");
    const root = document.body.appendChild(document.createElement("main"));
    // As main.ts's render() does: the whole window is rebuilt inside keepingFocus.
    const redraw = async () => {
      keepingFocus(() => root.replaceChildren(chatView(p as never)));
      await new Promise((r) => setTimeout(r, 0));
    };
    await redraw();
    const first = root.querySelector<HTMLButtonElement>("button.attach-caption")!;
    first.focus();
    // A redraw that draws the message the same leaves its name, and the focus, where they are.
    await redraw();
    expect(root.querySelector("button.attach-caption")).toBe(first);
    expect(document.activeElement).toBe(first);
    // One that changes the message draws it anew: focus goes to the new name.
    chat.threads.set("p", [{ type: "sent", id: "m1", at: 1, text: text.replace("Look", "Look here"), to: "p", label: "Concierge" }]);
    await redraw();
    expect(root.querySelector("button.attach-caption")).not.toBe(first);
    expect(document.activeElement?.classList.contains("attach-caption")).toBe(true);
    const other = document.body.appendChild(document.createElement("button"));
    other.focus();
    await redraw();
    expect(document.activeElement).toBe(other);
    // A click away that leaves the name in place: focus stays on the page, not the name.
    root.querySelector<HTMLButtonElement>("button.attach-caption")!.focus();
    (document.activeElement as HTMLElement).blur();
    await redraw();
    expect(document.activeElement).toBe(document.body);
    // A name that had focus and left with its thread doesn't take focus when it is drawn again.
    root.querySelector<HTMLButtonElement>("button.attach-caption")!.focus();
    keepingFocus(() => root.replaceChildren());
    await redraw();
    expect(document.activeElement).toBe(document.body);
    root.remove();
    other.remove();
  });

  it("give focus back to the picture last shown large, though the message was drawn anew meanwhile or right after", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { keepingFocus } = await import("../dom");
    app.state.projects = [p];
    app.state.role = "host";
    const path = "/private/var/folders/x/Shot-1.png";
    const sent = (words: string) => `${words}\n\nAttached:\n- ${path}\n- ${path}\n\n![Shot-1.png](${pic})\n\n![Shot-1.png](${pic})`;
    const inWords = (words: string) => `${words}\n\n![Pier](${pic})\n\n![Boat](${pic})`;
    const root = document.body.appendChild(document.createElement("main"));
    const key = (name: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
    for (const [text, buttons] of [[sent, ".attach-open"], [inWords, ".message-image"]] as const) {
      const draw = (words: string) => {
        chat.threads.set("p", [{ type: "sent", id: "m1", at: 1, text: text(words), to: "p", label: "Concierge" }]);
        keepingFocus(() => root.replaceChildren(chatView(p as never)));
      };
      const pictures = () => [...root.querySelectorAll<HTMLButtonElement>(buttons)];
      draw("Look");
      expect(pictures()).toHaveLength(2);
      const was = pictures()[1];
      pictures()[0].click();
      key("ArrowRight");
      draw("Look here");
      expect(pictures()[1]).not.toBe(was);
      key("Escape");
      expect(document.querySelector(".image-scrim")).toBeNull();
      expect(document.activeElement).toBe(pictures()[1]);
      draw("Look here again");
      expect(document.activeElement).toBe(pictures()[1]);
    }
    root.remove();
  });

  it("give focus back in the copy of the message the picture was opened from: the channel, its thread, or the agents' log", async () => {
    const { chat } = await import("../chat");
    const { chatView, threadMessages } = await import("./chatView");
    const { agentChatLogPanel, openAgentChatLog } = await import("./agentChatLogPanel");
    app.state.projects = [p];
    app.state.role = "host";
    const pictures = (words: string) => `${words}\n\n![Pier](${pic})\n\n![Boat](${pic})`;
    const who = (name: string) => ({ name, project: "p" });
    const ask = "<!-- yoke:needs-answer -->\n";
    const set = (words: string) => chat.threads.set("p", [
      { type: "sent", id: "m1", at: 1, text: pictures(words), to: "p", label: "Concierge" },
      { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: words },
      { type: "agent_chat", id: "line", at: 3, from: who("gull"), to: who("tern"), text: pictures(words) },
      { type: "agent_chat", id: "asks", at: 4, from: who("gull"), to: who("you"), text: ask + pictures(words) },
    ]);
    const [channel, thread, log] = [0, 1, 2].map(() => document.body.appendChild(document.createElement("main")));
    openAgentChatLog("p");
    const draw = (words: string) => {
      set(words);
      channel.replaceChildren(chatView(p as never));
      thread.replaceChildren(...threadMessages(p as never, "m1")!.top);
      log.replaceChildren(agentChatLogPanel(p as never)!);
    };
    draw("Look");
    const line = log.querySelector<HTMLDetailsElement>('details[data-msg="line"]')!;
    line.open = true;
    line.ontoggle!(new Event("toggle") as never);
    let n = 0;
    for (const [at, id] of [[channel, "m1"], [thread, "m1"], [log, "line"], [log, "asks"], [channel, "asks"]] as const) {
      const boat = () => at.querySelectorAll<HTMLElement>(`[data-msg="${id}"] .message-image`)[1];
      const was = boat();
      was.click();
      draw(`Look again ${++n}`);
      expect(boat()).not.toBe(was);
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(document.activeElement, id).toBe(boat());
    }
    for (const el of [channel, thread, log]) el.remove();
  });

  it("keep focus on the second of two pictures of the same file, not the first", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { keepingFocus } = await import("../dom");
    app.state.projects = [p];
    app.state.role = "host";
    const twice = `Look\n\nAttached:\n- /private/var/folders/x/Shot-1.png\n- /private/var/folders/x/Shot-1.png\n\n![Shot-1.png](${pic})\n\n![Shot-1.png](${pic})`;
    chat.threads.set("p", [{ type: "sent", id: "m1", at: 1, text: twice, to: "p", label: "Concierge" }]);
    const root = document.body.appendChild(document.createElement("main"));
    keepingFocus(() => root.replaceChildren(chatView(p as never)));
    const names = () => [...root.querySelectorAll<HTMLButtonElement>("button.attach-caption")];
    expect(names().length).toBe(2);
    names()[1].focus();
    keepingFocus(() => root.replaceChildren(chatView(p as never)));
    expect(document.activeElement).toBe(names()[1]);
    root.remove();
  });
});

describe("the user's own message bubble", () => {
  it("renders Markdown, keeping @-mentions and links", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    const text = "Please **ship it** with `npm test`, ask @yoke\n\n- one\n- two\n\nSee https://yoke.is";
    chat.threads.set("p", [{ type: "sent", id: "m1", at: 1, text, to: "p", label: "Concierge" }]);
    const bubble = chatView(p as never).querySelector(".msg.me .bubble")!;
    expect(bubble.querySelector("strong")?.textContent).toBe("ship it");
    expect(bubble.querySelector("code")?.textContent).toBe("npm test");
    expect([...bubble.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["one", "two"]);
    expect(bubble.querySelector(":is(.mention, .agent-pill)")?.textContent).toBe("@yoke");
    expect(bubble.querySelector("a")?.getAttribute("data-href")).toBe("https://yoke.is");
    expect(bubble.textContent).not.toContain("**");
    // Underscores in a name are not emphasis.
    chat.bots = { ...chat.bots, aliases: { my_agent_name: "c1" } };
    chat.threads.set("p", [{ type: "sent", id: "m2", at: 1, text: "ask @my_agent_name about snake_case_id", to: "p", label: "Concierge" }]);
    const named = chatView(p as never).querySelector(".msg.me .bubble")!;
    expect([named.querySelector(":is(.mention, .agent-pill)")?.textContent, named.querySelector("em")]).toEqual(["@my_agent_name", null]);
    // The copy button still copies the text as typed.
    expect(bubble.closest(".msg")!.querySelector(":scope > .who .copy")).not.toBeNull();
  });
});

it("draws a clickable agent mention next to a role badge in a reply", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  app.state.projects = [p];
  app.state.status.set(p.id, { agents: [{ name: "aspen", role: "cook", state: "idle", active: null, backend: "claude" }] });
  const text = "[R] @aspen had built it. Ask @aspen. Email team@aspen.dev. Keep `@aspen` literal.";
  chat.threads.set(p.id, [
    { type: "sent", id: "arci", at: 1, text: "Who built it?", to: p.id, label: "Concierge" },
    { type: "reply", id: "arci", at: 2, text, file: "arci.md", seq: null, is_final: true },
  ]);
  try {
    const reply = chatView(p as never).querySelector('[data-msg^="arci#"]')!;
    expect(reply.querySelector(".arci-r")?.getAttribute("title")).toBe("Responsible");
    expect(reply.querySelector(".arci-r + button.agent-pill[data-agent=aspen]")?.textContent).toBe("@aspen");
    expect([...reply.querySelectorAll(".agent-pill")].map((pill) => pill.textContent)).toEqual(["@aspen", "@aspen"]);
    expect(reply.querySelector("code")?.textContent).toBe("@aspen");
    expect(reply.textContent).toContain("team@aspen.dev");
  } finally {
    app.state.status.delete(p.id);
  }
});

describe("a bot's answer", () => {
  it("says via Plow only while its alias still reaches a Plow chat", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    const answer = (alias: string) => [
      { type: "bot", id: `b-${alias}`, at: 1, alias, role: "me", from: "me", text: `@${alias} hi` },
      { type: "bot", id: `b-${alias}`, at: 2, alias, role: "bot", from: "Grok", text: "Hello." },
    ];
    chat.bots = { aliases: { plowed: "cht_a" }, plow_home: null };
    chat.threads.set("p", [...answer("plowed"), ...answer("gone")] as never);
    const who = [...chatView(p as never).querySelectorAll(".msg:not(.me) .who")].map((w) => w.textContent);
    expect(who).toHaveLength(2);
    expect(who[0]).toContain("via Plow");
    expect(who[1]).not.toContain("via Plow");
  });
});

describe("Run in terminal on a reply's command blocks", () => {
  const reply = (text: string) => [
    { type: "sent", id: "m9", at: 1, text: "how do I test?", to: "p", label: "Concierge" },
    { type: "reply", id: "m9", at: 2, file: "r1", seq: 1, is_final: true, text },
  ];
  const view = async (text: string) => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    chat.threads.set("p", reply(text) as never);
    return chatView(p as never);
  };

  it("sits beside the copy button on shell and unlabelled blocks only", async () => {
    app.state.role = "host";
    const v = await view("Run:\n```sh\nnpm test\n```\nor\n```\nnpm run build\n```\nThe config:\n```json\n{}\n```");
    const blocks = [...v.querySelectorAll(".code-block")];
    expect(blocks.map((b) => !!b.querySelector(".code-run"))).toEqual([true, true, false]);
    expect(blocks[0].querySelector(".code-run")!.getAttribute("aria-label")).toBe("Run in terminal (pastes it; you press Return)");
  });
});

describe("a message's More menu", () => {
  it("labels desktop handoffs as drafts, explains the destinations, and hands over the selected text", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    chat.threads.set("p", [
      { type: "sent", id: "m1", at: 1, text: "ship it?", to: "p", label: "Concierge" },
      { type: "reply", id: "m1", at: 2, file: "a.md", seq: null, is_final: true, text: "Yes, **today**." },
    ]);
    app.call.mockClear();
    app.call.mockImplementation((async () => ({ prefilled: true })) as never);
    const view = chatView(p as never);
    document.body.append(view);
    try {
      const menus = [...view.querySelectorAll<HTMLDetailsElement>("details.msg-menu")];
      expect(menus.length).toBe(2);
      menus[0].open = true; menus[0].dispatchEvent(new Event("toggle"));
      expect([...menus[0].querySelectorAll("button[data-app]")].map((b) => b.textContent)).toEqual(["Grok", "Codex"]);
      expect(menus[0].querySelector('button[aria-label="Draft in Grok"]')?.getAttribute("title")).toContain("clipboard");
      menus[0].open = true;
      menus[0].querySelector<HTMLButtonElement>('button[data-app="grok"]')!.click();
      expect(menus[0].open).toBe(false);
      menus[1].querySelector<HTMLButtonElement>('button[data-app="codex"]')!.click();
      const opened = () => (app.call.mock.calls as unknown[][]).filter((c) => c[0] === "open_in_app");
      await vi.waitFor(() => expect(opened()).toHaveLength(2));
      expect(opened()).toEqual([
        ["open_in_app", { app: "grok", text: "ship it?" }],
        ["open_in_app", { app: "codex", text: "Yes, **today**." }],
      ]);
      // A click elsewhere closes an open menu; so do Escape and tabbing out.
      menus[1].open = true;
      document.body.click();
      expect(menus[1].open).toBe(false);
      menus[1].open = true;
      menus[1].querySelector("button.item")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(menus[1].open).toBe(false);
      menus[1].open = true;
      // Pressing an item in WebKit blurs to nothing: the menu stays for the click.
      menus[1].dispatchEvent(new FocusEvent("focusout", { relatedTarget: null }));
      expect(menus[1].open).toBe(true);
      menus[1].dispatchEvent(new FocusEvent("focusout", { relatedTarget: document.body }));
      expect(menus[1].open).toBe(false);
      expect(menus[1].querySelector("button.item")!.getAttribute("role")).toBe("menuitem");
    } finally {
      view.remove();
      app.call.mockReset();
    }
  });
});

describe("a message whose image loaded by reference", () => {
  const PNG = "data:image/png;base64,iVBORw0KGgo=";
  const REF = `yoke-image:p.120.0.${PNG.length}.900.2`;
  const thread = [
    { type: "sent", id: "m1", at: 1, text: "show me", to: "p", label: "Concierge" },
    { type: "reply", id: "m1", at: 2, file: "a.md", seq: null, is_final: true, text: `Here:\n![shot](${REF})` },
  ];
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("copies the image itself, not the reference", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    chat.threads.set("p", thread as never);
    app.call.mockImplementation((async (cmd: string) => (cmd === "chat_image" ? PNG : null)) as never);
    const written: Promise<Blob>[] = [];
    vi.stubGlobal("ClipboardItem", class { constructor(items: Record<string, Promise<Blob>>) { written.push(items["text/plain"]); } });
    Object.defineProperty(navigator, "clipboard", { value: { write: vi.fn(async () => {}), writeText: vi.fn(async () => {}) }, configurable: true });
    try {
      const copies = [...chatView(p as never).querySelectorAll<HTMLButtonElement>("button.copy")];
      copies.at(-1)!.click();
      await tick();
      expect(written).toHaveLength(1);
      expect(await (await written[0]).text()).toBe(`Here:\n![shot](${PNG})`);
    } finally {
      vi.unstubAllGlobals();
      app.call.mockReset();
    }
  });

  it("drafts the image itself in another app", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    chat.threads.set("p", thread as never);
    app.call.mockImplementation((async (cmd: string) => (cmd === "chat_image" ? PNG : { prefilled: true })) as never);
    const view = chatView(p as never);
    document.body.append(view);
    try {
      [...view.querySelectorAll<HTMLDetailsElement>("details.msg-menu")].at(-1)!.querySelector<HTMLButtonElement>("button")!.click();
      await tick();
      await tick();
      expect(app.call).toHaveBeenCalledWith("open_in_app", { app: "grok", text: `Here:\n![shot](${PNG})` });
    } finally {
      view.remove();
      app.call.mockReset();
    }
  });
});

describe("an agent citing its earlier message", () => {
  it("shows the msg id as a pill that opens that message", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    const first = "01M9YHTR0XYR33CZX85Q80BES1";
    chat.threads.set("p", [
      { type: "posted", id: first, at: 1, file: "research.md", text: "Research finished." },
      { type: "posted", id: "01M9YHTR0XYR33CZX85Q80BES2", at: 2, file: "follow-up.md", text: `As I said in msg-${first}, it's done.` },
    ]);
    app.setView.mockClear();
    const view = chatView(p as never);
    const pill = [...view.querySelectorAll<HTMLButtonElement>(".msg-pill")].find((b) => b.textContent === `msg-${first.slice(-7)}`);
    expect(pill).toBeDefined();
    pill!.click();
    expect(app.setView).toHaveBeenCalledWith("chat");
    // The next draw lands on the message the pill names: a posted message is drawn as its reply.
    const again = chatView(p as never);
    expect(again.querySelector(`[data-msg="${first}#0"]`)?.classList.contains("shown")).toBe(true);
  });
});

describe("reply controls", () => {
  it("offers Copy and More, with Reply first in More, on asks and answers, and quotes nothing that is in the same thread", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { encodeReply } = await import("../replyLogic");
    app.state.projects = [p];
    const ref = { id: "source", source: "message|source", from: "Host", text: "Original words" };
    chat.threads.set("p", [
      { type: "sent", id: "source", at: 1, text: ref.text, to: "p", label: "AD" },
      { type: "reply", id: "source", at: 2, file: "answer.md", seq: null, is_final: true, text: "Answer words" },
      { type: "sent", id: "response", at: 3, text: "My response", context: encodeReply(ref), to: "p", label: "AD" },
    ]);
    const view = chatView(p as never);
    for (const key of ["source", "source#0"]) {
      const message = view.querySelector(`[data-msg="${key}"]`)!;
      const copy = message.querySelector('.copy')!;
      // Reply is its own button right after Copy, then the More menu.
      const reply = copy.nextElementSibling as HTMLButtonElement;
      expect([reply.className, reply.getAttribute("aria-label")]).toEqual(["message-reply", "Reply in thread"]);
      const menu = reply.nextElementSibling as HTMLDetailsElement;
      expect(menu.className).toBe("msg-menu");
      menu.open = true;
      menu.dispatchEvent(new Event("toggle"));
      expect(menu.querySelector(".items")!.firstElementChild?.className).toBe("message-menu-id");
      expect(menu.querySelector(".message-reply")).toBeNull();
      expect(message.querySelector('.message-menu-id .msg-pill')).not.toBeNull();
    }
    expect(view.querySelector('[data-msg="response"] .reply-quote')).toBeNull();
    // A quote of a message that isn't here has no thread to be in, so it still says what it answers.
    chat.threads.set("p", [{ type: "sent", id: "response", at: 3, text: "My response", context: encodeReply(ref), to: "p", label: "AD" }]);
    const quote = chatView(p as never).querySelector('.thread [data-msg="response"] .reply-quote')!;
    expect(quote.textContent).toContain(ref.text);
    expect(quote.nextElementSibling?.className).toBe("bubble");
  });
});

it("folds project facts without dropping them and keeps them open across redraw", async () => {
  const { chatView } = await import("./threadTestHelpers");
  const { chat } = await import("../chat");
  const project = { ...p, id: "facts-copy" };
  app.state.projects = [project]; app.state.role = "host"; app.state.beads.set(project.id, true);
  chat.threads.set(project.id, []);
  const view = chatView(project as never); document.body.append(view);
  let next: HTMLElement | undefined;
  try {
    const details = view.querySelector<HTMLDetailsElement>(".project-facts")!;
    expect(details).not.toBeNull(); expect(details.open).toBe(false);
    expect(details.textContent).toContain("Folder/y");
    details.open = true; details.dispatchEvent(new Event("toggle"));
    next = chatView(project as never);
    expect(next.querySelector<HTMLDetailsElement>(".project-facts")!.open).toBe(true);
  } finally { view.remove(); next?.remove(); }
});

it("shows the project's ID with a copy button and opens Local web from project facts", async () => {
  const { chatView } = await import("./chatView");
  const { chat } = await import("../chat");
  const project = { ...p, id: "01PROJECTID" };
  app.state.projects = [project]; app.state.role = "host"; app.state.beads.set(project.id, true);
  chat.threads.set(project.id, []);
  app.call.mockClear();
  const view = chatView(project as never);
  const facts = view.querySelector(".facts")!;
  expect(facts.querySelector(".project-id")?.textContent).toBe("01PROJECTID");
  expect(facts.querySelector('button.copy[aria-label="Copy the project ID"]')).not.toBeNull();
  facts.querySelector<HTMLButtonElement>("button.local-web-plow")!.click();
  facts.querySelector<HTMLButtonElement>("button.local-web-yoke")!.click();
  expect(app.call).toHaveBeenCalledWith("open_local_web", { id: "01PROJECTID", plow: true });
  expect(app.call).toHaveBeenCalledWith("open_local_web", { id: "01PROJECTID", plow: false });
});

it("shows the project's saved environment in project facts to its host", async () => {
  const { chatView } = await import("./chatView");
  const { chat } = await import("../chat");
  const environment = (id: string, storage?: object) => {
    const project = { ...p, id, storage };
    app.state.projects = [project]; app.state.beads.set(id, true);
    chat.threads.set(id, []);
    const terms = [...chatView(project as never).querySelectorAll(".facts dt")];
    return terms.find((dt) => dt.textContent === "Environment")?.nextElementSibling?.textContent;
  };
  const providers = { tasks: "beads", memories: "beads", chat: "jsonl" };
  app.state.role = "host";
  expect(environment("01STAGING", { ...providers, environment: "staging" })).toBe("Staging");
  expect(environment("01PROD", { ...providers, environment: "prod" })).toBe("Prod");
  expect(environment("01UNLABELED")).toBe("Local (dev)");
});

it("keeps missing task-database setup visible in project facts", async () => {
  const { chatView } = await import("./threadTestHelpers");
  const { chat } = await import("../chat");
  const project = { ...p, id: "facts-setup" };
  app.state.projects = [project]; app.state.role = "host"; app.state.beads.set(project.id, false);
  chat.threads.set(project.id, []);
  const view = chatView(project as never);
  expect(view.querySelector<HTMLDetailsElement>(".project-facts")!.open).toBe(true);
  expect([...view.querySelectorAll(".facts button")].some((b) => b.textContent === "Run bd init")).toBe(true);
});

it("keeps task-tracking errors visible instead of folding them", async () => {
  const { chatView } = await import("./threadTestHelpers");
  const { chat } = await import("../chat");
  const project = { ...p, id: "facts-error" };
  app.state.projects = [project]; app.state.role = "host";
  app.state.beads.set(project.id, { kind: "failed", message: "Permission refused" });
  chat.threads.set(project.id, []);
  const view = chatView(project as never);
  expect(view.querySelector<HTMLDetailsElement>(".project-facts")!.open).toBe(true);
  expect(view.querySelector(".facts")!.textContent).toContain("can't check: Permission refused");
});

it("keeps project facts as the click left them when a redraw comes before the browser's toggle", async () => {
  const { chatView } = await import("./chatView");
  const { chat } = await import("../chat");
  const project = { ...p, id: "facts-click" };
  app.state.projects = [project]; app.state.role = "host"; app.state.beads.set(project.id, true);
  chat.threads.set(project.id, []);
  let view = chatView(project as never); document.body.append(view);
  // Browsers send toggle in a later task than the click, by when the redraw has replaced the fold.
  const late = (e: Event) => e.stopImmediatePropagation();
  document.addEventListener("toggle", late, true);
  try {
    for (const open of [true, false]) {
      view.querySelector<HTMLElement>(".project-facts > summary")!.click();
      const next = chatView(project as never);
      view.replaceWith(next); view = next;
      expect(view.querySelector<HTMLDetailsElement>(".project-facts")!.open).toBe(open);
    }
  } finally { document.removeEventListener("toggle", late, true); view.remove(); }
});

describe("a project with an empty chat", () => {
  it("shows no examples to ask where there is no Concierge to ask", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { resetClosedBanners } = await import("./bannerClose");
    resetClosedBanners();
    const alone = { ...p, id: "alone", kitchen: { host: "local", name: "no-swarm:alone" } };
    app.state.projects = [alone];
    app.state.role = "host";
    chat.threads.set(alone.id, []);
    const start = () => chatView(alone as never).querySelector(".chat-start")!;
    expect([start().querySelector("h2")!.textContent, start().querySelector(".chat-guide")]).toEqual(["Say something to the people here", null]);
    // With agents of its own it has them.
    alone.kitchen.name = "alone";
    expect(start().querySelector(".chat-guide")).not.toBeNull();
  });

  it("starts with what the Concierge does and examples that fill the message box, until hidden for good", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { EXAMPLES } = await import("./firstChatGuide");
    const { resetClosedBanners } = await import("./bannerClose");
    const fresh = { ...p, id: "guided" };
    const other = { ...p, id: "guided-2", chief: "Ada" };
    app.state.projects = [fresh, other];
    app.state.role = "host";
    chat.threads.set(fresh.id, []);
    chat.threads.set(other.id, []);
    app.call.mockClear();
    const draw = (project: object = fresh) => { document.body.replaceChildren(chatView(project as never)); return document.body.querySelector<HTMLElement>(".chat-guide"); };
    const box = () => document.body.querySelector<HTMLElement & { value: string }>(".composer-wrap .vc-text")!;
    const press = (n: number) => draw()!.querySelectorAll<HTMLButtonElement>("li button")[n].click();
    expect(draw()!.querySelector("p")!.textContent).toBe("The Concierge takes what you ask for, gets other agents to help when the work needs it, and tells you when it's done.");
    expect([...draw()!.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "What's in this project so far? Explain it in plain words.",
      "Help me decide what to make first. Ask me a few questions, one at a time.",
      "Make a simple web page about me and show me a picture of it.",
      "What can you and the other agents do for me? Give me three examples.",
    ]);
    press(0);
    // The one message box may still be moving here from another project, and takes the example along.
    await vi.waitFor(() => expect(box().value).toBe(EXAMPLES[0]));
    // Another takes the place of one left as it was, and never of the person's own words.
    press(1);
    expect(box().value).toBe(EXAMPLES[1]);
    box().value = "Fix the login page";
    press(2);
    expect(box().value).toBe(`Fix the login page\n\n${EXAMPLES[2]}`);
    press(3);
    expect(box().value).toBe(`Fix the login page\n\n${EXAMPLES[3]}`);
    // One the person changed is theirs.
    box().value = `${EXAMPLES[3]} Keep it short.`;
    press(0);
    expect(box().value).toBe(`${EXAMPLES[3]} Keep it short.\n\n${EXAMPLES[0]}`);
    expect((app.call.mock.calls as unknown[][]).filter(([cmd]) => /send/.test(String(cmd)))).toEqual([]);
    box().value = "";
    // The first message takes it away.
    chat.threads.set(fresh.id, [{ type: "sent", id: "m1", at: 1, text: "hi", to: fresh.id, label: "Concierge" }]);
    expect(draw()).toBeNull();
    chat.threads.set(fresh.id, []);
    draw()!.querySelector<HTMLButtonElement>('[aria-label="Hide these examples for good"]')!.click();
    expect(draw()).toBeNull();
    // Hidden in every project, also once the window has forgotten and only what was saved is left.
    resetClosedBanners();
    expect(draw(other)).toBeNull();
    expect(document.body.querySelector(".chat-start h2")?.textContent).toBe("Ask Ada for something");
    localStorage.removeItem("yoke.dismissed-banners");
    expect(draw(other)!.querySelector("p")!.textContent).toMatch(/^Ada takes what you ask for/);
    document.body.replaceChildren();
  });

  it("offers the host only Invite people, and until the relay answers says when it will", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    app.state.role = "host";
    chat.threads.set("p", []);
    (await import("./bannerClose")).closeBanner("first-chat-guide", "first-chat-guide");
    const start = () => chatView(p as never).querySelector(".chat-start");
    const labels = () => [...start()!.querySelectorAll("button")].map((b) => b.textContent);
    expect(start()?.querySelector("h2")?.textContent).toBe("Ask the Concierge for something");
    expect(labels()).toEqual([]);
    // relayUp is false until the first check answers too, so the line can't claim sharing is down.
    expect(start()?.querySelector("p")?.textContent).toBe("Type below. You can invite people once Yoke connects to sharing.");
    (app.state as { relayUp?: boolean }).relayUp = true;
    expect(labels()).toEqual(["Invite people"]);
    expect(start()!.querySelector("button")!.classList.contains("primary")).toBe(true);
    expect(start()?.querySelector("p")?.textContent).toBe("Type below, or invite people.");
    Object.assign(app.state, { role: "guest", joined: [{ room: "r", name: "Sam", access: "member", admitted: true, outbox: [] }] });
    expect(start()).toBeNull();
    Object.assign(app.state, { role: "host", joined: [] });
    chat.threads.set("p", [{ type: "sent", id: "m1", at: 1, text: "hi", to: "p", label: "Concierge" }]);
    expect(start()).toBeNull();
    // Before the thread has loaded, an empty chat isn't known yet.
    chat.threads.delete("p");
    expect(start()).toBeNull();
    (app.state as { relayUp?: boolean }).relayUp = false;
  });
});

describe("deleting a message from its menu", () => {
  const sent = (at: number) => {
    const shared = { type: "sent" as const, at, text: "Check the relay", to: "p", group_id: "relay-check" };
    return [
      { ...shared, id: "to-build", label: "Build", cook: "build" },
      { ...shared, id: "to-ops", label: "Operations", cook: "ops" },
    ];
  };
  const menuOf = (view: HTMLElement) => {
    const menu = view.querySelector<HTMLDetailsElement>(".msg.me details.msg-menu")!;
    menu.open = true;
    menu.dispatchEvent(new Event("toggle"));
    return menu;
  };

  it("removes it for every agent it went to, and the bubble with it", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const [build, ops] = sent(Date.now());
    app.state.projects = [p];
    app.state.role = "host";
    chat.threads.set("p", [build, ops]);
    app.call.mockClear();
    const gone = [build, ops, { type: "cancelled", id: build.id, at: Date.now(), deleted: true }, { type: "cancelled", id: ops.id, at: Date.now(), deleted: true }];
    app.call.mockImplementation((async (cmd: string) => (cmd === "chat_cancel" ? gone : null)) as never);
    const del = menuOf(chatView(p as never)).querySelector<HTMLButtonElement>("button.delete-message")!;
    expect(del.hidden).toBe(false);
    del.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(app.call).toHaveBeenCalledWith("chat_cancel", { id: "p", message: build.id, delete: true });
    expect(chatView(p as never).querySelector(".msg.me")).toBeNull();
  });

  it("isn't offered once an agent has replied", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const [build, ops] = sent(Date.now());
    app.state.projects = [p];
    app.state.role = "host";
    chat.threads.set("p", [build, ops, { type: "reply", id: ops.id, at: Date.now(), file: "o.md", seq: 1, is_final: false, text: "Looking." }]);
    expect(menuOf(chatView(p as never)).querySelector<HTMLButtonElement>("button.delete-message")!.hidden).toBe(true);
  });
});

describe("a question asked about a selection", () => {
  it("stays in its Ask window: the main chat shows neither it nor its answer", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { contextBlock } = await import("../drag/selection");
    app.state.projects = [p];
    const block = contextBlock([{ kind: "region", text: "Autonomy level" }], "Settings");
    chat.threads.set("p", [
      { type: "sent", id: "m1", at: 1, text: "Plain question in General", to: "p", label: "Concierge" },
      { type: "sent", id: "m2", at: 2, text: "Tell me about this.", to: "p", label: "Concierge", context: block },
      { type: "reply", id: "m2", at: 3, file: "m2.md", seq: null, is_final: true, text: "Autonomy sets how freely agents act." },
    ]);
    const view = chatView(p as never);
    expect(view.textContent).toContain("Plain question in General");
    expect(view.textContent).not.toContain("Tell me about this.");
    expect(view.textContent).not.toContain("Autonomy sets how freely agents act.");
    expect(view.querySelector('[data-msg="m2"]')).toBeNull();
  });

  it("shows one whose answer asks the person something, so it isn't missed once the Ask window closes", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { contextBlock } = await import("../drag/selection");
    const { NEEDS_ANSWER_MARKER } = await import("../thread");
    app.state.projects = [p];
    const block = contextBlock([{ kind: "region", text: "Autonomy level" }], "Settings");
    chat.threads.set("p", [
      { type: "sent", id: "m2", at: 2, text: "Tell me about this.", to: "p", label: "Concierge", context: block },
      { type: "reply", id: "m2", at: 3, file: "m2.md", seq: null, is_final: true, text: `${NEEDS_ANSWER_MARKER}\nWant me to raise it to Senior?` },
    ]);
    expect(chatView(p as never).textContent).toContain("Want me to raise it to Senior?");
  });

  it("shows one where Help offered a ticket, to file it and then to keep its link", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    const { contextBlock } = await import("../drag/selection");
    app.state.projects = [p];
    const block = contextBlock([{ kind: "region", text: "Save is greyed out" }], "Settings");
    const asked = [
      { type: "sent", id: "m2", at: 2, text: "@help Tell me about this.", to: "p", label: "Concierge", context: block },
      { type: "reply", id: "m2", at: 3, file: "m2.md", seq: null, is_final: true, text: "That's a bug.\n\n<!-- yoke:ticket\nsubject: Save is grey\nsummary: It stays grey\n-->" },
    ] as const;
    chat.threads.set("p", [...asked] as never);
    expect(chatView(p as never).querySelector(".help-card")?.textContent).toContain("Save is grey");
    chat.threads.set("p", [...asked, { type: "reply", id: "m2", at: 4, file: "f.md", seq: null, is_final: true, from: "Help", text: "Filed. Your ticket is at https://yoke.is/support/7." }] as never);
    const view = chatView(p as never);
    expect(view.querySelector(".help-card")).toBeNull();
    expect(view.textContent).toContain("Filed. Your ticket is at");
  });

  it("shows one still unanswered past the wait, where the chat offers to ask again", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { contextBlock } = await import("../drag/selection");
    app.state.projects = [p];
    const block = contextBlock([{ kind: "region", text: "Autonomy level" }], "Settings");
    const at = Date.now();
    chat.threads.set("p", [
      { type: "sent", id: "old", at: at - 3_600_000, text: "Is this still on?", to: "p", label: "Concierge", context: block },
      { type: "sent", id: "new", at, text: "Tell me about this.", to: "p", label: "Concierge", context: block },
    ]);
    const text = chatView(p as never).textContent;
    expect(text).toContain("Is this still on?");
    expect(text).not.toContain("Tell me about this.");
  });

  it("leaves an otherwise empty chat its start: what to ask", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { contextBlock } = await import("../drag/selection");
    app.state.projects = [p];
    const block = contextBlock([{ kind: "region", text: "Autonomy level" }], "Settings");
    chat.threads.set("p", [
      { type: "sent", id: "m2", at: 2, text: "Tell me about this.", to: "p", label: "Concierge", context: block },
      { type: "reply", id: "m2", at: 3, file: "m2.md", seq: null, is_final: true, text: "Autonomy sets how freely agents act." },
    ]);
    expect(chatView(p as never).querySelector(".chat-start h2")?.textContent).toBe("Ask the Concierge for something");
  });
});
