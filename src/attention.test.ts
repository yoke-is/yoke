import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { call, showNotice, state, toast } = vi.hoisted(() => ({ call: vi.fn(async () => {}), showNotice: vi.fn(), state: { mode: { kind: "view" }, view: "chat", projects: [] as { id: string; name: string }[], selected: null as string | null, role: "host" }, toast: vi.fn() }));
vi.mock("./app", () => ({ call, select: vi.fn(), setMode: vi.fn(), setView: vi.fn(), showNotice, state }));
vi.mock("./components/toast", () => ({ toast }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
const { Attention, QUIET_MS, bannerAboutTask, firstLine, itemsIn, tellAboutTask } = await import("./attention");
import { personMentions } from "./peopleMentionLogic";
import { authoredMentions, HOST, ROOM_MARKER, turns, type Author, type ChatEvent } from "./thread";

const sam: Author = { id: "m-sam", name: "Sam", role: "guest" };
const sent = (id: string, author: Author = HOST): ChatEvent => ({ type: "sent", id, at: 1, text: `ask ${id}`, to: "Y", label: "AD", author });
const reply = (id: string, text: string, is_final = true, file = `${id}.md`): ChatEvent => ({ type: "reply", id, at: 2, file, seq: is_final ? null : 1, is_final, text });
const posted = (id: string, text: string): ChatEvent => ({ type: "posted", id, at: 3, file: `${id}.md`, text });
const deleted = (id: string): ChatEvent => ({ type: "cancelled", id, at: 4, deleted: true });
const away = { looking: false, inFront: false, now: 100_000 };

describe("itemsIn", () => {
  it("counts answers to the viewer's messages and others' messages, nothing else", () => {
    const events = [sent("a"), reply("a", "note", false, "a.1.md"), reply("a", "Done."), sent("b", sam), reply("b", "Hi Sam."), sent("c"), reply("c", `${ROOM_MARKER}\nnot for me`)];
    expect(itemsIn(events, HOST).map((i) => i.key)).toEqual(["sent|b", "reply|a|a.md"]);
    expect(itemsIn(events, sam).map((i) => i.key)).toEqual(["sent|a", "sent|c", "reply|b|b.md"]);
  });
  it("leaves out a deleted answer and a reviewer's edit of it, and keeps the other answers", () => {
    const edit = reply("a", "_Reviewer edit: shorter_\n\nthe secret\n\n<!-- yoke:reviews r1.md -->", true, "r2.md");
    const events = [sent("a"), reply("a", "a secret", true, "r1.md"), edit, reply("a", "Done.", true, "r3.md")];
    expect(itemsIn([...events, deleted("a/r1.md")], HOST).map((i) => i.text)).toEqual(["Done."]);
  });
  it("folds a thread with nothing quiet in it once, for the chat too, and leaves quiet posts out", () => {
    let folds = 0;
    const ask = Object.defineProperty(sent("a"), "to", { enumerable: true, get: () => (folds++, "Y") });
    const events = [ask, reply("a", "Done.")];
    expect(itemsIn(events, HOST).map((i) => i.key)).toEqual(["reply|a|a.md"]);
    turns(events);
    expect(folds).toBe(1);
    expect(itemsIn([...events, posted("q", "<!-- yoke:quiet -->\nRoutine?")], HOST).map((i) => i.key)).toEqual(["reply|a|a.md"]);
  });
  it("looks for a mention only in a message with an @, and not in its code", () => {
    const split = vi.spyOn(String.prototype, "split");
    try {
      expect(authoredMentions("No one is named here.\n\nNor `here`.")).toEqual([]);
      expect(split).not.toHaveBeenCalled();
    } finally {
      split.mockRestore();
    }
    expect(authoredMentions("Ask @Mark, not `@Ada`.")).toEqual(["mark"]);
  });
  // presence.rs reads the same cases, so Away texts exactly the posts this Mac announces.
  it.each(JSON.parse(readFileSync(new URL("../test-fixtures/unasked-posts.json", import.meta.url), "utf8")) as { name: string; text: string; notifies: boolean }[])(
    "a post nobody asked for: $name", ({ text, notifies }) => {
      expect(itemsIn([posted("p1", text)], HOST, "AD")).toEqual(notifies ? [{ key: "posted|p1", who: "AD", text, message: "p1#0" }] : []);
    });
  it("an undelivered note marked as needing an answer notifies only the person who sent the request", () => {
    const text = "<!-- yoke:needs-answer -->\nAgent message was not delivered.";
    const note = (person?: true): ChatEvent => ({ type: "agent_chat", id: "not-delivered-r1", at: 4, from: { name: "Yoke", project: "Y" }, to: { name: "AD", project: "Y", person }, reply_to: "r1", is_final: true, text });
    expect(itemsIn([note()], HOST, "AD")).toEqual([]);
    expect(itemsIn([note(true)], HOST, "AD")).toEqual([{ key: "agent_chat|not-delivered-r1", who: "Yoke", text, message: "not-delivered-r1" }]);
  });
  it.each(["not-picked-up", "cut-short"])("a %s note notifies the person about their own message, never about an agent's request", (kind) => {
    const text = "<!-- yoke:needs-answer -->\nNot picked up: Dragon is busy and hasn't started on it.";
    const note = (to: { name: string; person?: true }): ChatEvent => ({ type: "agent_chat", id: `${kind}-r1`, at: 4, from: { name: "Yoke", project: "Y" }, to: { ...to, project: "Y" }, reply_to: "r1", is_final: false, text });
    expect(itemsIn([note({ name: "AD" })], HOST, "AD")).toEqual([]);
    for (const to of [{ name: "you" }, { name: "DROdio", person: true as const }]) expect(itemsIn([note(to)], HOST, "AD").map((i) => i.key)).toEqual([`agent_chat|${kind}-r1`]);
  });
});

describe("what one agent asks another", () => {
  // presence.rs reads the same cases, so Away and this Mac's banners leave out the same questions.
  const f = JSON.parse(readFileSync(new URL("../test-fixtures/agent-addressed-posts.json", import.meta.url), "utf8")) as { host: string; leads: string[]; agents: string[]; cases: { name: string; text: string; notifies: boolean; host?: string }[] };
  // The handles the app itself gives the person.
  const knownTo = (host: string) => ({ leads: f.leads, agents: f.agents, viewer: [...personMentions("p", [{ name: host, self: true }], []).map((m) => m.handle), "all", "all-people"] });
  const known = knownTo(f.host);
  const news = (before: ChatEvent[], after: ChatEvent[], known = knownTo(f.host)) => {
    const a = new Attention();
    a.observe("p", before, HOST, { ...away, known });
    return { a, banner: a.observe("p", after, HOST, { ...away, known }) };
  };
  it.each(f.cases)("$name", ({ text, notifies, host = f.host }) => {
    for (const { a, banner } of [news([], [posted("p1", text)], knownTo(host)), news([sent("a")], [sent("a"), reply("a", text)], knownTo(host))]) {
      expect(a.count()).toBe(notifies ? 1 : 0);
      expect(!!banner).toBe(notifies);
    }
  });
  it.each([
    ["a zero-width joiner in the name", ["می\u200Cنا"], "For Dragon, می\u200Cنا: should we ship?"],
    ["a joined emoji after the name", ["Ana"], "For Dragon, Ana 👩\u200D💻: should we ship?"],
    ["a full stop in the name", ["John", "John-Q-Public"], "@Dragon, John Q. Public: should we ship?"],
  ])("knows the viewer beside an agent: %s", (_, viewer, text) => {
    const a = new Attention();
    const known = { leads: ["Dragon"], agents: [], viewer };
    a.observe("p", [], HOST, { ...away, known });
    expect(a.observe("p", [posted("p1", text)], HOST, { ...away, known })).not.toBeNull();
  });
  it("stays no news once the agent it was for is gone", () => {
    const events = [posted("p1", "@dune can you rebase #12?")];
    const { a } = news([], events);
    expect(a.observe("p", [...events], HOST, { ...away, known: { ...known, agents: [] } })).toBeNull();
    expect(a.count()).toBe(0);
  });
});

describe("firstLine", () => {
  it("a banner for a question with no words of its own says what it needs", () => {
    const a = new Attention();
    a.observe("Y", [], HOST, { looking: false, inFront: false, now: 0 });
    const ask = { type: "posted", id: "q", at: 1, file: "q.md", text: "<!-- yoke:needs-answer -->\n<!-- yoke:resolved msg-01MA7K4A30SQ542A3WYBX82W3A -->" } as ChatEvent;
    expect(a.observe("Y", [ask], HOST, { looking: false, inFront: false, now: 1 })?.body).toBe("Needs an answer from you.");
  });

  it("takes the first line or heading as plain text, cut to fit", () => {
    expect(firstLine("\n## **Done**: the board pages now\n\nMore.")).toBe("Done: the board pages now");
    expect(firstLine(`${ROOM_MARKER}\n- one\n- two`)).toBe("one");
    expect(firstLine("> ## **A. The agent** asks\nmore")).toBe("A. The agent asks");
    expect(firstLine("x".repeat(200), 10)).toBe(`${"x".repeat(9)}…`);
    // A picture's code is never words: what is written beside it shows, else its name.
    expect(firstLine("![Main_chat](yoke-image:p.3.0.900.40.20)\nWhich one?")).toBe("Which one?");
    expect(firstLine("- ![Main_chat](data:image/png;base64,iVBORw0KGgo=)")).toBe("Picture: Main_chat");
    expect(firstLine("data:image/png;base64,iVBORw0KGgo=")).toBe("Picture");
  });
  it("shows the words that start on the line after the task a message is about", () => {
    expect(firstLine("re: epic-ep1\n- check this")).toBe("check this");
    expect(firstLine("@otter re: epic-ep1\n> quoted\nyes")).toBe("quoted");
    expect(firstLine("re: yoke-a1 re: yoke-b2.1\n```\ncode\n```")).toBe("code");
    expect(firstLine("re: my-long-proj-ab12.4.1\n- check this")).toBe("check this");
    // With no words on the next line, or words beside it, the task stays.
    expect(firstLine("re: epic-ep1")).toBe("re: epic-ep1");
    expect(firstLine("re: epic-ep1\n")).toBe("re: epic-ep1");
    expect(firstLine("re: epic-ep1\n\nAttached:\n- /tmp/a.png")).toBe("re: epic-ep1");
    expect(firstLine("re: epic-ep1 what next?\nmore")).toBe("re: epic-ep1 what next?");
    expect(firstLine("re: pricing\nmore")).toBe("re: pricing");
  });
});

it("a task's news is said in the window while Yoke is in front, and in a banner otherwise", () => {
  let front = true;
  vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => front });
  const news = { title: "Done: task-ab1 Ship it · Proj", body: "You're on its Informed list." };
  const tell = () => {
    for (const f of [call, showNotice, toast]) f.mockClear();
    tellAboutTask("p", news.title, news.body);
    return { line: showNotice.mock.calls, note: toast.mock.calls, banner: call.mock.calls };
  };
  // As task news, which showNotice keeps in sight on every page.
  expect(tell()).toEqual({ line: [["Done: task-ab1 Ship it · Proj: You're on its Informed list.", true]], note: [], banner: [] });
  front = false;
  expect(tell()).toEqual({ line: [], note: [], banner: [["notify", { thread: "p", ...news }]] });
  vi.unstubAllGlobals();
});

