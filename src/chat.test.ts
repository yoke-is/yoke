// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(), state: { projects: [], role: "host", mode: { kind: "view" }, view: "chat" } }));
vi.mock("./app", () => app);

describe("replaceThread", () => {
  it("counts a marked answer that arrives by a room or guest refresh once, not again on the next", async () => {
    const { chat, replaceThread } = await import("./chat");
    const { ROOM_MARKER } = await import("./thread");
    const counted: string[] = [];
    chat.onRoomConversation = (id) => void counted.push(id);
    const sent = { type: "sent" as const, id: "m1", at: 1, text: "hm", to: "p", label: "Concierge" };
    replaceThread("p", [sent]);
    const history = [sent, { type: "reply" as const, id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: `${ROOM_MARKER}\nRoom talk.` }];
    replaceThread("p", history);
    replaceThread("p", history);
    expect(counted).toEqual(["p"]);
    // A late, older snapshot rolls the thread back; the answer coming back isn't new.
    replaceThread("p", [sent]);
    replaceThread("p", history);
    expect(counted).toEqual(["p"]);
  });

  it("counts a new answer after the thread's history loaded, but not the loaded ones", async () => {
    const { chat, loadThreads, replaceThread } = await import("./chat");
    const { ROOM_MARKER } = await import("./thread");
    const counted: string[] = [];
    chat.onRoomConversation = (id) => void counted.push(id);
    const sent = { type: "sent" as const, id: "m1", at: 1, text: "hm", to: "r", label: "Concierge" };
    const answer = (file: string) => ({ type: "reply" as const, id: "m1", at: 2, file, seq: null, is_final: true, text: `${ROOM_MARKER}\nRoom talk.` });
    app.call.mockImplementation(async (cmd: string) => (cmd === "chat_history" ? [sent, answer("old.md")] : Promise.reject(new Error(cmd))));
    await loadThreads([{ id: "r" } as never]);
    app.call.mockReset();
    replaceThread("r", [sent, answer("old.md"), answer("new.md")]);
    expect(counted).toEqual(["r"]);
  });

  it("takes the first snapshot as history even when the thread already shows a local line", async () => {
    const { chat, replaceThread } = await import("./chat");
    const { ROOM_MARKER } = await import("./thread");
    const counted: string[] = [];
    chat.onRoomConversation = (id) => void counted.push(id);
    const sent = { type: "sent" as const, id: "m9", at: 9, text: "hm", to: "s", label: "Concierge" };
    const old = (file: string) => ({ type: "reply" as const, id: "m1", at: 2, file, seq: null, is_final: true, text: `${ROOM_MARKER}\nOld.` });
    // Sent before the thread's history came in: the only line shown.
    chat.threads.set("s", [sent]);
    const asked = { ...sent, id: "m1", at: 1 };
    replaceThread("s", [asked, old("a.md"), old("b.md"), sent]);
    expect(counted).toEqual([]);
  });

  it("takes a thread's first snapshot as history", async () => {
    const { chat, replaceThread } = await import("./chat");
    const { ROOM_MARKER } = await import("./thread");
    const counted: string[] = [];
    chat.onRoomConversation = (id) => void counted.push(id);
    const sent = { type: "sent" as const, id: "m1", at: 1, text: "hm", to: "q", label: "Concierge" };
    replaceThread("q", [sent, { type: "reply" as const, id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: `${ROOM_MARKER}\nOld.` }]);
    expect(counted).toEqual([]);
  });
});

