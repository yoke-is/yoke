// @vitest-environment happy-dom
// What a change outside the thread (a task, an agent, a person, a channel) makes again: only the
// messages that show it (../messageReads).
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { GENERAL } from "../channelsLogic";
import { observeStop } from "../stopSignal";
import { NEEDS_ANSWER_MARKER } from "../thread";

const answers: Record<string, (args: Record<string, unknown>) => unknown> = {};
const app = { call: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => answers[cmd]?.(args) ?? null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", view: "chat", mode: { kind: "view" }, joined: [] as unknown[], projects: [] as unknown[], selected: "p", relayUp: false, status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("./promptRail", () => ({ promptRail: () => ({ el: document.createElement("div"), update: () => {}, layout: () => {}, back: () => {} }) }));

const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const site = { ...project, id: "q", name: "Site", chief: "Nell" };
const agent = (name: string, more = {}) => ({ name, role: "cook", backend: "codex", state: "idle", active: null, ...more });
const asked = (id: string, at: number, text: string, more = {}) => ({ type: "sent", id, at, text, to: "p", label: "AD", ...more });
const answer = (id: string, at: number, text: string) => ({ type: "reply", id, at, file: `${id}.md`, seq: null, is_final: true, text });
const posted = (id: string, at: number, text: string) => ({ type: "posted", id, at, file: `${id}.md`, text });
const photo = "data:image/png;base64,YW5h";

type Loaded = [typeof import("../chat"), typeof import("./chatView"), typeof import("../agents"), typeof import("./agentChatLogPanel")];
let loaded: Loaded;
// One after another: they import each other, and loaded together with the app mocked they can wait on one another.
beforeAll(async () => { loaded = [await import("../chat"), await import("./chatView"), await import("../agents"), await import("./agentChatLogPanel")]; }, 60_000);
const taskMaps = () => { const { chat } = loaded[0]; return [chat.beadIds, chat.beadColumns, chat.beadNeedsYou, chat.beadHeld, chat.beadMarks, chat.beadPriority, chat.beadSizes, chat.filedFor, chat.workFor, chat.beadOwners]; };
beforeEach(() => {
  observeStop(false);
  Object.assign(app.state, { role: "host", projects: [project, site], joined: [] });
  app.state.status.set("p", { kitchen_id: "k", agents: [agent("AD", { role: "sous", backend: "claude" }), agent("cx-g")] });
  app.state.status.set("q", { kitchen_id: "k2", agents: [agent("nell", { role: "sous", backend: "codex" })] });
});
afterEach(() => {
  const [{ chat }, { chatView, keepTurns }, { agents }] = loaded;
  chat.threads.set("p", []);
  for (const m of taskMaps()) m.clear();
  chat.beadReadPending.clear();
  chat.bots = { ...chat.bots, aliases: {} };
  agents.aliases = {};
  chatView(project as never);
  keepTurns.check = true;
  for (const k of Object.keys(answers)) delete answers[k];
});

/** The chat over `events`: `after(change)` is what `change` did to it. */
function chatOf(...events: object[]) {
  const [{ chat }, { chatView, keepTurns }] = loaded;
  chat.threads.set("p", events as never);
  const draw = () => {
    const before = keepTurns.made;
    const el = chatView((app.state.projects as object[])[0] as never);
    return { el, made: keepTurns.made - before };
  };
  const msg = (key: string) => draw().el.querySelector<HTMLElement>(`[data-msg="${key}"]`)!;
  draw();
  /** How many messages `change` has made again, and that a second redraw makes none. */
  const after = (change: () => void) => {
    change();
    // The check draws every message again, which this counts.
    keepTurns.check = false;
    const counted = [draw().made, draw().made];
    keepTurns.check = true;
    draw();
    return counted;
  };
  return { chat, draw, msg, after };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

/** The project's tasks as a read of them leaves them. */
function tasks(list: { id: string; status?: string; assignee?: string; priority?: number; labels?: string[]; description?: string; parent?: string; title?: string }[]) {
  const [{ noteBeads }] = loaded;
  noteBeads("p", list.map((b) => ({ title: b.id, status: "open", labels: [], description: "", issue_type: "task", dependencies: [], ...b })) as never);
}

it("makes only the messages naming a task again when it changes state, and the one it was filed for", () => {
  const ask = "01KZ0000000000000000000001";
  const c = chatOf(
    asked(ask, 1, "Please paint the shed door blue"), answer(ask, 2, "On it"),
    posted("one", 3, "yoke-1 is first"), posted("both", 4, "yoke-1, then yoke-2"), posted("two", 5, "yoke-2 is next"),
    ...Array.from({ length: 20 }, (_, i) => posted(`n${i}`, 10 + i, `Nothing about tasks, ${i}`)),
  );
  const list = (status: string, more = {}) => [{ id: "yoke-1", status, description: `Asked in msg-${ask}.`, ...more }, { id: "yoke-2" }];
  expect(c.after(() => tasks(list("open")))).toEqual([4, 0]);
  const work = () => c.draw().el.querySelector(".work-state")?.textContent;
  expect(work()).toBe("Received");
  const other = c.msg("two#0");
  expect(c.after(() => tasks(list("in_progress", { assignee: "cx-g" })))).toEqual([3, 0]);
  expect(work()).toBe("Working: cx-g");
  expect(c.msg("two#0") === other).toBe(true);
  // The same list read again.
  expect(c.after(() => tasks(list("in_progress", { assignee: "cx-g" })))).toEqual([0, 0]);
});

it.each<[string, object, (el: HTMLElement) => unknown, unknown, unknown]>([
  ["its priority", { priority: 1 }, (el) => el.querySelector(".task-id-pill")!.outerHTML.includes("P1"), false, true],
  ["a needs-you label", { labels: ["needs-you"] }, (el) => /needs you/i.test(el.querySelector(".task-id-pill")!.outerHTML), false, true],
  ["its size", { labels: ["size:L"] }, (el) => el.querySelector(".task-id-pill")!.textContent!.endsWith("L"), false, true],
  ["its column", { status: "closed" }, (el) => /done/i.test(el.querySelector(".task-id-pill")!.outerHTML), false, true],
])("shows %s changing on the message naming the task", (_, change, shown, was, now) => {
  const c = chatOf(posted("a", 1, "See yoke-1"), posted("z", 2, "Nothing here"));
  tasks([{ id: "yoke-1" }]);
  expect(shown(c.msg("a#0"))).toBe(was);
  expect(c.after(() => tasks([{ id: "yoke-1", ...change }]))).toEqual([1, 0]);
  expect(shown(c.msg("a#0"))).toBe(now);
});

it("makes a new task's id a pill, and says an ask isn't filed only once the tasks are read", () => {
  const c = chatOf(asked("a", 1, "Please paint the shed door blue"), answer("a", 2, "Sure"), posted("b", 3, "See yoke-9"), posted("z", 4, "Nothing here"));
  tasks([{ id: "yoke-1" }]);
  c.chat.beadReadPending.add("p");
  const notFiled = () => c.draw().el.querySelector(".not-filed") !== null;
  expect([notFiled(), c.msg("b#0").querySelector(".task-id-pill")]).toEqual([false, null]);
  expect(c.after(() => c.chat.beadReadPending.delete("p"))).toEqual([1, 0]);
  expect(notFiled()).toBe(true);
  expect(c.after(() => tasks([{ id: "yoke-1" }, { id: "yoke-9" }]))).toEqual([1, 0]);
  expect(c.msg("b#0").querySelector(".task-id-pill")).not.toBeNull();
});

it("follows on an ask alone who works on its task, and which task was filed for it", () => {
  const ask = "01KZ0000000000000000000002";
  const c = chatOf(asked(ask, 1, "Please paint the shed door blue"), answer(ask, 2, "On it"), posted("one", 3, "yoke-1 is first"));
  const line = (kind: string) => c.draw().el.querySelector(kind)?.textContent;
  const working = (assignee: string) => tasks([{ id: "yoke-1", status: "in_progress", assignee, description: `Asked in msg-${ask}.` }, { id: "yoke-2" }]);
  working("cx-g");
  const filed = () => c.draw().el.querySelector<HTMLElement>(".filed [data-bead-id]")?.dataset.beadId;
  expect([line(".work-state"), filed()]).toEqual(["Working: cx-g", "yoke-1"]);
  expect(c.after(() => working("cx-h"))).toEqual([1, 0]);
  expect(line(".work-state")).toBe("Working: cx-h");
  expect(c.after(() => c.chat.filedFor.set("p", new Map([[ask, ["yoke-2"]]])))).toEqual([1, 0]);
  expect(filed()).toBe("yoke-2");
});

it("stops saying an ask isn't filed once the task its answer names in code is listed", () => {
  const c = chatOf(asked("a", 1, "Please paint the shed door blue"), answer("a", 2, "It is `zeta-1`"), posted("z", 3, "Nothing here"));
  tasks([{ id: "yoke-1" }]);
  const notFiled = () => c.draw().el.querySelector(".not-filed") !== null;
  expect(notFiled()).toBe(true);
  expect(c.after(() => tasks([{ id: "yoke-1" }, { id: "zeta-1" }]))).toEqual([1, 0]);
  expect(notFiled()).toBe(false);
});

it("makes only the messages naming an agent again when it is renamed, changes runtime or leaves", () => {
  const [, , { agents }] = loaded;
  const c = chatOf(posted("a", 1, "cx-g has it"), asked("b", 2, "Ask @cx-g"), answer("b", 3, "Asked"), { ...asked("d", 4, "Go"), cook: "cx-g", label: "cx-g" }, answer("d", 5, "Gone"), posted("z", 6, "Nothing here, @nobody"));
  const roster = (...more: object[]) => app.state.status.set("p", { kitchen_id: "k", agents: [agent("AD", { role: "sous", backend: "claude" }), ...more] });
  const kind = () => c.msg("a#0").querySelector(".agent-pill svg, .agent-pill .kind")?.outerHTML;
  const codex = kind();
  // What it is doing is painted on the kept message.
  expect(c.after(() => roster(agent("cx-g", { state: "busy" })))).toEqual([0, 0]);
  expect(c.after(() => roster(agent("cx-g"), agent("newcomer")))).toEqual([0, 0]);
  expect(c.after(() => roster(agent("cx-g", { backend: "claude" })))).toEqual([3, 0]);
  expect(kind()).not.toBe(codex);
  expect(c.after(() => { agents.aliases = { p: { "cx-g": "Rosa" } }; })).toEqual([2, 0]);
  expect(c.after(() => roster())).toEqual([3, 0]);
  expect(c.msg("a#0").querySelector(".agent-pill")).toBeNull();
});

it("makes the name an agent is given a pill where it was written before", () => {
  const [, , { agents }] = loaded;
  const c = chatOf(posted("a", 1, "Rosa has it"), posted("z", 2, "Nothing here"));
  expect(c.msg("a#0").querySelector(".agent-pill")).toBeNull();
  expect(c.after(() => { agents.aliases = { p: { "cx-g": "Rosa" } }; })).toEqual([1, 0]);
  expect(c.msg("a#0").querySelector(".agent-pill")?.textContent).toContain("Rosa");
});

it("shows another project's agent on the message that mentions it once its roster is read", () => {
  app.state.status.delete("q");
  const c = chatOf(asked("a", 1, "Ask @Nell"), answer("a", 2, "Asked"), posted("z", 3, "Nothing here"));
  const icon = () => c.msg("a").querySelector(".bubble .agent-pill svg, .bubble .agent-pill .kind") !== null;
  expect(icon()).toBe(false);
  expect(c.after(() => app.state.status.set("q", { kitchen_id: "k2", agents: [agent("nell", { role: "sous" })] }))).toEqual([1, 0]);
  expect(icon()).toBe(true);
});

it("makes a channel's name a pill once the project has that channel, and text again once it is renamed", () => {
  const joined = (...names: string[]) => [{ room: "p", member: "m1", name: "Sam", outbox: [], access: "collaborator", admitted: true, host: null, channels: { channels: [{ id: GENERAL, name: "General" }, ...names.map((name) => ({ id: "g", name }))], placed: {}, names: {} } }];
  Object.assign(app.state, { role: "guest", joined: joined() });
  const c = chatOf(posted("a", 1, "Moved to #garden"), posted("y", 2, "Fixes #12"), posted("z", 3, "Nothing here"));
  const pill = () => c.msg("a#0").querySelector(".channel-mention")?.textContent;
  expect(pill()).toBeUndefined();
  expect(c.after(() => { app.state.joined = joined("garden"); })).toEqual([1, 0]);
  expect(pill()).toBe("#garden");
  expect(c.after(() => { app.state.joined = joined("yard"); })).toEqual([1, 0]);
  expect(pill()).toBeUndefined();
});

it("shows a member's photo beside their @mention and on their message once it loads, in a project on the server", async () => {
  let arrive = (_: string) => {};
  answers.person_photo = () => new Promise<string>((r) => (arrive = r));
  const person = (id: string, name: string, address: string | null = null) => ({ id, name, photo: address, role: "owner", admitted: true, online: false });
  const room = (...people: object[]) => [{ room: "p", member: "m9", name: "Sam", host: null, server: { requests: {}, mine: false, people }, access: "collaborator", admitted: true, outbox: [] }];
  Object.assign(app.state, { role: "guest", joined: room(person("m9", "Sam"), person("u1", "Ana Lee", "https://img.clerk.com/ana-w")) });
  const c = chatOf(posted("a", 1, "Over to @Ana"), posted("b", 2, "Over to @Ana Lee"), posted("z", 3, "Nothing here"), posted("y", 4, "Hi @Kim"));
  const face = (key: string) => c.msg(key).querySelector(".person-mention .member-avatar")!;
  expect([face("a#0").textContent, face("b#0").textContent]).toEqual(["AL", "AL"]);
  arrive(photo);
  await settle();
  expect(c.after(() => {})).toEqual([2, 0]);
  expect([face("a#0"), face("b#0")].map((f) => f.querySelector("img")?.getAttribute("src"))).toEqual([photo, photo]);
  // Someone who joins becomes a pill where they were already named.
  expect(c.after(() => { app.state.joined = room(person("m9", "Sam"), person("u1", "Ana Lee", "https://img.clerk.com/ana-w"), person("u2", "Kim")); })).toEqual([1, 0]);
  expect(c.msg("y#0").querySelector(".person-mention")?.textContent).toContain("Kim");
});

it("shows the host's new name on their messages to a guest, and on nothing else", () => {
  const joined = (name: string) => [{ room: "p", member: "m1", name: "Sam", outbox: [], access: "collaborator", admitted: true, host: { name, photo: null } }];
  Object.assign(app.state, { role: "guest", joined: joined("Dan") });
  const c = chatOf(asked("a", 1, "Ship it", { author: { name: "Dan", role: "host" } }), answer("a", 2, "Shipped"), posted("z", 3, "Nothing here"));
  expect(c.msg("a").querySelector(".person-pill")?.textContent).toBe("Dan");
  expect(c.after(() => { app.state.joined = joined("Dana Fox"); })).toEqual([1, 0]);
  expect(c.msg("a").querySelector(".person-pill")?.textContent).toBe("Dana Fox");
});

it("offers the answers to a one-reading card once they are read", async () => {
  let list = (_: unknown) => {};
  answers.readings_list = () => new Promise((r) => (list = r));
  const [a, b] = ["01KZ000000000000000000000A", "01KZ000000000000000000000B"];
  const c = chatOf(asked(a, 1, "Blue"), answer(a, 2, "OK"), asked(b, 3, "Red"), answer(b, 4, "OK"), posted("r", 5, `<!-- yoke:one-reading bead=yoke-1 a=msg-${a} b=msg-${b} -->\nPaint it blue.`), posted("z", 6, "Nothing here"));
  tasks([{ id: "yoke-1", labels: ["one-reading"] }]);
  expect(c.msg("r#0").querySelector(".reading-card")).not.toBeNull();
  expect(c.msg("r#0").querySelector(".reading-choice")).toBeNull();
  list([]);
  await settle();
  expect(c.after(() => {})).toEqual([1, 0]);
  expect(c.msg("r#0").querySelector(".reading-choice")).not.toBeNull();
});

it.each<[string, () => Promise<void> | void, (el: HTMLElement) => unknown]>([
  ["the project's Concierge is renamed", () => { app.state.projects = [{ ...project, chief: "Nora" }, site]; }, (el) => el.querySelector('[data-msg="a#0"] .who b')?.textContent],
  ["a Plow chat gets an alias", () => { loaded[0].chat.bots = { ...loaded[0].chat.bots, aliases: { plowy: "chat" } } as never; }, (el) => el.querySelectorAll('[data-msg="b"] .bubble .agent-pill').length],
  ["read-aloud is turned off", async () => {
    answers.ai_status = () => ({ enabled: false, active: false, balance_units: 0, units_per_credit: 1, problem: null });
    await (await import("./listenButton")).readStatus(true);
  }, (el) => el.querySelectorAll('[data-msg="a#0"] .listen-button').length],
  ["secret links can be made", async () => (await import("./secretLinkButton")).registerSecretItemPublisher({ canShare: () => true, open: () => {} }), (el) => el.querySelectorAll('[data-msg="a#0"] .message-secret-link').length],
  ["Help gets something to offer", async () => (await import("../help")).provideHelpOffer("dm", () => {}), (el) => el.querySelectorAll("[data-offer]").length],
])("makes messages again when %s", async (_, change, shown) => {
  const { GREETING, HELP } = await import("../help");
  const c = chatOf(posted("a", 1, "Done"), asked("b", 2, "Ask @plowy"), answer("b", 3, "Asked"),
    { type: "bot", id: "h", at: 4, alias: "help", role: "me", text: "@help", from: "me" }, { type: "bot", id: "h", at: 5, alias: "help", role: "bot", text: GREETING, from: HELP });
  const before = shown(c.draw().el);
  await change();
  const [made, again] = c.after(() => {});
  expect([made > 0, again]).toEqual([true, 0]);
  expect(shown(c.draw().el)).not.toEqual(before);
});

it("shows a filed ticket's link once it is read", async () => {
  let links = (_: unknown) => {};
  answers.help_tickets = () => new Promise((r) => (links = r));
  const { HELP } = await import("../help");
  const said = (at: number, role: string, text: string) => ({ type: "bot", id: "t", at, alias: "help", role, text, from: role === "bot" ? HELP : "me" });
  const c = chatOf(said(1, "me", "@help it broke"), said(2, "bot", "Filed. The Yoke team replies by email and on the ticket's page."));
  expect(c.draw().el.querySelector(".help-ticket")).toBeNull();
  links({ t: ["https://yoke.is/support/t/1"] });
  await settle();
  expect(c.draw().el.querySelector(".help-ticket a")?.textContent).toBe("Open your ticket");
});

it("draws again only the agent log's lines that show what changed", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const [{ chat }, , , log] = loaded;
  const line = (id: string, at: number, text: string) => ({ type: "agent_chat", id, at, from: { name: "AD", project: "p" }, to: { name: "cx-g", project: "p" }, text });
  let list: object[] = [];
  answers.memories_list = () => [...list];
  chat.threads.set("p", [line("a", 1, "Take yoke-1"), line("b", 2, "Kept in mem:harbour-lamp"), line("c", 3, "Nothing here"),
    // Names its task past what a row shows of it.
    { ...line("d", 4, `${"Take the next one, please. ".repeat(8)}It is yoke-1`), activity: "ticket" }] as never);
  log.dropAgentChatLogs(new Set());
  log.openAgentChatLog("p");
  const names = () => {
    const panel = log.agentChatLogPanel(project as never)!;
    return Object.fromEntries([...panel.querySelectorAll<HTMLElement>(".agent-chat")].map((r) => [r.dataset.msg, r.querySelector<HTMLElement>(".agent-chat-preview")!]));
  };
  try {
    names();
    await vi.advanceTimersByTimeAsync(10);
    const first = names();
    tasks([{ id: "yoke-1" }]);
    const listed = names();
    expect(["a", "b", "c", "d"].map((id) => listed[id] === first[id])).toEqual([false, true, true, false]);
    expect((listed.d.parentElement!.querySelector(":scope > [data-bead-id]") as HTMLElement | null)?.dataset.beadId).toBe("yoke-1");
    expect(listed.a.parentElement!.querySelector(".task-id-pill")).not.toBeNull();
    // A memory saved after its line was drawn.
    const detail = () => (names().b.querySelector(".mem-pill") as HTMLElement).title;
    expect(detail()).not.toContain("The lamp is green");
    list = [{ key: "harbour-lamp", text: "The lamp is green" }];
    await vi.advanceTimersByTimeAsync(31_000);
    names();
    await vi.advanceTimersByTimeAsync(10);
    expect(detail()).toContain("The lamp is green");
    expect(names().c === first.c).toBe(true);
  } finally {
    vi.useRealTimers();
    log.dropAgentChatLogs(new Set());
  }
});

it("looks through the agents once in a redraw, however long a question waiting for the person is", () => {
  const question = (paragraphs: number) => ({ type: "agent_chat", id: `n${paragraphs}`, at: 1, from: { name: "AP", project: "q" }, to: { name: "AD", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\n${"Shall cx-g do this part?\n\n".repeat(paragraphs)}` });
  const looks = (paragraphs: number) => {
    const c = chatOf(posted("z", 0, "Nothing here"), question(paragraphs));
    expect(c.draw().el.querySelectorAll(".agent-needs-you .agent-pill").length).toBeGreaterThanOrEqual(paragraphs);
    const get = vi.spyOn(app.state.status, "get");
    try {
      c.draw();
      return get.mock.calls.filter(([id]) => id === "q").length;
    } finally {
      get.mockRestore();
    }
  };
  expect(looks(30)).toBe(looks(1));
});

it("refuses a message being made that reads a guarded field without noting it", async () => {
  const [{ chat }] = loaded;
  const { noting, onlyThroughRead, read } = await import("../messageReads");
  expect(() => noting(true, () => chat.beadColumns)).toThrow("read chat.beadColumns directly");
  expect(noting(true, () => read(() => chat.beadColumns.size)).value).toBe(0);
  // One made anew on every redraw may, and so may a button pressed later.
  expect(noting(false, () => chat.beadColumns).value).toBe(chat.beadColumns);
  const state = onlyThroughRead("state", { status: 1, role: "host" }, ["role"]);
  expect(noting(true, () => state.role).value).toBe("host");
  expect(() => noting(true, () => state.status)).toThrow("read state.status directly");
});

it("asks a noted question again only once what its answer is worked out from is another object", async () => {
  const { noting, read, stillTrue } = await import("../messageReads");
  let list = ["one"];
  const ask = vi.fn(() => list.length);
  const { made } = noting(true, () => read(ask, () => list));
  expect([stillTrue(made), ask.mock.calls.length]).toEqual([true, 1]);
  list = ["other"];
  expect([stillTrue(made), stillTrue(made), ask.mock.calls.length]).toEqual([true, true, 2]);
  list = ["one", "two"];
  expect([stillTrue(made), stillTrue(made)]).toEqual([false, false]);
});