it("a host's task news shows nothing in the window, on the Board or any page, and is a banner only while Yoke is in the background", () => {
  let front = true;
  vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => front, querySelector: () => ({ inert: false }) });
  const tell = () => {
    for (const f of [call, showNotice, toast]) f.mockClear();
    bannerAboutTask("p", "Done: task-ab1 Ship it · Proj", "");
    return { line: showNotice.mock.calls, note: toast.mock.calls, banner: call.mock.calls };
  };
  state.mode.kind = "view";
  state.view = "board";
  expect(tell()).toEqual({ line: [], note: [], banner: [] });
  state.view = "chat";
  expect(tell()).toEqual({ line: [], note: [], banner: [] });
  front = false;
  expect(tell()).toEqual({ line: [], note: [], banner: [["notify", { thread: "p", title: "Done: task-ab1 Ship it · Proj", body: "" }]] });
  // Nothing waits to be said once Yoke is back in front: the Inbox keeps the news.
  front = true;
  expect(tell()).toEqual({ line: [], note: [], banner: [] });
  vi.unstubAllGlobals();
});

it("news told only by banner while Yoke was in the background is said in the window once it's back in front", async () => {
  let front = false;
  const listeners = new Map<string, () => void>();
  vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => front, querySelector: () => ({ inert: false }), addEventListener: (t: string, f: () => void) => listeners.set(t, f) });
  vi.stubGlobal("window", { addEventListener: (t: string, f: () => void) => listeners.set(`w:${t}`, f) });
  const { watchBanners } = await import("./attention");
  watchBanners(() => []);
  state.mode.kind = "view";
  state.view = "chat";
  // What an earlier test left unsaid goes first.
  front = true;
  listeners.get("w:focus")!();
  front = false;
  for (const f of [call, showNotice, toast]) f.mockClear();
  tellAboutTask("p", "Done: task-ab1 Ship it · Proj", "");
  tellAboutTask("p", "Blocked: task-cd2 Test it · Proj", "You're on its Informed list.");
  tellAboutTask("p", "Done: task-ab1 Ship it · Proj", "");
  tellAboutTask("p", "2 tasks changed · Proj", "Blocked: task-ef3 Fix it\nDone: task-gh4 Tag it");
  expect([showNotice.mock.calls, toast.mock.calls, call.mock.calls.length]).toEqual([[], [], 4]);
  // Still away: nothing is said yet.
  listeners.get("w:focus")!();
  expect(showNotice).not.toHaveBeenCalled();
  front = true;
  listeners.get("w:focus")!();
  // One under another, never one run-on paragraph.
  const both = "Done: task-ab1 Ship it · Proj\nBlocked: task-cd2 Test it · Proj: You're on its Informed list.\n2 tasks changed · Proj:\nBlocked: task-ef3 Fix it\nDone: task-gh4 Tag it";
  expect([showNotice.mock.calls, toast.mock.calls]).toEqual([[[both, true]], []]);
  // Said once.
  listeners.get("visibilitychange")!();
  expect(showNotice).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
});