describe("startPolling", () => {
  it("reads an invited person's channels after the messages a poll brings, before drawing them", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const app = await import("./app");
    const state = app.state as unknown as Record<string, unknown>;
    const was = { projects: state.projects, joined: state.joined };
    try {
      const { chat, startPolling } = await import("./chat");
      const joined = (channels: object | null) => ({ room: "g", member: "m1", name: "Sam", admitted: true, outbox: [], channels });
      state.projects = [{ id: "g", name: "Yoke", path: "" }];
      state.joined = [joined(null)];
      chat.threads.set("g", []);
      const channels = { channels: [], placed: { secret: "c-plans" }, names: {} };
      let landed = false;
      vi.mocked(app.call).mockImplementation((async (cmd: string) => {
        if (cmd === "guest_view") return joined(landed ? channels : null);
        if (cmd !== "chat_outbox") return null;
        landed = true;
        return { events: [{ type: "sent", id: "secret", at: 1, to: "g", label: "AD", text: "Hi" }], errors: [], agent_requests: [], cursor: null, full: true };
      }) as never);
      const drawn: unknown[] = [];
      vi.mocked(app.render).mockImplementation((() => void (chat.threads.get("g")?.length && drawn.push((state.joined as { channels: unknown }[])[0].channels))) as never);
      startPolling();
      await vi.advanceTimersByTimeAsync(16_000);
      expect(drawn[0]).toEqual(channels);
    } finally {
      Object.assign(state, was);
      vi.mocked(app.render).mockReset();
      vi.mocked(app.call).mockReset();
      vi.useRealTimers();
    }
  });

  it("reads the outbox on its own call, so a slow kitchen doesn't hold back a thread's replies", async () => {
    vi.useFakeTimers();
    try {
      const app = await import("./app");
      const { chat, startPolling } = await import("./chat");
      (app.state as { projects: unknown[] }).projects = [{ id: "q" }];
      chat.threads.set("q", [{ type: "sent", id: "m9", at: Date.now(), text: "hi", to: "q", label: "Concierge" }]);
      chat.pollError.set("m9", "host down");
      const calls: string[] = [];
      vi.mocked(app.call).mockImplementation(((cmd: string) => {
        calls.push(cmd);
        // The outbox's kitchen never answers.
        return cmd === "chat_outbox" ? new Promise(() => {}) : Promise.resolve({ events: chat.threads.get("q"), errors: [["m9", "refused"]] });
      }) as never);
      startPolling();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(calls).toContain("chat_outbox");
      calls.length = 0;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(calls).toContain("chat_poll");
      expect(chat.pollError.get("m9")).toBe("refused");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    // It never went.
    { left: "saved", then: "refused", notSent: true },
    // It may have gone.
    { left: "sending", then: "unconfirmed", notSent: false },
  ] as const)("keeps asking about a message left at $left after a day, until it is $then", async ({ left, then, notSent }) => {
    vi.useFakeTimers();
    vi.resetModules();
    const app = await import("./app");
    const state = app.state as unknown as Record<string, unknown>;
    const was = state.projects;
    try {
      const { chat, startPolling } = await import("./chat");
      const { turns } = await import("./thread");
      state.projects = [{ id: "p" }, { id: "q" }];
      const at = Date.now() - 25 * 3_600_000;
      const delivery = (id: string, at: number, state: "saved" | "sending" | "queued" | "refused" | "unconfirmed") => ({ type: "delivery" as const, id, at, attempt: 1, state });
      const thread = (id: string, state: "saved" | "sending" | "queued") => [{ type: "sent" as const, id, at, text: "Ship it", to: id, label: "AD" }, delivery(id, at, state)];
      chat.threads.set("p", thread("p", left));
      // An agent has this one: a day is all it is asked about.
      chat.threads.set("q", thread("q", "queued"));
      const polled: string[] = [];
      vi.mocked(app.call).mockImplementation((async (cmd: string, args: { id: string }) => {
        if (cmd !== "chat_poll") return new Promise(() => {});
        polled.push(args.id);
        return { events: [...thread("p", left), delivery("p", Date.now(), then)], errors: [], cursor: 1, full: true };
      }) as never);
      startPolling();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(polled).toEqual(["p"]);
      expect(turns(chat.threads.get("p")!)[0]).toMatchObject({ notSent, sending: false });
    } finally {
      state.projects = was;
      vi.mocked(app.call).mockReset();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});

describe("a project the web app can only name", () => {
  it("is never read, even while it is on screen", async () => {
    vi.resetModules();
    vi.useFakeTimers();
    const app = await import("./app");
    const was = { ...app.state };
    try {
      const { ensureBeadIds, loadThreads, startPolling } = await import("./chat");
      const listed = [{ id: "mac", on_mac: true }, { id: "srv" }];
      Object.assign(app.state, { projects: listed, selected: "mac" });
      const asked: unknown[] = [];
      vi.mocked(app.call).mockImplementation(((_: string, args?: { id?: string }) => { asked.push(args?.id); return Promise.resolve([]); }) as never);
      startPolling();
      ensureBeadIds("mac");
      await loadThreads(listed as never);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(asked).toContain("srv");
      expect(asked).not.toContain("mac");
    } finally {
      vi.useRealTimers();
      for (const k of Object.keys(app.state)) delete (app.state as unknown as Record<string, unknown>)[k];
      Object.assign(app.state, was);
    }
  });
});

describe("still asking", () => {
  it("draws once the first reply poll says nothing is asked about, though nothing else changed", async () => {
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const app = await import("./app");
      const { chat, startPolling } = await import("./chat");
      (app.state as { projects: unknown[] }).projects = [{ id: "sa" }];
      chat.threads.set("sa", [{ type: "sent", id: "m1", at: Date.now(), text: "hi", to: "sa", label: "Concierge" }]);
      vi.mocked(app.call).mockImplementation(((cmd: string) =>
        cmd !== "chat_poll" ? new Promise(() => {}) : Promise.resolve({ events: null, errors: [], cursor: null, full: false, still_asking: [], at_prompt: [] })) as never);
      vi.mocked(app.render).mockClear();
      startPolling();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(chat.stillAsking.has("sa")).toBe(true);
      const drawn = vi.mocked(app.render).mock.calls.length;
      expect(drawn).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(app.render).toHaveBeenCalledTimes(drawn);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("keeps what each reply poll names, draws a change, and counts nothing as asked about when a poll fails", async () => {
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const app = await import("./app");
      const { chat, startPolling } = await import("./chat");
      (app.state as { projects: unknown[] }).projects = [{ id: "sa" }];
      const events = [{ type: "sent" as const, id: "m1", at: Date.now(), text: "hi", to: "sa", label: "Concierge" }];
      chat.threads.set("sa", events);
      let asking: string[] | null = ["m1"];
      vi.mocked(app.call).mockImplementation(((cmd: string) =>
        cmd !== "chat_poll" ? new Promise(() => {}) : asking ? Promise.resolve({ events, errors: [], cursor: null, full: true, still_asking: asking, at_prompt: asking }) : Promise.reject(new Error("no"))) as never);
      startPolling();
      await vi.advanceTimersByTimeAsync(4_000);
      expect([...chat.stillAsking.get("sa")!]).toEqual(["m1"]);
      expect([...chat.atPrompt.get("sa")!]).toEqual(["m1"]);
      vi.mocked(app.render).mockClear();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(app.render).not.toHaveBeenCalled();
      asking = [];
      await vi.advanceTimersByTimeAsync(4_000);
      expect(chat.stillAsking.get("sa")!.size).toBe(0);
      expect(app.render).toHaveBeenCalled();
      asking = ["m1"];
      await vi.advanceTimersByTimeAsync(4_000);
      asking = null;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(chat.stillAsking.get("sa")!.size).toBe(0);
      expect(chat.atPrompt.has("sa")).toBe(false);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});

describe("poll cursor", () => {
  it("asks only for what followed the last poll, and leaves the thread alone when nothing did", async () => {
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const app = await import("./app");
      const { chat, startPolling } = await import("./chat");
      (app.state as { projects: unknown[] }).projects = [{ id: "cur" }];
      const post = (id: string) => ({ type: "posted" as const, id, at: 1, file: `${id}.md`, text: id });
      const answers = [
        { events: [post("a")], errors: [], cursor: 10, full: true },
        { events: [post("b")], errors: [], cursor: 20, full: false },
        { events: [], errors: [], cursor: 20, full: false },
      ];
      const sent: unknown[] = [];
      vi.mocked(app.call).mockImplementation(((cmd: string, args: { since?: number }) => {
        if (cmd !== "chat_outbox") return Promise.reject(new Error(cmd));
        sent.push(args.since);
        return Promise.resolve(answers.shift());
      }) as never);
      startPolling();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(chat.threads.get("cur")?.map((e) => e.id)).toEqual(["a"]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(chat.threads.get("cur")?.map((e) => e.id)).toEqual(["a", "b"]);
      vi.mocked(app.render).mockClear();
      const shown = chat.threads.get("cur");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sent).toEqual([undefined, 10, 20]);
      expect(chat.threads.get("cur")).toBe(shown);
      expect(app.render).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("noteBeads", () => {
  it("reports a change when only what the status light reads changes", async () => {
    const { chat, noteBeads } = await import("./chat");
    const b = (labels: string[]) => ({ id: "x-1", title: "t", description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels, parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
    expect(noteBeads("lc", [b([])])).toBe(true);
    expect(noteBeads("lc", [b(["needs-you"])])).toBe(true);
    expect(chat.needsYou.get("lc")).toBe(1);
    expect(noteBeads("lc", [b(["needs-you"])])).toBe(false);
  });

  it("keeps an epic's own column, which an agent's mark reads; its tasks colour its pill", async () => {
    const { chat, noteBeads } = await import("./chat");
    const b = (id: string, over: object) => ({ id, title: id, description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null, ...over });
    // An agent working on the epic isn't shown as held because one of its tasks is.
    noteBeads("ec", [b("e", { issue_type: "epic", status: "in_progress" }), b("e.1", { parent: "e", status: "blocked" })]);
    expect(chat.beadColumns.get("ec")?.get("e")).toBe("in_progress");
    expect(chat.beadMarks.get("ec")?.get("e")?.words).toBe("Epic, 1 blocked");
  });
});

describe("sendMessage", () => {
  const fanHome = { id: "fan-home", name: "Alpha", folder: "/alpha", kitchen: { host: "local", name: "alpha" }, chief: "AP" };
  const fanRemote = { id: "fan-remote", name: "Beta", folder: "/beta", kitchen: { host: "worker", name: "beta" }, chief: "Mira" };
  const setupFanout = () => Object.assign(app.state, {
    role: "host", projects: [fanHome, fanRemote],
    status: new Map([
      [fanHome.id, { agents: [{ name: "dragon", role: "eng" }] }],
      [fanRemote.id, { agents: [{ name: "ph-1", role: "eng" }] }],
    ]),
  });

  it("queues a single ticket when the Concierge and the same desk agent are mentioned", async () => {
    const { agents } = await import("./agents");
    const { sendMessage } = await import("./chat");
    setupFanout();
    const before = agents.frontDesks;
    agents.frontDesks = { [fanHome.id]: "dragon" };
    const calls: { to: string; cook?: string; groupId?: string }[] = [];
    app.call.mockImplementation(async (cmd: string, args) => {
      if (cmd === "chat_send") calls.push(args);
      return null;
    });
    try {
      expect(await sendMessage(fanHome as never, "@AP and @Dragon, ask @ph-1 about the release.")).toBe(true);
      expect(calls.map(({ to, cook }) => [to, cook ?? null])).toEqual([
        [fanHome.id, null], [fanRemote.id, "ph-1"],
      ]);
    } finally {
      agents.frontDesks = before;
      app.call.mockReset();
    }
  });

  it("names in the composer only who the group send reaches: not a desk agent its Concierge passes it to", async () => {
    const { agents } = await import("./agents");
    const { draftRecipients, sendMessage } = await import("./chat");
    setupFanout();
    const before = agents.frontDesks;
    agents.frontDesks = { [fanHome.id]: "dragon" };
    const calls: { to: string; cook?: string }[] = [];
    app.call.mockImplementation(async (cmd: string, args) => {
      if (cmd === "chat_send") calls.push(args);
      return null;
    });
    try {
      const text = "@AP and @Dragon, ask @ph-1 about the release.";
      const named = draftRecipients(fanHome as never, text);
      expect(await sendMessage(fanHome as never, text)).toBe(true);
      const labels = new Map([[fanHome.id, "AP"], [fanRemote.id, "Mira"]]);
      expect(named).toEqual(calls.map(({ to, cook }) => (cook ? "ph-1" : labels.get(to))));
      expect(named).toEqual(["AP", "ph-1"]);
      // Only the Concierge goes out, so the line says nothing, as for any message to it alone.
      expect(draftRecipients(fanHome as never, "@AP and @Dragon, look at the release.")).toEqual([]);
    } finally {
      agents.frontDesks = before;
      app.call.mockReset();
    }
  });

  it("names in the composer exactly who each draft is sent to", async () => {
    const { agents } = await import("./agents");
    const { draftRecipients, sendMessage } = await import("./chat");
    setupFanout();
    const before = agents.frontDesks;
    agents.frontDesks = { [fanHome.id]: "dragon" };
    let calls: [string, string | null][] = [];
    app.call.mockImplementation(async (cmd: string, args) => {
      if (cmd === "chat_send") calls.push([args.to, args.cook ?? null]);
      return null;
    });
    // Each draft, the composer's line for it, and the sends it makes.
    const table: [string, string[], [string, string | null][]][] = [
      ["@AP and @Dragon, ask @ph-1 about the release.", ["AP", "ph-1"], [["fan-home", null], ["fan-remote", "ph-1"]]],
      ["@Dragon and @AP, ask @ph-1 about the release.", ["AP", "ph-1"], [["fan-home", null], ["fan-remote", "ph-1"]]],
      ["@Dragon and @AP, look at the release.", [], [["fan-home", null]]],
      ["@Dragon look at the release.", ["dragon"], [["fan-home", "dragon"]]],
      ["@ph-1 and @Mira, look at the release.", ["ph-1", "Mira"], [["fan-remote", "ph-1"], ["fan-remote", null]]],
      ["@Mira look at the release.", ["Mira"], [["fan-remote", null]]],
      ["@ph-1", [], []],
      ["What's next?", [], [["fan-home", null]]],
    ];
    try {
      for (const [text, line, sends] of table) {
        calls = [];
        const named = draftRecipients(fanHome as never, text);
        await sendMessage(fanHome as never, text);
        expect([text, named, calls]).toEqual([text, line, sends]);
      }
    } finally {
      agents.frontDesks = before;
      app.call.mockReset();
    }
  });

  it("sends a button's request in General while a channel of chosen agents is on screen, and typed words in that channel", async () => {
    const { agents } = await import("./agents");
    const { sendMessage, tellConcierge } = await import("./chat");
    const { channelsOf, choose } = await import("./components/channelsPanel");
    setupFanout();
    agents.frontDesks = {};
    const calls: { to?: string; cook?: string; channel?: string }[] = [];
    app.call.mockImplementation(async (cmd: string, args) => {
      if (cmd === "channels_list") return { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "room", at: 1, agents: ["gone", "dragon"] }], placed: {} };
      if (cmd === "chat_send") calls.push(args);
      return null;
    });
    try {
      channelsOf(fanHome.id);
      await vi.waitFor(() => expect(channelsOf(fanHome.id).channels).toHaveLength(2));
      choose(fanHome.id, "c1");
      // As Deploy, the Inbox's Approve, the Board's discussion and the drag popover send.
      await sendMessage(fanHome as never, "Approved.", undefined, false);
      await sendMessage(fanHome as never, "Document the deployment.");
      await sendMessage(fanHome as never, "@AP and @Dragon, look at this.", undefined, false);
      // As a comment on a Board task and an approval posted on a blocked task tell the Concierge.
      await tellConcierge(fanHome as never, "Approved on task-1.");
      // As the composer sends.
      await sendMessage(fanHome as never, "@Dragon what's next?", undefined, true, "@Dragon what's next?", [], true);
      // Said in a channel that isn't on screen, as an approval of a question asked there: it goes
      // there, to the channel's agent when it names no one.
      choose(fanHome.id, "general");
      await sendMessage(fanHome as never, "Approved.", undefined, false, undefined, [], "c1");
      expect(calls.map(({ to, cook, channel }) => [to, cook ?? null, channel ?? null])).toEqual([
        [fanHome.id, null, null], [fanHome.id, null, null], [fanHome.id, null, null], [fanHome.id, "dragon", null],
        [fanHome.id, "sous", null], [fanHome.id, "dragon", "c1"], [fanHome.id, "dragon", "c1"],
      ]);
    } finally {
      choose(fanHome.id, "general");
      app.call.mockReset();
    }
  });

  it("sends a fresh message to the Concierge, though an agent just asked something", async () => {
    const { agents } = await import("./agents");
    const { chat, sendMessage } = await import("./chat");
    setupFanout();
    agents.frontDesks = {};
    const cooks: (string | null)[] = [];
    app.call.mockImplementation(async (cmd: string, args) => {
      if (cmd === "chat_send") cooks.push(args.cook ?? null);
      return null;
    });
    const at = Date.now() - 60_000;
    chat.threads.set(fanHome.id, [
      { type: "sent", id: "q1", at, text: "@Dragon plan it", to: fanHome.id, label: "Dragon", cook: "dragon" },
      { type: "reply", id: "q1", at: at + 1000, file: "q1.md", seq: null, is_final: true, text: "Shall I start?" },
    ] as never);
    try {
      await sendMessage(fanHome as never, "Yes.", undefined, false);
      await sendMessage(fanHome as never, "Lunch is at noon.", undefined, false, undefined, [], false, undefined, false, true);
      expect(cooks).toEqual(["dragon", null]);
    } finally {
      chat.threads.delete(fanHome.id);
      app.call.mockReset();
    }
  });

  it("lets a researcher be spoken to by plain name only in a channel the Concierge isn't in", async () => {
    const { agents } = await import("./agents");
    const { sendMessage } = await import("./chat");
    const { channelsOf } = await import("./components/channelsPanel");
    setupFanout();
    agents.frontDesks = {};
    Object.assign(app.state, { status: new Map([[fanHome.id, { agents: [{ name: "dragon", role: "eng" }, { name: "researcher-1", role: "researcher" }] }]]) });
    const cooks: (string | undefined)[] = [];
    app.call.mockImplementation(async (cmd: string, args) => {
      if (cmd === "channels_list") return { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "room", at: 1, agents: ["dragon", "researcher-1"] }], placed: {} };
      if (cmd === "chat_send") cooks.push(args.cook);
      return null;
    });
    try {
      channelsOf(fanHome.id);
      await vi.waitFor(() => expect(channelsOf(fanHome.id).channels).toHaveLength(2));
      const text = "researcher-1, can you look?";
      await sendMessage(fanHome as never, text, undefined, false, undefined, [], "c1");
      await sendMessage(fanHome as never, text, undefined, false);
      expect(cooks).toEqual(["researcher-1", undefined]);
    } finally {
      app.call.mockReset();
    }
  });

  it("refuses a message to a Plow chat said in another channel when the chat shows General by the time settings are read", async () => {
    const { chat, sendMessage } = await import("./chat");
    const { channelsOf, choose } = await import("./components/channelsPanel");
    setupFanout();
    let go!: (v: unknown) => void;
    const before = chat.bots;
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "get_settings") return new Promise((r) => (go = r));
      if (cmd === "channels_list") return { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "room", at: 1 }], placed: {} };
      return null;
    });
    try {
      channelsOf(fanHome.id);
      await vi.waitFor(() => expect(channelsOf(fanHome.id).channels).toHaveLength(2));
      // Settings are read again before saying a Plow chat isn't set up.
      chat.bots = { aliases: {}, plow_home: null };
      choose(fanHome.id, "c1");
      const sending = sendMessage(fanHome as never, "@grok secret", undefined, true, "@grok secret", [], true);
      choose(fanHome.id, "general");
      go({ bots: { aliases: { grok: "cht_x" }, plow_home: null } });
      expect(await sending).toBe(false);
      expect(chat.sendError.get(fanHome.id)).toContain("this was written for room");
      expect(app.call.mock.calls.filter(([cmd]) => cmd === "chat_record")).toEqual([]);
    } finally {
      chat.bots = before;
      chat.sendError.delete(fanHome.id);
      choose(fanHome.id, "general");
      app.call.mockReset();
    }
  });

  it("sends a composer message naming no one to the channel's agent, and leaves a button's request the Concierge's", async () => {
    const { chat, composerAgent, draftRecipients, sendMessage } = await import("./chat");
    const { encodeReply } = await import("./replyLogic");
    const { channelsOf, choose } = await import("./components/channelsPanel");
    setupFanout();
    const calls: { cook?: string; channel?: string }[] = [];
    app.call.mockImplementation(async (cmd: string, args) => {
      if (cmd === "channels_list") return { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "room", at: 1, agents: ["gone", "dragon"] }], placed: {} };
      if (cmd === "chat_send") calls.push(args);
      return null;
    });
    const typed = (text: string) => sendMessage(fanHome as never, text, undefined, true, text, [], true);
    try {
      channelsOf(fanHome.id);
      await vi.waitFor(() => expect(channelsOf(fanHome.id).channels).toHaveLength(2));
      expect(composerAgent(fanHome as never)).toBeUndefined();
      await typed("What's next?");
      choose(fanHome.id, "c1");
      expect(composerAgent(fanHome as never)?.name).toBe("dragon");
      expect(draftRecipients(fanHome as never, "What's next?")).toHaveLength(1);
      await typed("What's next?");
      // Naming the Concierge still asks it, for the backend to refuse with the reason.
      await typed("@AP what's next?");
      await sendMessage(fanHome as never, "Approved.", undefined, false);
      expect(calls.map(({ cook, channel }) => [cook ?? null, channel ?? null])).toEqual([[null, null], ["dragon", "c1"], [null, "c1"], [null, null]]);
      // A Reply to the Concierge's words isn't handed to the channel's agent; one to the person's own is.
      calls.length = 0;
      chat.threads.set(fanHome.id, [{ type: "sent", id: "q1", at: 1, text: "Plan?", to: fanHome.id, label: "AP" }]);
      const quote = (source: string) => encodeReply({ id: "q1", source, from: "AP", text: "The plan." });
      await sendMessage(fanHome as never, "Go on.", quote("reply|q1|q1.md"), true, "Go on.", [], true);
      await sendMessage(fanHome as never, "Go on.", quote("message|q1"), true, "Go on.", [], true);
      // An agent's own line changes nothing: it goes where a message with no Reply goes.
      await sendMessage(fanHome as never, "Go on.", quote("agent_chat|n1"), true, "Go on.", [], true);
      expect(calls.map(({ cook }) => cook ?? null)).toEqual([null, "dragon", "dragon"]);
    } finally {
      choose(fanHome.id, "general");
      chat.threads.delete(fanHome.id);
      app.call.mockReset();
    }
  });

  it("sends an invited person's composer message naming no one to the channel's agent, as the host's", async () => {
    const { agentWordsFrom, chat, composerAgent, draftRecipients, sendMessage } = await import("./chat");
    const { encodeReply } = await import("./replyLogic");
    const { choose } = await import("./components/channelsPanel");
    setupFanout();
    const p = fanHome as never;
    const calls: { cook?: string; channel?: string }[] = [];
    app.call.mockImplementation(async (cmd: string, args) => {
      if (cmd === "chat_send") calls.push(args);
      return null;
    });
    const channels = { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "room", at: 1, agents: ["gone", "dragon"] }], placed: {}, names: {} };
    const joined = { room: fanHome.id, member: "user_sam", name: "Sam", access: "collaborator", admitted: true, outbox: [], host: { name: "Dan" }, channels };
    const before = (app.state as { joined?: unknown }).joined;
    Object.assign(app.state, { joined: [joined] });
    const typed = (text: string, context?: string) => sendMessage(p, text, context, true, text, [], true);
    try {
      expect(composerAgent(p)).toBeUndefined();
      await typed("What's next?");
      choose(fanHome.id, "c1");
      expect(composerAgent(p)?.name).toBe("dragon");
      expect(draftRecipients(p, "What's next?")).toHaveLength(1);
      await typed("What's next?");
      // Naming the Concierge, or replying to its words, still asks it, for the host to refuse.
      await typed("@AP what's next?");
      // A button outside the chat asks the Concierge in General.
      await sendMessage(p, "Approved.", undefined, false);
      expect(calls.map(({ cook, channel }) => [cook ?? null, channel ?? null])).toEqual([[null, null], ["dragon", "c1"], [null, "c1"], [null, null]]);
      // A person whose name starts with the Concierge's, or with Help, isn't either.
      calls.length = 0;
      agentWordsFrom((_, text) => text.replace(/@(?:AP|help) Lee/, (name) => "\0".repeat(name.length)));
      await typed("@AP Lee, what's next?");
      await typed("@help Lee, what's next?");
      agentWordsFrom((_, text) => text);
      expect(calls.map(({ cook }) => cook)).toEqual(["dragon", "dragon"]);
      // Said in a channel since left, as in the popover opened over it: it goes there, to its agent.
      choose(fanHome.id, "general");
      await sendMessage(p, "What's this?", undefined, true, undefined, [], "c1");
      expect(calls.at(-1)).toMatchObject({ cook: "dragon", channel: "c1" });
      choose(fanHome.id, "c1");
      calls.length = 0;
      chat.threads.set(fanHome.id, [{ type: "sent", id: "q1", at: 1, text: "Plan?", to: fanHome.id, label: "AP" }]);
      const quote = (source: string) => encodeReply({ id: "q1", source, from: "AP", text: "The plan." });
      await typed("Go on.", quote("reply|q1|q1.md"));
      await typed("Go on.", quote("message|q1"));
      await typed("Go on.", quote("agent_chat|n1"));
      expect(calls.map(({ cook }) => cook ?? null)).toEqual([null, "dragon", "dragon"]);
      // Under a message to the channel's second agent, before it has answered, it stays with that one.
      const both = ["dragon", "otter"];
      const held = { ...channels, channels: [channels.channels[0], { ...channels.channels[1], agents: both }] };
      Object.assign(app.state, { status: new Map([[fanHome.id, { agents: both.map((name) => ({ name, role: "eng" })) }]]), joined: [{ ...joined, channels: held }] });
      chat.threads.set(fanHome.id, [{ type: "sent", id: "q1", at: 1, text: "Plan?", to: fanHome.id, label: "Otter", cook: "otter" }]);
      calls.length = 0;
      await typed("Go on.", quote("message|q1"));
      await sendMessage(p, "Go on.", quote("message|q1"), true, "Go on.", [], true, undefined, true);
      expect(calls.map(({ cook }) => cook ?? null)).toEqual(["dragon", "otter"]);
      // The second agent just asked them something: words typed answer it, and a fresh message doesn't.
      const at = Date.now() - 60_000;
      const author = { id: "user_sam", name: "Sam", role: "guest" as const };
      chat.threads.set(fanHome.id, [
        { type: "sent", id: "q1", at, text: "@Otter plan it", to: fanHome.id, label: "Otter", cook: "otter", author },
        { type: "reply", id: "q1", at: at + 1000, file: "q1.md", seq: null, is_final: true, text: "Shall I start?" },
      ]);
      calls.length = 0;
      await typed("Yes.");
      await sendMessage(p, "Lunch is at noon.", undefined, false, undefined, [], "c1", undefined, false, true);
      expect(calls.map(({ cook }) => cook ?? null)).toEqual(["otter", "dragon"]);
    } finally {
      choose(fanHome.id, "general");
      chat.threads.delete(fanHome.id);
      Object.assign(app.state, { joined: before });
      app.call.mockReset();
    }
  });

  it("queues one separately identifiable send for each of three mentioned agents", async () => {
    const { chat, sendMessage } = await import("./chat");
    setupFanout();
    chat.threads.delete(fanHome.id);
    const text = "@AP are you there? @Dragon, can you check? @ph-1 take a look. Thanks @ap.";
    const sent: { to: string; cook?: string; groupId?: string; text: string; message?: string }[] = [];
    // Each send takes a second, so a time taken at a later one would show.
    const pressed = 1797984000000, clock = vi.spyOn(Date, "now").mockReturnValue(pressed);
    app.call.mockImplementation(async (cmd: string, a) => {
      if (cmd !== "chat_send") return null;
      sent.push(a);
      clock.mockReturnValue(pressed + sent.length * 1000);
      const event = { type: "sent" as const, id: `fan-${sent.length}`, at: sent.length, text: a.text, to: a.to, cook: a.cook, label: a.cook ?? "AP", group_id: a.groupId };
      // The poll can pick up the persisted event before the command returns.
      if (sent.length === 1) chat.threads.set(fanHome.id, [event]);
      return event;
    });
    try {
      expect(await sendMessage(fanHome as never, text)).toBe(true);
      expect(sent.map(({ to, cook }) => [to, cook])).toEqual([[fanHome.id, undefined], [fanHome.id, "dragon"], [fanRemote.id, "ph-1"]]);
      expect(sent.map((a) => a.text)).toEqual([text, text, text]);
      expect(sent[0].groupId).toEqual(expect.any(String));
      expect(sent.map((a) => a.groupId)).toEqual([sent[0].groupId, sent[0].groupId, sent[0].groupId]);
      expect(chat.threads.get(fanHome.id)?.map((e) => e.id)).toEqual(["fan-1", "fan-2", "fan-3"]);
      // An id of its own for each, all begun at the press, so no wait leaves out the sends before it.
      expect(sent.map((a) => a.message?.slice(0, 10))).toEqual(["01MAG35600", "01MAG35600", "01MAG35600"]);
      expect(new Set(sent.map((a) => a.message)).size).toBe(3);
    } finally {
      clock.mockRestore();
      app.call.mockReset();
    }
  });

  it("shows a message from the press until the thread has it, once, and in the channel it was said in", async () => {
    const { chat, sendMessage, stillSending } = await import("./chat");
    setupFanout();
    chat.threads.delete(fanHome.id);
    let answer!: () => void;
    const event = { type: "sent" as const, id: "01MSGONTHEWAY", at: 1, text: "Water the garden", to: fanHome.id, label: "AP" };
    app.call.mockImplementation((cmd: string) => (cmd === "chat_send" ? new Promise((r) => (answer = () => r(event))) : Promise.resolve(null)));
    const shown = () => stillSending(fanHome as never).map((m) => [m.id, m.text, m.channel]);
    const drawn: unknown[] = [];
    app.render.mockImplementation(() => void drawn.push([shown().length, chat.threads.get(fanHome.id)?.length ?? 0]));
    try {
      const going = sendMessage(fanHome as never, "Water the garden", undefined, true, "Water the garden", [], false, "01MSGONTHEWAY");
      expect(shown()).toEqual([["01MSGONTHEWAY", "Water the garden", "general"]]);
      expect(drawn).toEqual([[1, 0]]);
      await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
      // A poll can read it from the thread before the send answers.
      chat.threads.set(fanHome.id, [event]);
      expect(shown()).toEqual([]);
      chat.threads.delete(fanHome.id);
      drawn.length = 0;
      answer();
      expect(await going).toBe(true);
      expect(drawn[0]).toEqual([0, 1]);
      expect(chat.sending.has(fanHome.id)).toBe(false);
    } finally { app.call.mockReset(); app.render.mockReset(); }
  });

  it("takes a message that couldn't be sent out of the chat, and says why", async () => {
    const { chat, sendMessage, stillSending } = await import("./chat");
    setupFanout();
    chat.threads.delete(fanHome.id);
    app.call.mockImplementation(async (cmd: string) => { if (cmd === "chat_send") throw { message: "The swarm isn't open." }; return null; });
    try {
      expect(await sendMessage(fanHome as never, "Water the garden", undefined, true, "Water the garden", [], false, "01MSGREFUSED")).toBe(false);
      expect(stillSending(fanHome as never)).toEqual([]);
      expect(chat.sendError.get(fanHome.id)).toBe("The swarm isn't open.");
    } finally { app.call.mockReset(); chat.sendError.delete(fanHome.id); }
  });

  it.each([["one agent", "Look at this"], ["several agents", "@Dragon and @AP, look at this"]])("shows the whole message on its way to %s, with what is attached", async (_, typed) => {
    const { chat, sendMessage, stillSending } = await import("./chat");
    setupFanout();
    chat.threads.delete(fanHome.id);
    const whole = `${typed}\n\nAttached:\n- /tmp/yoke/shot.png`;
    const during: string[][] = [];
    app.call.mockImplementation(async (cmd: string, a) => {
      if (cmd !== "chat_send") return null;
      during.push(stillSending(fanHome as never).map((m) => m.text));
      return { type: "sent", id: a.message ?? `whole-${during.length}`, at: 1, text: a.text, to: a.to, label: "AP", group_id: a.groupId };
    });
    try {
      expect(await sendMessage(fanHome as never, whole, undefined, true, typed, [], false, "01MSGWHOLE")).toBe(true);
      expect(during[0]).toEqual([whole]);
    } finally { app.call.mockReset(); }
  });

  it("shows a message to several agents once while it goes to each", async () => {
    const { chat, sendMessage, stillSending } = await import("./chat");
    setupFanout();
    chat.threads.delete(fanHome.id);
    const during: number[] = [];
    app.call.mockImplementation(async (cmd: string, a) => {
      if (cmd !== "chat_send") return null;
      during.push(stillSending(fanHome as never).length);
      return { type: "sent", id: `several-${during.length}`, at: 1, text: a.text, to: a.to, label: "AP", group_id: a.groupId };
    });
    try {
      expect(await sendMessage(fanHome as never, "@Dragon and @AP, can you check?")).toBe(true);
      // Once the first delivery is in the thread, that is the message.
      expect(during).toEqual([1, 0]);
      expect(stillSending(fanHome as never)).toEqual([]);
    } finally { app.call.mockReset(); }
  });

  it("keeps fan-out on owned projects when this Mac has also joined a room", async () => {
    const { sendMessage } = await import("./chat");
    const room = { id: "fan-room", name: "Gamma", folder: "", kitchen: { host: "gamma-mac", name: "gamma" }, chief: "Kim" };
    const state = setupFanout();
    state.projects.push(room);
    state.status.set(room.id, { agents: [{ name: "room-agent", role: "eng" }] });
    const joined = { room: room.id, member: "guest", name: "Sam", access: "collaborator" };
    Object.assign(state, { joined: [joined] });
    const sent: { id: string; to: string; cook?: string; groupId?: string }[] = [];
    app.call.mockImplementation(async (cmd: string, args) => {
      if (cmd === "chat_send") sent.push(args);
      if (cmd === "guest_view") return joined;
      return null;
    });
    try {
      expect(await sendMessage(fanHome as never, "@Dragon @ph-1 and @Kim, can you check?")).toBe(true);
      expect(await sendMessage(room as never, "@room-agent can you ask @Kim and @AP?")).toBe(true);
      expect(sent.map(({ id, to, cook, groupId }) => [id, to, cook, !!groupId])).toEqual([
        [fanHome.id, fanHome.id, "dragon", true],
        [fanHome.id, fanRemote.id, "ph-1", true],
        [room.id, room.id, "room-agent", false],
      ]);
    } finally {
      Object.assign(state, { joined: [] });
      app.call.mockReset();
    }
  });

  it("keeps the successful send and names the failed recipient even if the next send succeeds", async () => {
    const { chat, sendMessage } = await import("./chat");
    setupFanout();
    chat.threads.delete(fanHome.id);
    app.call.mockImplementation(async (cmd: string, a) => {
      if (cmd !== "chat_send") return null;
      if (a.cook === "dragon") throw { message: "Agent unavailable." };
      return { type: "sent", id: "fan-ap", at: 1, text: a.text, to: a.to, label: "AP", group_id: a.groupId };
    });
    try {
      expect(await sendMessage(fanHome as never, "@Dragon and @AP, can you check?")).toBe(true);
      expect(chat.threads.get(fanHome.id)?.map((e) => e.id)).toEqual(["fan-ap"]);
      expect(chat.sendError.get(fanHome.id)).toContain("dragon");
      expect(chat.sendError.get(fanHome.id)).toContain("Agent unavailable.");
    } finally { app.call.mockReset(); }
  });

  it("shows one message and no error when a second copy to the same agent was dropped", async () => {
    const { chat, sendMessage } = await import("./chat");
    setupFanout();
    const first = { type: "sent", id: "fan-one", at: 1, text: "hi", to: fanHome.id, cook: "dragon", label: "dragon" };
    try {
      // The core answers a dropped copy with the message that already went.
      chat.threads.delete(fanHome.id);
      app.call.mockImplementation(async (cmd: string) => (cmd === "chat_send" ? first : null));
      expect(await sendMessage(fanHome as never, "@Dragon and @AP, can you check?")).toBe(true);
      expect(app.call.mock.calls.filter(([cmd]) => cmd === "chat_send")).toHaveLength(2);
      expect(chat.sendError.get(fanHome.id)).toBeUndefined();
      expect(chat.threads.get(fanHome.id)?.map((e) => e.id)).toEqual(["fan-one"]);
    } finally { app.call.mockReset(); }
  });

  it("answers a Plow alias or a bare @agent in the composer and sends nothing to the swarm for it", async () => {
    const { chat, draftRecipients, sendMessage } = await import("./chat");
    setupFanout();
    const before = chat.bots;
    chat.bots = { aliases: { grok: "cht_x" }, plow_home: null };
    const cmds: string[] = [];
    app.call.mockImplementation(async (cmd: string) => {
      cmds.push(cmd);
      return cmd === "get_settings" ? { bots: chat.bots } : null;
    });
    const refused = async (text: string, context?: string) => {
      chat.sendError.delete(fanHome.id);
      return [await sendMessage(fanHome as never, text, context), chat.sendError.get(fanHome.id)];
    };
    try {
      expect(draftRecipients(fanHome as never, "@grok ask @Dragon")).toEqual([]);
      expect(await refused("@grok")).toEqual([false, "Say something after @grok."]);
      expect(await refused("@grok hi", "> picked")).toEqual([false, "A selection goes to a Concierge, not @grok. Ask @grok from the chat."]);
      const asked = cmds.length;
      expect(await refused("@grokky hi")).toEqual([false, "@grokky isn't set up yet. Add its Plow chat with Add agents in the Agents panel."]);
      expect(cmds.slice(asked)).toEqual(["get_settings"]);
      expect(await refused("@ph-1")).toEqual([false, "Say something after @ph-1."]);
      expect(cmds).not.toContain("chat_send");
    } finally {
      chat.bots = before;
      chat.sendError.delete(fanHome.id);
      app.call.mockReset();
    }
  });

  it("spells a saved memory's compact id as its key in what the agents get", async () => {
    const { sendMessage } = await import("./chat");
    const { memoryId } = await import("./memoryIdLogic");
    const p = { id: "mp", name: "M", folder: "/m", kitchen: { host: "local", name: "m" }, chief: "AD" };
    const compact = memoryId({ project: "mp", source: "saved", storageId: "site-matches-app" });
    const sent: unknown[] = [];
    Object.assign(app.state, { status: new Map(), projects: [p] });
    app.call.mockImplementation(async (cmd: string, a?: { text: string }) => {
      if (cmd === "memories_list") return [{ key: "site-matches-app", text: "The site matches the app." }];
      if (cmd === "chat_send") sent.push(a!.text);
      return null;
    });
    await sendMessage(p as never, `Please follow ${compact}.`);
    expect(sent).toEqual(["Please follow mem-site-matches-app."]);
    app.call.mockReset();
  });

  it("honors explicit recipients while Help is open, and leaves a plain follow-up with Help", async () => {
    const { chat, sendMessage } = await import("./chat");
    setupFanout();
    const help = { type: "bot" as const, id: "fan-help", at: 1, alias: "help", role: "me" as const, from: "", text: "@help" };
    const sent: { to: string; cook?: string; text: string }[] = [];
    app.call.mockImplementation(async (cmd: string, a) => {
      if (cmd !== "chat_send") return null;
      sent.push(a);
      return { type: "sent", id: `help-${sent.length}`, at: sent.length, text: a.text, to: a.to, cook: a.cook, label: a.cook ?? "AP", group_id: a.groupId };
    });
    try {
      chat.threads.set(fanHome.id, [help]);
      const addressed = "Could @AP and @Dragon check this?";
      expect(await sendMessage(fanHome as never, addressed)).toBe(true);
      expect(sent.map(({ to, cook, text }) => [to, cook, text])).toEqual([[fanHome.id, undefined, addressed], [fanHome.id, "dragon", addressed]]);
      chat.threads.set(fanHome.id, [help]);
      await sendMessage(fanHome as never, "Where are my settings?");
      await sendMessage(fanHome as never, "@help How do I add @Dragon?");
      expect(sent.slice(2).map(({ to, cook, text }) => [to, cook, text])).toEqual([
        [fanHome.id, undefined, "@help Where are my settings?"],
        [fanHome.id, undefined, "@help How do I add @Dragon?"],
      ]);
    } finally { app.call.mockReset(); }
  });

  it("can send to the Concierge while a Help conversation is open", async () => {
    const { chat, sendMessage } = await import("./chat");
    const p = { id: "hp", name: "H", folder: "/h", kitchen: { host: "local", name: "h" }, chief: "AD" };
    const sent: unknown[] = [];
    Object.assign(app.state, { status: new Map(), projects: [p] });
    chat.threads.set("hp", [{ type: "bot", id: "help1", at: 1, alias: "help", role: "me", from: "", text: "@help", author: { name: "", role: "host" } }]);
    app.call.mockImplementation(async (cmd: string, a?: { text: string; to: string }) => {
      if (cmd === "chat_send") sent.push([a!.to, a!.text]);
      return null;
    });
    await sendMessage(p as never, "👍", "quoted", false);
    expect(sent).toEqual([["hp", "👍"]]);
    app.call.mockReset();
  });

  it("sends a guest's @agent to that agent in the room's project, and anything else to its Concierge", async () => {
    const { sendMessage } = await import("./chat");
    const room = { id: "rm", name: "Sparkle", folder: "", kitchen: { host: "the owner's Mac", name: "kitchen" }, chief: "AD" };
    const other = { id: "ot", name: "Other", folder: "/o", kitchen: { host: "local", name: "o" }, chief: "BE" };
    const agents = { agents: [{ name: "sous", role: "sous" }, { name: "app", role: "eng" }] };
    const sent: unknown[] = [];
    Object.assign(app.state, { role: "guest", status: new Map([["rm", agents]]), projects: [room, other] });
    app.call.mockImplementation(async (cmd: string, a?: { to: string; text: string; cook?: string }) => {
      if (cmd === "chat_send") sent.push([a!.to, a!.text, a!.cook ?? null]);
      return null;
    });
    for (const text of ["@app make it blue", "make it blue", "@BE hi", "@grok hi", "thanks @app", "@app and @AD check this"]) await sendMessage(room as never, text);
    expect(sent).toEqual([
      ["rm", "@app make it blue", "app"],
      ["rm", "make it blue", null],
      ["rm", "@BE hi", null],
      ["rm", "@grok hi", null],
      ["rm", "thanks @app", null],
      ["rm", "@app and @AD check this", "app"],
    ]);
    app.call.mockReset();
    Object.assign(app.state, { role: "host" });
  });
});

describe("a message to an Owner's own agent", () => {
  const p = { id: "op", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "y" }, chief: "AD" };
  const finch = { handle: "finch", project: "", label: "finch (Dana Ruiz's agent)", owned: { member: "m-dana", owner: "Dana Ruiz", name: "finch", runtime: "codex" } };
  const wren = { handle: "wren", project: "", label: "wren (Ana's agent)", owned: { member: "m-ana", owner: "Ana", name: "wren", runtime: "claude" } };
  const setUp = async (role: "host" | "guest", fail?: string) => {
    const m = await import("./chat");
    m.ownerAgentsFrom(() => [finch, wren]);
    m.chat.sendError.clear();
    m.chat.threads.delete("op");
    const sent: unknown[] = [];
    Object.assign(app.state, { role, joined: [], projects: [p], status: new Map([["op", { agents: [{ name: "sous", role: "sous" }, { name: "app", role: "eng" }] }]]) });
    app.call.mockReset();
    app.call.mockImplementation(async (cmd: string, a?: Record<string, unknown>) => {
      if (cmd === "owner_agent_ask") {
        if (fail) throw { kind: "failed", message: fail };
        sent.push(["owner", a!.member, a!.agent, a!.text]);
      }
      if (cmd === "chat_send") sent.push(["project", a!.cook ?? null, a!.text]);
      return null;
    });
    return { ...m, sent };
  };
  const done = async () => {
    (await import("./chat")).ownerAgentsFrom(() => []);
    app.call.mockReset();
    Object.assign(app.state, { role: "host" });
  };

  it("goes to that agent alone, from the host when it is the only one named and from a guest when it leads", async () => {
    const host = await setUp("host");
    for (const text of ["@finch check the page", "Hey @finch, check the page", "@app look at what @finch said", "@AD ask @finch", "hi @finch and @wren", "`@finch` is new"]) await host.sendMessage(p as never, text);
    expect(host.sent).toEqual([
      ["owner", "m-dana", "finch", "@finch check the page"],
      ["owner", "m-dana", "finch", "Hey @finch, check the page"],
      ["project", "app", "@app look at what @finch said"],
      ["project", null, "@AD ask @finch"],
      ["project", null, "hi @finch and @wren"],
      ["project", null, "`@finch` is new"],
    ]);
    const guest = await setUp("guest");
    for (const text of ["@finch check the page", "thanks @finch"]) await guest.sendMessage(p as never, text);
    expect(guest.sent).toEqual([["owner", "m-dana", "finch", "@finch check the page"], ["project", null, "thanks @finch"]]);
    await done();
  });

  it("goes neither to them nor to Help for a person's whole name that starts with theirs", async () => {
    const { agentWordsFrom } = await import("./chat");
    agentWordsFrom((_, text) => text.replace(/@(?:finch|help) Lee/g, (name) => "\0".repeat(name.length)));
    try {
      const host = await setUp("host");
      for (const text of ["@finch Lee, ready?", "@finch Lee, ask @finch", "@help Lee and @app, look"]) await host.sendMessage(p as never, text);
      expect(host.sent).toEqual([["project", null, "@finch Lee, ready?"], ["owner", "m-dana", "finch", "@finch Lee, ask @finch"], ["project", "app", "@help Lee and @app, look"]]);
      const guest = await setUp("guest");
      await guest.sendMessage(p as never, "@finch Lee, ready?");
      expect(guest.sent).toEqual([["project", null, "@finch Lee, ready?"]]);
    } finally {
      agentWordsFrom((_, text) => text);
      await done();
    }
  });

  it("shows in the project it was sent from, leaving this Mac's other joined projects as they were", async () => {
    const { sendMessage } = await setUp("guest");
    const other = { room: "first", member: "m-sam", outbox: [] };
    const waiting = { id: "o1", at: 1, text: "@finch check the page", agent: { member: "m-dana", name: "finch" }, ack: null };
    const before = (app.state as { joined?: unknown }).joined;
    Object.assign(app.state, { joined: [other, { room: "op", member: "m-kim", outbox: [] }] });
    const send = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd: string, a?: Record<string, unknown>) => (cmd === "guest_view" ? (a?.id === "op" ? { room: "op", member: "m-kim", outbox: [waiting] } : null) : send(cmd, a)));
    try {
      expect(await sendMessage(p as never, "@finch check the page")).toBe(true);
      expect(app.call).toHaveBeenCalledWith("owner_agent_ask", { id: "op", member: "m-dana", agent: "finch", text: "@finch check the page" });
      expect((app.state as { joined?: unknown }).joined).toEqual([other, { room: "op", member: "m-kim", outbox: [waiting] }]);
    } finally {
      Object.assign(app.state, { joined: before });
      await done();
    }
  });

  it("says who it goes to while it's written, and no one when it would be refused", async () => {
    const { draftRecipients } = await setUp("host");
    expect(draftRecipients(p as never, "@finch check the page")).toEqual(["finch (Dana Ruiz's agent)"]);
    expect(draftRecipients(p as never, "@finch")).toEqual([]);
    expect(draftRecipients(p as never, "@finch yes", "quoted")).toEqual([]);
    await done();
  });

  it("is refused in a channel for chosen agents, naming whose Mac it runs on as they spell it", async () => {
    const m = await setUp("host");
    const { sendMessage, chat, sent } = m;
    const answer = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd: string, a?: Record<string, unknown>) =>
      cmd === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "room", at: 1, agents: ["app"] }], placed: {}, names: {} } : answer(cmd, a));
    const { channelsOf, limitedChannel } = await import("./components/channelsPanel");
    channelsOf("op");
    await vi.waitFor(() => expect(limitedChannel("op", "c1")).not.toBeNull());
    for (const [owner, whose] of [["drodio", "DROdio"], ["Dana Ruiz", "Dana Ruiz"], [" ", "its person"]]) {
      m.ownerAgentsFrom(() => [{ ...finch, owned: { ...finch.owned, owner } }]);
      expect(await (sendMessage as (...a: unknown[]) => Promise<boolean>)(p, "@finch look", undefined, false, undefined, [], "c1")).toBe(false);
      expect(chat.sendError.get("op")).toBe(`@finch runs on ${whose}'s Mac, and this channel holds only some of the project's own agents. Write to it in another channel.`);
    }
    expect(sent).toEqual([]);
    await done();
  });

  it("is refused with a quote, an attachment or no words, sending nothing", async () => {
    const { sendMessage, chat, sent } = await setUp("host");
    const said = async (...args: unknown[]) => {
      expect(await (sendMessage as (...a: unknown[]) => Promise<boolean>)(p, ...args)).toBe(false);
      return chat.sendError.get("op");
    };
    expect(await said("@finch")).toBe("Say something after @finch.");
    expect(await said("@finch yes", "quoted")).toBe("@finch takes a message of its own, not a reply or a quote. Write to it in the channel without the quote.");
    const words = "@finch runs on another Mac and takes words only. Remove what's attached.";
    expect(await said("@finch look\n\nAttached:\n- /tmp/a.pdf", undefined, true, "@finch look")).toBe(words);
    expect(await said("@finch look\n\n![a](data:image/png;base64,AAAA)", undefined, true, "@finch look")).toBe(words);
    expect(await said("@finch look", undefined, true, "@finch look", ["sketch-1"])).toBe(words);
    expect(sent).toEqual([]);
    await done();
  });

  it("is refused before it goes when it is over the 20,000 characters an agent's Mac takes, from the host and from a guest", async () => {
    for (const role of ["host", "guest"] as const) {
      const { sendMessage, chat, sent } = await setUp(role);
      // Counted as the host's app counts them: an emoji is one.
      const longest = "@finch " + "😀".repeat(20_000 - 7);
      expect(await sendMessage(p as never, `${longest}!`)).toBe(false);
      expect(chat.sendError.get("op")).toBe("That's too long for @finch, which takes 20,000 characters at most. Shorten it and send it again.");
      expect(sent).toEqual([]);
      expect(await sendMessage(p as never, longest)).toBe(true);
      expect(sent).toHaveLength(1);
      await done();
    }
  });

  it("hands the words back with the reason when it doesn't go", async () => {
    const { sendMessage, chat } = await setUp("host", "Dana Ruiz's agent can't take messages until Dana Ruiz opens the newest Yoke.");
    expect(await sendMessage(p as never, "@finch hi")).toBe(false);
    expect(chat.sendError.get("op")).toBe("Dana Ruiz's agent can't take messages until Dana Ruiz opens the newest Yoke.");
    await done();
  });
});