it("a mention in a project not on screen is a notice in the window while Yoke is in front, not a Mac banner", async () => {
  vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => true, querySelector: () => ({ inert: false }) });
  const { mentionHandlesFrom, noteThread } = await import("./attention");
  mentionHandlesFrom(() => ["Mark"]);
  state.projects = [{ id: "q", name: "Site" }];
  state.selected = "other";
  state.mode.kind = "view";
  state.view = "chat";
  const said = (id: string, text: string): ChatEvent => ({ ...sent(id, sam), text } as ChatEvent);
  noteThread("q", [], HOST);
  for (const f of [call, toast]) f.mockClear();
  noteThread("q", [said("a", "@Mark can you check the copy?")], HOST);
  expect(toast.mock.calls).toEqual([["Sam mentioned you in Site: @Mark can you check the copy?", { plain: true }]]);
  expect(call.mock.calls.filter((c: unknown[]) => c[0] === "notify")).toEqual([]);
  // In the project's chat it is in sight already: no notice.
  state.selected = "q";
  toast.mockClear();
  noteThread("q", [said("a", "@Mark can you check the copy?"), said("b", "@Mark and this one")], HOST);
  expect(toast).not.toHaveBeenCalled();
  state.projects = [];
  state.selected = null;
  vi.unstubAllGlobals();
});

it("a banner for an answer from a lead with no name says Concierge, then the project", async () => {
  vi.stubGlobal("document", { visibilityState: "hidden", hasFocus: () => false, querySelector: () => null });
  const { noteThread } = await import("./attention");
  state.projects = [{ id: "Y", name: "Atlas" }];
  const asked = { ...sent("a"), label: "Atlas" } as ChatEvent;
  noteThread("Y", [asked], HOST);
  call.mockClear();
  noteThread("Y", [asked, reply("a", "Done.")], HOST);
  expect(call).toHaveBeenCalledWith("notify", expect.objectContaining({ title: "Concierge · Atlas", body: "Done." }));
  state.projects = [];
  vi.unstubAllGlobals();
});