describe("messageAuthor", () => {
  it("names a person's message author by id and name, the host's as the host, and nothing for anything else", async () => {
    const { chat, messageAuthor } = await import("./chat");
    chat.threads.set("ma", [
      { type: "sent", id: "m-host", at: 1, text: "hi", to: "ma", label: "Concierge" },
      { type: "sent", id: "m-ana", at: 2, text: "hi", to: "ma", label: "Concierge", author: { id: "a", name: "Ana", role: "guest" } },
      { type: "posted", id: "m-post", at: 3, file: "x.md", text: "from the Concierge" },
      { type: "steered", id: "m-steer", at: 4, text: "go", to: "ma", label: "eng1", cook: "eng1", entered: true, author: { id: "b", name: "Ben", role: "guest" } },
      { type: "bot", id: "m-bot", at: 5, alias: "plow", role: "me", from: "", text: "handed off", author: { name: "Concierge", role: "host" } },
    ]);
    expect(messageAuthor("ma", "m-steer")).toEqual({ id: "b", name: "Ben", host: false });
    expect(messageAuthor("ma", "m-bot")).toBeNull();
    expect(messageAuthor("ma", "m-host")).toEqual({ name: "", host: true });
    expect(messageAuthor("ma", "m-ana")).toEqual({ id: "a", name: "Ana", host: false });
    expect(messageAuthor("ma", "m-post")).toBeNull();
    expect(messageAuthor("ma", "nope")).toBeNull();
    expect(messageAuthor("other", "m-ana")).toBeNull();
  });
});

describe("tellConcierge", () => {
  it("asks for an unwatched send to the Concierge only when told to", async () => {
    const { tellConcierge } = await import("./chat");
    const sent: Record<string, unknown>[] = [];
    app.call.mockImplementation(async (cmd: string, a) => {
      if (cmd === "chat_send") sent.push(a);
      return null;
    });
    const p = { id: "site", name: "Site" } as never;
    try {
      expect(await tellConcierge(p, "setup", true)).toBe(true);
      expect(await tellConcierge(p, "hello")).toBe(true);
      expect(sent.map(({ cook, unwatched }) => [cook, unwatched])).toEqual([["sous", true], ["sous", undefined]]);
    } finally {
      app.call.mockReset();
    }
  });
});

describe("a host's message to its own project's lead", () => {
  it("reads the swarm again once it is sent, so the waiting line can say where it waits", async () => {
    const { sendToLead } = await import("./chat");
    const p = { id: "own", name: "Own", kitchen: { host: "local", name: "k" } };
    app.call.mockReset();
    app.refreshProject.mockReset();
    app.call.mockImplementation(async (cmd: string) => (cmd === "chat_send" ? { type: "sent", id: "m1", at: Date.now(), text: "hi", to: "own", label: "Concierge" } : null));
    expect(await sendToLead(p as never, "Is the relay up?")).toBe(true);
    expect(app.call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ id: "own", to: "own" }));
    expect(app.refreshProject).toHaveBeenCalledWith("own");
  });
});