describe("a mention in a channel that isn't on screen", () => {
  const said = (id: string, text: string): ChatEvent => ({ ...sent(id, sam), text } as ChatEvent);
  const placed: Record<string, string> = {};
  const channels = {
    of: (_: string, id: string) => placed[id],
    shown: vi.fn((): string | null => "general"),
    listed: vi.fn((): ((id: string) => boolean) | null => null),
    folded: vi.fn((_project: string): ((id: string, answer: string | null) => boolean) => () => false),
    name: (_: string, c: string) => ({ general: "General", design: "Design review" })[c] ?? c,
    refresh: vi.fn(async () => {}),
  };
  let front = true;
  let thread = 0;
  const banners = () => call.mock.calls.filter((c: unknown[]) => c[0] === "notify").map((c: unknown[]) => c[1]);
  const badge = () => (call.mock.calls.filter((c: unknown[]) => c[0] === "set_badge").at(-1) as unknown[] | undefined)?.[1];
  /** Opens a new project's chat, as the host or an invited person, with nothing said yet. */
  const open = async (role: "host" | "guest") => {
    const attention = await import("./attention");
    attention.mentionHandlesFrom(() => ["Mark"]);
    attention.channelsFrom(channels);
    const id = `c${++thread}`;
    Object.assign(state, { role, projects: [{ id, name: "Site" }], selected: id, joined: role === "host" ? [] : [{ room: id }], view: "chat" });
    state.mode.kind = "view";
    const viewer: Author = role === "host" ? HOST : { id: "m-mark", name: "Mark", role: "guest" };
    attention.noteThread(id, [], viewer);
    attention.noteSeen([id]);
    for (const f of [call, toast, channels.refresh]) f.mockClear();
    return { id, note: (events: ChatEvent[]) => attention.noteThread(id, events, viewer), see: () => attention.noteSeen([id]) };
  };
  beforeEach(() => {
    front = true;
    for (const k of Object.keys(placed)) delete placed[k];
    channels.shown.mockReturnValue("general");
    channels.listed.mockReturnValue(null);
    channels.folded.mockReturnValue(() => false);
    channels.refresh.mockImplementation(async () => {});
    vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => front, querySelector: () => ({ inert: false }) });
  });
  afterEach(() => {
    Object.assign(state, { role: undefined, projects: [], selected: null, joined: undefined });
    vi.unstubAllGlobals();
  });

  it.each(["host", "guest"] as const)("is a notice in the window naming the channel, while the %s has another one open", async (role) => {
    const { note, see } = await open(role);
    placed.a = "design";
    note([said("a", "@Mark can you check the copy?")]);
    expect(toast.mock.calls).toEqual([["Sam mentioned you in #Design review: @Mark can you check the copy?", { plain: true }]]);
    expect(banners()).toEqual([]);
    // It stays on the badge until its channel is opened.
    see();
    expect(badge()).toEqual({ count: 1 });
    channels.shown.mockReturnValue("design");
    see();
    expect(badge()).toEqual({ count: null });
  });

  it("is said, and stays unread, while a project the web app can only name is on screen", async () => {
    const { id, note, see } = await open("guest");
    Object.assign(state, { projects: [{ id, name: "Site" }, { id: "mac", name: "Flower shop", on_mac: true }], selected: "mac" });
    placed.a = "general";
    note([said("a", "@Mark can you look?")]);
    see();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(badge()).toEqual({ count: 1 });
    state.selected = id;
    see();
    expect(badge()).toEqual({ count: null });
  });

  it("waits while the list of threads is shown, but for one in the thread open beside it", async () => {
    const { note, see } = await open("host");
    Object.assign(placed, { a: "general", b: "general" });
    channels.listed.mockReturnValue((id) => id === "b");
    note([said("a", "@Mark one"), said("b", "@Mark two")]);
    expect(toast.mock.calls).toEqual([["Sam mentioned you in #General: @Mark one", { plain: true }]]);
    see();
    expect(badge()).toEqual({ count: 1 });
    channels.listed.mockReturnValue(null);
    see();
    expect(badge()).toEqual({ count: null });
  });

  it.each([["General", "general", "#General"], ["a project with no channels", null, "Site"]] as const)("is told of inside a closed thread of the open channel, in %s, until the thread is opened", async (_, shown, where) => {
    channels.shown.mockReturnValue(shown);
    const { note, see } = await open("host");
    Object.assign(placed, { a: "general", b: "general", c: "general" });
    const closed = new Set(["a"]);
    channels.folded.mockReturnValue((id, answer) => answer !== null && closed.has(id));
    const answered = (id: string, text: string): ChatEvent[] => [sent(id, sam), { type: "reply", id, at: 2, file: `${id}.md`, seq: null, is_final: true, from: "Dragon", text } as ChatEvent];
    // One in a closed thread, one in the open thread, and one in a message of the channel itself.
    const all = [...answered("a", "@Mark folded"), ...answered("b", "@Mark in the open thread"), said("c", "@Mark in the channel")];
    note(all);
    expect(toast.mock.calls).toEqual([[`Dragon mentioned you in ${where}: @Mark folded`, { plain: true }]]);
    expect(banners()).toEqual([]);
    see();
    expect(badge()).toEqual({ count: 1 });
    closed.clear();
    see();
    expect(badge()).toEqual({ count: null });
    note(all);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("counts an answer's edit as in the answer's thread, and sorts the channel into threads once a look", async () => {
    const { note } = await open("host");
    Object.assign(placed, { a: "general", b: "general" });
    channels.folded.mockReturnValue((_id, answer) => answer !== null);
    const reply = (id: string, file: string, text: string) => ({ type: "reply", id, at: 2, file, seq: null, is_final: true, from: "Dragon", text }) as ChatEvent;
    const first = [sent("a", sam), reply("a", "a.md", "_Shown before review._\n\nReady."), sent("b", sam)];
    note(first);
    channels.folded.mockClear();
    const edit = reply("a", "a-2.md", "_Reviewer edit: asks you_\n\n@Mark is it ready?\n\n<!-- yoke:reviews a.md -->");
    note([...first, edit, reply("b", "b.md", "@Mark and this")]);
    expect(turns([...first, edit])[0].replies).toHaveLength(1);
    expect(toast.mock.calls).toEqual([["Dragon mentioned you (+1 more) in #General: @Mark and this", { plain: true }]]);
    expect(channels.folded).toHaveBeenCalledTimes(1);
  });

  it.each(["host", "guest"] as const)("is a banner while Yoke isn't in front, for the %s", async (role) => {
    const { id, note, see } = await open(role);
    placed.a = "design";
    front = false;
    note([said("a", "@Mark can you check the copy?")]);
    expect(banners()).toEqual([{ thread: id, title: "Sam mentioned you · Site", body: "@Mark can you check the copy?", message: "a" }]);
    expect(toast).not.toHaveBeenCalled();
    // Back in front on General, it is still waiting in Design review.
    front = true;
    see();
    expect(badge()).toEqual({ count: 1 });
  });

  it("has its channel read when told from elsewhere, so opening it finds it", async () => {
    const { note } = await open("host");
    front = false;
    note([said("a", "@Mark one")]);
    expect(banners()).toHaveLength(1);
    expect(channels.refresh).toHaveBeenCalledTimes(1);
    placed.b = "design";
    note([said("a", "@Mark one"), said("b", "@Mark two"), said("c", "hello")]);
    expect(banners()).toHaveLength(2);
    expect(channels.refresh).toHaveBeenCalledTimes(1);
  });

  it("isn't told in the channel on screen, or in a chat that shows the whole thread", async () => {
    const { note } = await open("host");
    placed.a = "design";
    channels.shown.mockReturnValue("design");
    note([said("a", "@Mark here")]);
    channels.shown.mockReturnValue(null);
    placed.b = "elsewhere";
    note([said("a", "@Mark here"), said("b", "@Mark there")]);
    expect(toast).not.toHaveBeenCalled();
    expect(badge()).toBeUndefined();
  });

  it.each(["general", "design"])("keeps an agent's posts in their recorded channels while %s is open", async (shown) => {
    const { note, see } = await open("host");
    channels.shown.mockReturnValue(shown);
    placed.g = "general";
    placed.d = "design";
    note([posted("g", "@Mark general"), posted("d", "@Mark design")]);
    const elsewhere = shown === "general" ? "Design review: @Mark design" : "General: @Mark general";
    expect(toast.mock.calls).toEqual([[`Concierge mentioned you in #${elsewhere}`, { plain: true }]]);
    see();
    expect(badge()).toEqual({ count: 1 });
    channels.shown.mockReturnValue(shown === "general" ? "design" : "general");
    see();
    expect(badge()).toEqual({ count: null });
  });

  it("reads the channels again for a message with none recorded, and tells it once", async () => {
    const { note } = await open("host");
    let read = () => {};
    channels.refresh.mockImplementation(() => new Promise<void>((done) => { read = done; }));
    const events = [said("a", "@Mark can you check the copy?")];
    note(events);
    note([...events, said("b", "hello")]);
    expect(channels.refresh).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();
    placed.a = "design";
    read();
    await vi.waitFor(() => expect(toast.mock.calls).toEqual([["Sam mentioned you in #Design review: @Mark can you check the copy?", { plain: true }]]));
    note([...events, said("b", "hello")]);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("reads them once more for a mention that came during a read, which may not have it", async () => {
    const { note } = await open("host");
    const reads: (() => void)[] = [];
    channels.refresh.mockImplementation(() => new Promise<void>((done) => { reads.push(done); }));
    note([said("a", "@Mark one")]);
    note([said("a", "@Mark one"), said("b", "@Mark two")]);
    reads[0]();
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    expect(toast).not.toHaveBeenCalled();
    placed.b = "design";
    reads[1]();
    await vi.waitFor(() => expect(toast.mock.calls).toEqual([["Sam mentioned you in #Design review: @Mark two", { plain: true }]]));
    await new Promise((done) => setTimeout(done));
    expect(reads).toHaveLength(2);
  });

  it("keeps one from while away on the badge until its channel is known, whichever the banner names", async () => {
    const { note, see } = await open("host");
    let read = () => {};
    channels.refresh.mockImplementation(() => new Promise<void>((done) => { read = done; }));
    front = false;
    placed.b = "general";
    note([said("a", "@Mark one"), said("b", "@Mark two")]);
    expect(banners()).toHaveLength(1);
    expect(channels.refresh).toHaveBeenCalledTimes(1);
    front = true;
    see();
    expect(badge()).toEqual({ count: 1 });
    // Known to be in General, on screen, it is read.
    read();
    await vi.waitFor(() => expect(badge()).toEqual({ count: null }));
  });

  it("leaves the badge when General opens, though it came before an invited person's channels did", async () => {
    const { note, see } = await open("guest");
    channels.shown.mockReturnValue(null);
    front = false;
    note([said("a", "@Mark one")]);
    await new Promise((done) => setTimeout(done));
    expect(badge()).toEqual({ count: 1 });
    channels.shown.mockReturnValue("general");
    front = true;
    see();
    expect(badge()).toEqual({ count: null });
  });

  it("is in General when the channels still record none, or can't be read", async () => {
    const { note } = await open("host");
    note([said("a", "@Mark one")]);
    await vi.waitFor(() => expect(channels.refresh).toHaveBeenCalledTimes(1));
    channels.refresh.mockImplementation(async () => { throw new Error("offline"); });
    note([said("a", "@Mark one"), said("b", "@Mark two")]);
    await new Promise((done) => setTimeout(done));
    expect(toast).not.toHaveBeenCalled();
    channels.shown.mockReturnValue("design");
    note([said("a", "@Mark one"), said("b", "@Mark two"), posted("p", "@Mark three")]);
    await vi.waitFor(() => expect(toast.mock.calls).toEqual([["Concierge mentioned you in #General: @Mark three", { plain: true }]]));
  });
});

describe("Attention", () => {
  it("takes a thread's first look as history, then counts and announces what is new", () => {
    const a = new Attention();
    expect(a.observe("Y", [sent("a"), reply("a", "Old answer.")], HOST, away)).toBeNull();
    expect(a.count()).toBe(0);
    const banner = a.observe("Y", [sent("a"), reply("a", "Old answer."), sent("b"), reply("b", "# Shipped it\nDetails.")], HOST, away);
    expect(banner).toEqual({ thread: "Y", title: "AD", body: "Shipped it", message: "b#0" });
    expect(a.count()).toBe(1);
    // The same events again change nothing.
    expect(a.observe("Y", [sent("a"), reply("a", "Old answer."), sent("b"), reply("b", "# Shipped it")], HOST, away)).toBeNull();
    a.read("Y");
    expect(a.count()).toBe(0);
  });

  it("stops counting a message once it is deleted, and keeps counting the others", () => {
    const a = new Attention();
    const elsewhere = { ...away, looking: true, me: ["Mark"], onScreen: () => false };
    const said = (id: string): ChatEvent => ({ ...sent(id, sam), text: "@Mark look" }) as ChatEvent;
    a.observe("Y", [], HOST, elsewhere);
    a.observe("Y", [said("a"), said("b")], HOST, elsewhere);
    expect(a.count()).toBe(2);
    expect(a.observe("Y", [said("a"), said("b"), deleted("a")], HOST, elsewhere)).toBeNull();
    expect(a.count()).toBe(1);
    a.observe("Y", [said("a"), said("b"), deleted("a"), deleted("b")], HOST, elsewhere);
    expect(a.count()).toBe(0);
  });

  it("raises no banner for an answer that came with its own delete", () => {
    const a = new Attention();
    a.observe("Y", [sent("a")], HOST, away);
    expect(a.observe("Y", [sent("a"), reply("a", "a secret"), deleted("a/a.md")], HOST, away)).toBeNull();
    expect(a.count()).toBe(0);
  });

  it("stays quiet while the viewer looks at the thread, and bannerless while Yoke is in front", () => {
    const a = new Attention();
    a.observe("Y", [], HOST, away);
    expect(a.observe("Y", [sent("a"), reply("a", "Done.")], HOST, { ...away, looking: true })).toBeNull();
    expect(a.count()).toBe(0);
    expect(a.observe("Y", [sent("a"), reply("a", "Done."), sent("b", sam)], HOST, { ...away, inFront: true })).toBeNull();
    expect(a.count()).toBe(1);
  });

  it("tells the viewer they were mentioned, even right after another banner", () => {
    const a = new Attention();
    const said = (id: string, text: string): ChatEvent => ({ ...sent(id, sam), text } as ChatEvent);
    const me = { ...away, me: ["Mark", "Mark-Smith"] };
    a.observe("Y", [], HOST, me);
    expect(a.observe("Y", [said("a", "hello")], HOST, me)?.title).toBe("Sam");
    const events = [said("a", "hello"), said("b", "Can @mark check the copy?")];
    expect(a.observe("Y", events, HOST, { ...me, now: me.now + 1 })).toEqual({ thread: "Y", title: "Sam mentioned you", body: "Can @mark check the copy?", message: "b" });
    // A handle in code, or someone else's, is no mention of the viewer.
    expect(a.observe("Y", [...events, said("c", "`@Mark` and @Mary")], HOST, { ...me, now: me.now + 2 })).toBeNull();
    expect(itemsIn([said("d", "@Mark-Smith hi")], HOST, "AD", me.me)[0].mentionsYou).toBe(true);
  });

  it("tells a mention in the window while Yoke is in front showing something else, and nothing else", () => {
    const a = new Attention();
    const said = (id: string, text: string): ChatEvent => ({ ...sent(id, sam), text } as ChatEvent);
    const front = { ...away, inFront: true, me: ["Mark"] };
    a.observe("Y", [], HOST, front);
    expect(a.observe("Y", [said("a", "hello")], HOST, front)).toBeNull();
    expect(a.observe("Y", [said("a", "hello"), said("b", "@Mark can you look?")], HOST, front)).toEqual({ thread: "Y", title: "Sam mentioned you", body: "@Mark can you look?", inApp: true, message: "b" });
    // Several at once are one notice, naming how many more came.
    const three = [said("a", "hello"), said("b", "@Mark can you look?"), said("d", "@Mark one"), said("e", "@Mark two")];
    expect(a.observe("Y", three, HOST, front)?.title).toBe("Sam mentioned you (+1 more)");
    // Looking at the thread, the mention is in sight already.
    expect(a.observe("Y", [...three, said("c", "@Mark again")], HOST, { ...front, looking: true })).toBeNull();
  });

  it("tells the viewer an agent mentioned them, in an answer to someone else, and no one else", () => {
    const mark: Author = { id: "m-mark", name: "Mark", role: "guest" };
    const answer = (id: string, text: string): ChatEvent => ({ ...reply(id, text), from: "Dragon" } as ChatEvent);
    const events = [sent("a"), answer("a", "On it."), sent("b"), answer("b", "## Done\n@Mark can you check the copy?")];
    const a = new Attention();
    a.observe("G", events.slice(0, 2), mark, { ...away, me: ["Mark"] });
    expect(a.observe("G", events, mark, { ...away, now: away.now + 1, me: ["Mark"] })).toEqual({ thread: "G", title: "Dragon mentioned you", body: "Done", message: "b#0" });
    // Sam isn't mentioned: the answer to the host's message is no news for Sam, beyond the host's message.
    const s = new Attention();
    s.observe("G", events.slice(0, 2), sam, { ...away, me: ["Sam"] });
    expect(s.observe("G", events, sam, { ...away, now: away.now + 1, me: ["Sam"] })?.title).not.toMatch(/mentioned you/);
    expect(itemsIn(events, sam, "AD", ["Sam"]).some((i) => i.mentionsYou)).toBe(false);
  });

  it("names how many more mentions came with the one a banner shows", () => {
    const answer = (id: string, text: string): ChatEvent => ({ ...reply(id, text), from: "Dragon" } as ChatEvent);
    const a = new Attention();
    const me = { ...away, me: ["Sam"] };
    a.observe("G", [], sam, me);
    const banner = a.observe("G", [sent("a"), answer("a", "@Sam first"), sent("b"), answer("b", "@Sam second")], sam, me);
    expect(banner).toMatchObject({ title: "Dragon mentioned you (+1 more)", body: "@Sam second", message: "b#0" });
    // One mention among other news names no more; a later answer in a turn is its own reply.
    const b = new Attention();
    b.observe("G", [], sam, me);
    const later = [sent("c"), answer("c", "First look."), { ...answer("c", "@Sam over to you"), file: "c.2.md" } as ChatEvent, sent("d")];
    expect(b.observe("G", later, sam, me)).toMatchObject({ title: "Dragon mentioned you", message: "c#1" });
  });

  it("tells the viewer a Concierge post or a bot's answer to someone else mentioned them", () => {
    const posted: ChatEvent = { type: "posted", id: "p1", at: 3, file: "p1.md", text: "Review done. @Sam please merge." };
    expect(itemsIn([posted], HOST, "AD", ["Me"])).toEqual([]);
    expect(itemsIn([posted], sam, "AD", ["Sam"])).toEqual([{ key: "posted|p1", who: "AD", text: posted.text, mentionsYou: true, message: "p1#0" }]);
    const ask: ChatEvent = { type: "bot", id: "q", at: 1, alias: "jira", role: "me", from: "", text: "status?", author: HOST };
    const said: ChatEvent = { type: "bot", id: "q", at: 2, alias: "jira", role: "bot", from: "Jira", text: "@Sam owns it." };
    expect(itemsIn([ask, said], sam, "AD", ["Sam"]).find((i) => i.key.startsWith("bot|"))).toMatchObject({ who: "Jira", mentionsYou: true, message: "q#0" });
    expect(itemsIn([ask, said], sam, "AD", ["Bo"]).some((i) => i.key.startsWith("bot|"))).toBe(false);
  });

  it("names an answer to the viewer's own message by the agent it went to, as before", () => {
    const answer = { ...reply("a", "Done."), from: "Dragon" } as ChatEvent;
    expect(itemsIn([sent("a"), answer], HOST).at(-1)?.who).toBe("AD");
    // A mention in it names the agent that wrote it.
    const named = { ...reply("a", "@Me look."), from: "Dragon" } as ChatEvent;
    expect(itemsIn([sent("a"), named], HOST, "AD", ["Me"]).at(-1)).toMatchObject({ who: "Dragon", mentionsYou: true });
  });

  it("names a lead with no name by who answers the message, not by the label it was sent with", () => {
    const events = [sent("a"), reply("a", "Done."), { ...reply("a", "@Me look.", true, "b.md"), at: 3 } as ChatEvent];
    expect(itemsIn(events, HOST, "Concierge", ["Me"], () => "Concierge").map((i) => i.who)).toEqual(["Concierge", "Concierge"]);
  });

  it("sends no notification for the Concierge's routine updates, and one for an ask", () => {
    const a = new Attention();
    a.observe("Y", [], HOST, away);
    const routine = [posted("p1", "Merged the login fix."), posted("p2", "Three agents are on the release.")];
    expect(a.observe("Y", routine, HOST, away)).toBeNull();
    expect(a.count()).toBe(0);
    const asked = [...routine, posted("p3", "<!-- yoke:needs-answer -->\nApprove the release?"), posted("p4", "Tests pass.")];
    expect(a.observe("Y", asked, HOST, { ...away, now: away.now + 1 })).toEqual({ thread: "Y", title: "Concierge", body: "Approve the release?", message: "p3#0" });
    expect(a.count()).toBe(1);
  });

  it("tells an ask right after another banner, and names it over the news that came with it", () => {
    const a = new Attention();
    a.observe("Y", [], HOST, away);
    const first = [sent("a", sam)];
    expect(a.observe("Y", first, HOST, away)?.title).toBe("Sam");
    const then = [...first, posted("p1", "<!-- yoke:needs-answer -->\nApprove the release?"), sent("b", sam)];
    expect(a.observe("Y", then, HOST, { ...away, now: away.now + 1 })).toEqual({ thread: "Y", title: "Concierge (+1 more)", body: "Approve the release?", message: "p1#0" });
    // So does a question whose agent left the marker out.
    expect(a.observe("Y", [...then, posted("p2", "Should I tag it?")], HOST, { ...away, now: away.now + 2 })?.body).toBe("Should I tag it?");
  });

  it("names the message a banner is about, so a click opens it: a post, an answer or a person's message", () => {
    const a = new Attention();
    a.observe("Y", [], HOST, away);
    const events: ChatEvent[] = [posted("p1", "<!-- yoke:needs-answer -->\nApprove the release?")];
    const next = (now: number, ...more: ChatEvent[]) => a.observe("Y", (events.push(...more), [...events]), HOST, { ...away, now })?.message;
    expect(next(away.now)).toBe("p1#0");
    expect(next(away.now + QUIET_MS, sent("b", sam))).toBe("b");
    expect(next(away.now + 2 * QUIET_MS, sent("c"), reply("c", "Started.", false, "c.1.md"), reply("c", "Done."))).toBe("c#1");
  });

  it("counts an answer's place as the chat does, quiet notes before it included", () => {
    const events = [sent("a"), reply("a", "<!-- yoke:quiet -->\nA note for the record.", true, "note.md"), reply("a", "Which one, @Me?")];
    const at = turns(events)[0].replies.findIndex((r) => r.text === "Which one, @Me?");
    expect(at).toBe(1);
    for (const me of [[], ["Me"]]) expect(itemsIn(events, HOST, "AD", me).at(-1)).toMatchObject({ text: "Which one, @Me?", message: "a#1" });
  });

  it("names the answer a reviewer's edit replaced: the chat shows its words there", () => {
    const events = [sent("a"), reply("a", "_Shown before review._\n\nWhich plan?"), reply("a", "<!-- yoke:needs-answer -->\n_Reviewer edit: names the plans_\n\nBasic or Team?\n\n<!-- yoke:reviews a.md -->", true, "review-1.md")];
    expect(turns(events)[0].replies.map((r) => r.text)).toEqual(["<!-- yoke:needs-answer -->\nBasic or Team?"]);
    expect(itemsIn(events, HOST).map((i) => i.message)).toEqual(["a#0", "a#0"]);
  });

  it("names the quiet post an edit replaced, which the chat draws there", () => {
    const events = [posted("p", "<!-- yoke:quiet -->\n_Shown before review._\n\nThe release is ready."), posted("e", "<!-- yoke:needs-answer -->\n_Reviewer edit: asks first_\n\nShip it?\n\nReply check for msg-p.")];
    expect(turns(events).map((t) => [t.id, t.replies[0].text])).toEqual([["p", "<!-- yoke:needs-answer -->\nShip it?"]]);
    expect(itemsIn(events, HOST).map((i) => i.message)).toEqual(["p#0"]);
  });

  it("names the first of two bot lines from the same millisecond by its own place", () => {
    const line = (role: string, text: string): ChatEvent => ({ type: "bot", id: "q", at: role === "me" ? 1 : 2, alias: "jira", role, text } as ChatEvent);
    const events = [line("me", "Status?"), line("bot", "@Me the build is red."), line("bot", "Retrying.")];
    expect(itemsIn(events, HOST, "AD", ["Me"]).find((i) => i.mentionsYou)).toMatchObject({ text: "@Me the build is red.", message: "q#0" });
  });

  it("names an agent's line only when it waits on the person, as the chat draws no other", () => {
    const line = (text: string): ChatEvent => ({ type: "agent_chat", id: "l", at: 1, from: { name: "AP", project: "Y" }, to: { name: "eng", project: "Y" }, text, is_final: true } as ChatEvent);
    expect(itemsIn([line("<!-- yoke:needs-answer -->\nWhich region?")], HOST)[0].message).toBe("l");
    expect(itemsIn([line("<!-- yoke:urgent -->\nThe disk is full.")], HOST)[0]).toMatchObject({ key: "agent_chat|l" });
    expect(itemsIn([line("<!-- yoke:urgent -->\nThe disk is full.")], HOST)[0].message).toBeUndefined();
  });

  it("gives a thread one banner per quiet spell, naming how many more came", () => {
    const a = new Attention();
    a.observe("Y", [], HOST, away);
    expect(a.observe("Y", [sent("a", sam), sent("b", sam)], HOST, away)?.title).toBe("Sam (+1 more)");
    expect(a.observe("Y", [sent("a", sam), sent("b", sam), sent("c", sam)], HOST, { ...away, now: away.now + QUIET_MS - 1 })).toBeNull();
    expect(a.observe("Y", [sent("a", sam), sent("b", sam), sent("c", sam), sent("d", sam)], HOST, { ...away, now: away.now + QUIET_MS })?.body).toBe("ask d");
    expect(a.count()).toBe(4);
    a.keepOnly(new Set());
    expect(a.count()).toBe(0);
  });
});

it("a click on a mention banner opens the message it is about", async () => {
  const { listen } = await import("@tauri-apps/api/event");
  const { showMessagesWith, watchBanners } = await import("./attention");
  vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => true, querySelector: () => null, addEventListener: () => {} });
  vi.stubGlobal("window", { addEventListener: () => {} });
  const shown = vi.fn();
  const had = Object.getOwnPropertyDescriptor(state, "projects");
  showMessagesWith(shown);
  Object.assign(state, { projects: [] });
  try {
    vi.mocked(listen).mockClear();
    watchBanners(() => []);
    const open = vi.mocked(listen).mock.calls[0][1] as (e: { payload: { thread: string; message?: string | null } }) => void;
    open({ payload: { thread: "G", message: "b#0" } });
    expect(shown).toHaveBeenCalledWith("G", "b#0");
    shown.mockClear();
    open({ payload: { thread: "G", message: null } });
    expect(shown).not.toHaveBeenCalled();
  } finally {
    // The module's own handler is a no-op until the chat registers one, as in these tests.
    showMessagesWith(() => {});
    if (had) Object.defineProperty(state, "projects", had);
    else delete (state as { projects?: unknown }).projects;
    vi.unstubAllGlobals();
  }
});

describe("daily checklist interruptions", () => {
  it("keeps quiet routine replies and checklist pointers out of banners, preserving urgent asks", () => {
    const quiet = "<!-- yoke:quiet -->";
    const events: ChatEvent[] = [sent("routine"), reply("routine", `${quiet}\nDone.`), { type: "posted", id: "list", at: 3, file: "list.md", text: `${quiet}\nAdded to your Hands list.` }, sent("urgent"), reply("urgent", "<!-- yoke:needs-answer -->\nA decision cannot wait.")];
    expect(itemsIn(events, HOST).map(i => i.key)).toEqual(["reply|urgent|urgent.md"]);
    expect(firstLine(`${quiet}\nDone.`)).toBe("Done.");
  });
});

it("keeps a preserved Hands reply quiet without requesting an immediate answer", async () => {
  const { isQuiet, needsAnswer } = await import("./thread");
  const text = "<!-- yoke:quiet -->\nPlease finish sign-in.\n\n_Added to your Hands list._";
  expect(isQuiet(text)).toBe(true); expect(needsAnswer(text)).toBe(false);
  expect(itemsIn([sent("hands"), reply("hands", text)], HOST)).toEqual([]);
});

it("urgent warnings override quiet without pretending to require a reply", async () => {
  const { isQuiet, isUrgent, needsAnswer } = await import("./thread");
  const text = "<!-- yoke:quiet -->\n<!-- yoke:urgent -->\nUrgent warning.";
  expect(isQuiet(text)).toBe(false); expect(isUrgent(text)).toBe(true); expect(needsAnswer(text)).toBe(false);
  expect(itemsIn([sent("warning"), reply("warning", text)], HOST)).toHaveLength(1);
  expect(itemsIn([{ type: "sent", id: "guest", at: 1, to: "Y", label: "AD", author: sam, text: "<!-- yoke:quiet -->\nA person's message." }], HOST)).toHaveLength(1);
});
