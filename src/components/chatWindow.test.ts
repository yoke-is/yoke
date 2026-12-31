// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openThread } from "../threadOpen";
import { NEEDS_ANSWER_MARKER, type ChatEvent } from "../thread";

const p = { id: "w", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
/** The project's channels are read once, as on a Mac. A read with no list in it is asked again, and
 *  drawn again, once it is 30 seconds old, which this file can be on a loaded Mac. */
const reads = async (cmd?: string) => (cmd === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }], placed: {} } : null) as null;
const app = { call: vi.fn(reads), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), initBeads: vi.fn(), selectedProject: () => p, state: { role: "host", projects: [p], selected: "w", view: "chat", joined: null, mode: { kind: "view" }, status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
vi.mock("../signin", () => ({ signedInPerson: () => null }));

// These draw hundreds of messages several times over: up to 6 s for one test on a slow CI runner, past the usual 5 s limit.
vi.setConfig({ testTimeout: 60_000 });

/** `n` answered turns: a question and its reply each. */
const thread = (n: number) => Array.from({ length: n }, (_, i) => [
  { type: "sent" as const, id: `t${i}`, at: i * 10 + 1, to: "w", label: "AD", text: `Question **${i}**` },
  { type: "reply" as const, id: `t${i}`, at: i * 10 + 2, file: `t${i}.md`, seq: null, is_final: true, text: `Answer ${i}` },
]).flat();

/** The first draw asks for the project's channels, and a jump from elsewhere waits for that read:
 *  the mocked call answers at once, so the read is done once the next task runs. */
const channelsRead = () => new Promise((done) => setTimeout(done, 0));

const turnIds = (view: HTMLElement) => [...new Set([...view.querySelectorAll<HTMLElement>("[data-msg]")].map((n) => n.dataset.msg!.split("#")[0]))];

it("marks exactly the saved Inbox questions and jumps to the newest marked reply in a turn", async () => {
  const { chat, replaceThread } = await import("../chat");
  const { chatView, dropScrollers } = await import("./chatView");
  const { currentInbox } = await import("./inboxView");
  dropScrollers(new Set());
  const mark = (text: string) => `${NEEDS_ANSWER_MARKER}\n${text}`;
  const events: ChatEvent[] = [
    ...thread(105),
    { type: "reply", id: "t0", at: 2, file: "older.md", seq: 1, is_final: true, text: mark("Earlier choice?") },
    { type: "reply", id: "t0", at: 2, file: "newer.md", seq: 2, is_final: true, text: mark("Which account?") },
    { type: "posted", id: "post", at: 30, file: "post.md", text: mark("Which day?") },
    { type: "agent_chat", id: "agent", at: 40, from: { name: "eng", project: p.id }, to: { name: "concierge", project: p.id }, text: mark("Which owner?") },
  ];
  replaceThread(p.id, events);
  chat.threads.set(p.id, [...events, { type: "posted", id: "unsaved", at: 50, file: "unsaved.md", text: mark("Only shown?") }]);
  const view = chatView(p as never);
  // The project's channels are read before anyone can press a tick.
  for (let i = 0; i < 5; i++) await Promise.resolve();
  const ticks = [...view.querySelectorAll<HTMLButtonElement>(".rail-answer")];
  expect(currentInbox().answer.map((item) => item.key)).toEqual(["agent", "post", "t0"]);
  // The one older than what is drawn is marked first, at the top.
  expect(ticks.map((tick) => tick.getAttribute("aria-label"))).toEqual(["Needs you: Which account?", "Needs you: Which owner?", "Needs you: Which day?"]);
  ticks[0].click();
  const there = chatView(p as never);
  expect(there.querySelector('[data-msg="t0"].shown')).not.toBeNull();
  expect([...there.querySelectorAll<HTMLElement>(".thread-bar:has(.thread-waiting)")].map((bar) => bar.dataset.thread)).toEqual(["t0"]);
  expect(openThread(p.id)).toMatchObject({ root: "t0", show: "t0#2" });
  replaceThread(p.id, [...events, { type: "sent", id: "answer", at: 1, to: p.id, label: "AD", text: "Here are the choices." }]);
  expect(currentInbox().answer).toHaveLength(0);
  expect(chatView(p as never).querySelectorAll(".rail-answer")).toHaveLength(0);
});

beforeEach(() => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) });
  vi.clearAllMocks();
  document.body.replaceChildren();
});

it("draws a bounded window of a long thread, so a redraw costs the same at 1,000 turns as at 30", async () => {
  const { chat } = await import("../chat");
  const { chatView, dropScrollers } = await import("./chatView");
  dropScrollers(new Set());
  chat.threads.set("w", thread(1000));
  const view = chatView(p as never);
  const ids = turnIds(view);
  expect(ids).toHaveLength(30);
  expect(ids.at(-1)).toBe("t999");
  expect(view.querySelector(".thread")!.getElementsByTagName("*").length).toBeLessThan(30 * 46); // Each reply has both Reply and Keep controls.
  expect(view.querySelector(".chat-earlier")?.textContent).toBe("Show 100 earlier (970 more)");
});

it("keeps a narrow chat's mark on all through a redraw, and drops what else was set on it", async () => {
  const { chat } = await import("../chat");
  const { chatView, dropScrollers } = await import("./chatView");
  dropScrollers(new Set());
  chat.threads.set("w", thread(3));
  const main = chatView(p as never);
  document.body.replaceChildren(main);
  main.classList.add("narrow", "other");
  main.dataset.askProject = "w";
  const seen = new MutationObserver(() => {});
  seen.observe(main, { attributes: true, attributeOldValue: true, attributeFilter: ["class"] });
  expect(chatView(p as never)).toBe(main);
  // Each change's old value is a class the page could have been measured with partway through.
  const during = seen.takeRecords().map((r) => r.oldValue ?? "");
  seen.disconnect();
  expect(during.filter((c) => !c.split(" ").includes("narrow"))).toEqual([]);
  expect(main.className).toBe("chat narrow");
  expect(main.dataset.askProject).toBeUndefined();
  main.className = "chat";
  chatView(p as never);
  expect(main.className).toBe("chat");
});

it("draws earlier turns on request, keeping the same button for keyboard focus", async () => {
  const { chat } = await import("../chat");
  const { chatView, dropScrollers } = await import("./chatView");
  dropScrollers(new Set());
  chat.threads.set("w", thread(180));
  const first = chatView(p as never).querySelector<HTMLButtonElement>(".chat-earlier")!;
  first.click();
  expect(app.render).toHaveBeenCalled();
  const view = chatView(p as never);
  expect(turnIds(view)).toHaveLength(130);
  expect(view.querySelector(".chat-earlier")).toBe(first);
  document.body.replaceChildren(view);
  first.click();
  document.body.replaceChildren(chatView(p as never));
  const all = chatView(p as never);
  document.body.replaceChildren(all);
  expect(all.querySelector(".chat-earlier")).toBeNull();
  // The pressed button is gone, so the keyboard lands on the oldest message.
  await Promise.resolve();
  expect(document.activeElement).toBe(all.querySelector(".thread .msg[data-msg]"));
  // Back at the bottom, the window shrinks to what it opened with.
  all.querySelector(".thread")!.dispatchEvent(new Event("scroll"));
  expect(turnIds(chatView(p as never))).toHaveLength(30);
});

it("reaches back to an old message shown from elsewhere", async () => {
  const { chat } = await import("../chat");
  const { chatView, showInChat, dropScrollers } = await import("./chatView");
  dropScrollers(new Set());
  chat.threads.set("w", thread(500));
  chatView(p as never);
  await channelsRead();
  showInChat("w", "t3#0");
  const view = chatView(p as never);
  expect(view.querySelector('[data-msg="t3"]')?.classList.contains("shown")).toBe(true);
  expect(openThread("w")).toMatchObject({ root: "t3", show: "t3#0" });
  // A page around it, not every message from it to the end.
  const { CHAT_PAGE } = await import("./chatView");
  expect(turnIds(view)[0]).toBe("t0");
  expect(turnIds(view)).toHaveLength(CHAT_PAGE);
  expect(view.querySelector(".chat-later")?.textContent).toBe(`Show ${CHAT_PAGE} later (${500 - CHAT_PAGE} more)`);
});

it("shows an agent's question in the channel on screen, which draws it", async () => {
  const { chat } = await import("../chat");
  const { chatView, showInChat, dropScrollers } = await import("./chatView");
  const { choose, currentChannel } = await import("./channelsPanel");
  dropScrollers(new Set());
  const own = { ...p, id: "lines" };
  app.call.mockImplementation((async (cmd: string) => (cmd === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "launch", at: 1 }], placed: { t1: "c1" } } : null)) as never);
  chat.threads.set("lines", [...thread(3), { type: "agent_chat", id: "line", at: 90, from: { name: "eng", project: "lines" }, to: { name: "ops", project: "lines" }, text: `${NEEDS_ANSWER_MARKER}\nWhich owner?` } as ChatEvent]);
  chatView(own as never);
  await new Promise((done) => setTimeout(done));
  choose("lines", "c1");
  expect(turnIds(chatView(own as never))).toEqual(["t1", "line"]);
  showInChat("lines", "line");
  const view = chatView(own as never);
  expect(currentChannel("lines")).toBe("c1");
  expect(view.querySelector('[data-msg="line"].shown')).not.toBeNull();
  app.call.mockImplementation(reads);
});

it("takes a shown message's highlight away after two seconds, and does nothing once the page is gone", async () => {
  const { chat } = await import("../chat");
  const { chatView, showInChat, dropScrollers } = await import("./chatView");
  dropScrollers(new Set());
  chat.threads.set("w", thread(3));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const highlit = () => chatView(p as never).querySelector('[data-msg="t1"]')!.classList.contains("shown");
    chatView(p as never);
    // A message is shown only once the project's channels are read.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    showInChat("w", "t1");
    expect(highlit()).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(highlit()).toBe(false);
    showInChat("w", "t1");
    expect(highlit()).toBe(true);
    // As a test file's environment is torn down: what was scheduled still runs, with no page to look at.
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("CSS", undefined);
    expect(() => vi.advanceTimersByTime(2000)).not.toThrow();
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("keeps grouped recipients together at the page edge and follows each recipient's links", async () => {
  const { chat } = await import("../chat");
  const { chatView, CHAT_OPENING, showInChat, dropScrollers } = await import("./chatView");
  dropScrollers(new Set());
  const shared = { type: "sent" as const, at: 0, text: "Review the handoff", to: "w", group_id: "handoff" };
  const first = { ...shared, id: "handoff-first", label: "Build", cook: "build" };
  const second = { ...shared, id: "handoff-second", label: "Review", cook: "review" };
  const reply = { type: "reply" as const, id: second.id, at: 2, file: "review.md", seq: null, is_final: true, text: "The handoff is ready." };
  chat.threads.set("w", [first, second, reply, ...thread(CHAT_OPENING - 1)]);
  const atEdge = chatView(p as never);
  expect(atEdge.querySelector('.msg.me[data-msg="handoff-first"]')).not.toBeNull();
  expect(atEdge.querySelector('.msg.me[data-msg="handoff-second"]')).toBeNull();
  expect(atEdge.querySelector('.thread-bar[data-thread="handoff-first"]')?.textContent).toContain("1 reply");
  expect(atEdge.querySelector(".chat-earlier")).toBeNull();

  chat.threads.set("w", [first, second, reply, ...thread(500)]);
  chatView(p as never);
  await channelsRead();
  showInChat("w", second.id);
  expect(chatView(p as never).querySelector('[data-msg="handoff-first"].shown')).not.toBeNull();
  showInChat("w", `${second.id}#0`);
  expect(chatView(p as never).querySelector('[data-msg="handoff-first"].shown')).not.toBeNull();
  expect(openThread("w")).toMatchObject({ root: "handoff-first", show: "handoff-second#0" });
});

it("grows a window around an old message downward, and offers the newest when the person sends", async () => {
  const { chat } = await import("../chat");
  const { chatView, showInChat, dropScrollers, CHAT_PAGE } = await import("./chatView");
  dropScrollers(new Set());
  chat.threads.set("w", thread(500));
  chatView(p as never);
  await channelsRead();
  showInChat("w", "t200");
  let view = chatView(p as never);
  expect(turnIds(view)).toEqual(Array.from({ length: CHAT_PAGE }, (_, i) => `t${195 + i}`));
  app.render.mockImplementationOnce(() => { view = chatView(p as never); });
  view.querySelector<HTMLButtonElement>(".chat-later")!.click();
  expect(turnIds(view).at(-1)).toBe(`t${195 + 2 * CHAT_PAGE - 1}`);
  // Paging down or jumping shows older messages, not new ones.
  const pill = () => view.querySelector<HTMLButtonElement>(".chat-new-messages")!;
  expect(pill().hidden).toBe(true);
  chat.threads.set("w", [...thread(500), { type: "sent" as const, id: "mine", at: 99_999, to: "w", label: "AD", text: "New one" }]);
  // Their own message, beyond the window, leaves them reading where they are, and says it's there.
  view = chatView(p as never);
  expect(turnIds(view).at(-1)).toBe(`t${195 + 2 * CHAT_PAGE - 1}`);
  expect(pill().hidden).toBe(false);
  // New messages goes to the newest.
  app.render.mockImplementationOnce(() => { view = chatView(p as never); });
  pill().click();
  expect(turnIds(view).at(-1)).toBe("mine");
  expect(view.querySelector(".chat-later")).toBeNull();
});

it("keeps an old agent question that still needs the person on screen", async () => {
  const { chat } = await import("../chat");
  const { chatView, dropScrollers } = await import("./chatView");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  dropScrollers(new Set());
  // Only the Concierge has posted since the question, so it still waits on the person.
  const posts = Array.from({ length: 300 }, (_, i) => ({ type: "posted" as const, id: `post${i}`, at: 10_000 + i, file: `post${i}.md`, text: `Update ${i}` }));
  chat.threads.set("w", [...thread(10), { type: "agent_chat" as const, id: "old-ask", at: 5_000, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "w" }, text: `${NEEDS_ANSWER_MARKER}\nApprove the plan?` }, ...posts]);
  const view = chatView(p as never);
  expect(view.querySelector(".chat-earlier")).not.toBeNull();
  expect(view.querySelector('[data-msg="t0"]')).toBeNull();
  expect(view.querySelector('[data-msg="old-ask"].agent-needs-you')).not.toBeNull();
});

it("stays at the end when the thread grows between a jump there and that jump's scroll event", async () => {
  const resized: (() => void)[] = [];
  vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { resized.push(cb); } observe() {} disconnect() {} });
  const grow = () => resized.forEach((cb) => cb());
  try {
    const { chat } = await import("../chat");
    const { chatView, dropScrollers } = await import("./chatView");
    dropScrollers(new Set());
    chat.threads.set("w", thread(5));
    const view = chatView(p as never);
    document.body.replaceChildren(view);
    const box = view.querySelector<HTMLElement>(".thread")!;
    let height = 1000;
    Object.defineProperty(box, "scrollHeight", { get: () => height });
    Object.defineProperty(box, "clientHeight", { get: () => 100 });
    const end = async () => {
      document.body.replaceChildren(chatView(p as never));
      await Promise.resolve();
      return box.scrollTop;
    };
    expect(await end()).toBe(900);
    // An image's size arrives, and only then does the jump's own scroll event.
    height = 1400;
    box.dispatchEvent(new Event("scroll"));
    expect(await end()).toBe(1300);
    // Growing while the reader is at the end: the view follows before the next redraw.
    height = 1800;
    grow();
    expect(box.scrollTop).toBe(1700);
    // It shrinks while the reader is at the end: the browser pulls the view up, which still follows.
    height = 1600;
    box.scrollTop = 1500;
    box.dispatchEvent(new Event("scroll"));
    height = 1900;
    grow();
    expect(box.scrollTop).toBe(1800);
    // The reader scrolls up: growth and redraws leave them there.
    box.scrollTop = 500;
    box.dispatchEvent(new Event("scroll"));
    height = 2000;
    grow();
    expect(box.scrollTop).toBe(500);
    expect(await end()).toBe(500);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("following the end", () => {
  const resized: (() => void)[] = [];
  const grow = () => resized.forEach((cb) => cb());
  const setup = async () => {
    resized.length = 0;
    vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { resized.push(cb); } observe() {} disconnect() {} });
    const { chat } = await import("../chat");
    const { chatView, dropScrollers } = await import("./chatView");
    dropScrollers(new Set());
    chat.threads.set("w", thread(5));
    const view = chatView(p as never);
    document.body.replaceChildren(view);
    const box = view.querySelector<HTMLElement>(".thread")!;
    const size = { height: 1000 };
    Object.defineProperty(box, "scrollHeight", { get: () => size.height });
    Object.defineProperty(box, "clientHeight", { get: () => 100 });
    // Redraw with those sizes in place (the project keeps the same box), so the view jumps to the end.
    const redraw = async () => {
      document.body.replaceChildren(chatView(p as never));
      await Promise.resolve();
    };
    await redraw();
    return { box, size, redraw };
  };
  afterEach(() => vi.unstubAllGlobals());

  it("restores the end or saved reading position when switching back triggers two renders", async () => {
    const { box } = await setup();
    const { chatView } = await import("./chatView");
    const other = { ...p, id: "other", name: "Site" };
    const draw = (project: typeof p) => document.body.replaceChildren(chatView(project as never));

    const reopen = async () => {
      draw(other);
      await Promise.resolve();
      expect(box.isConnected).toBe(false);
      box.scrollTop = 0; // A browser resets the detached thread's scroll.
      draw(p);
      draw(p);
      await Promise.resolve();
    };

    expect(box.scrollTop).toBe(900);
    await reopen();
    expect(box.scrollTop).toBe(900);

    box.scrollTop = 400;
    box.dispatchEvent(new Event("scroll"));
    await reopen();
    expect(box.scrollTop).toBe(400);
  });

  it("discards a pending pagination offset when a project is left before restoring scroll", async () => {
    const { box, size, redraw } = await setup();
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    chat.threads.set(p.id, thread(120));
    await redraw();
    box.scrollTop = 400;
    box.dispatchEvent(new Event("scroll"));
    box.querySelector<HTMLButtonElement>(".chat-earlier")!.click();
    document.body.replaceChildren(chatView(p as never));
    document.body.replaceChildren(chatView({ ...p, id: "other" } as never));
    await Promise.resolve();

    size.height = 2000;
    box.scrollTop = 0;
    await redraw();
    expect(box.scrollTop).toBe(400);
  });

  it("stops following once the reader scrolls up, even a little", async () => {
    const { box, size } = await setup();
    expect(box.scrollTop).toBe(900);
    // 20px from the end: close, but the reader moved.
    box.scrollTop = 880;
    box.dispatchEvent(new Event("scroll"));
    size.height = 1400;
    grow();
    expect(box.scrollTop).toBe(880);
  });

  it("does not pin on growth before the reader's scroll event arrives", async () => {
    const { box, size } = await setup();
    box.scrollTop = 880;
    size.height = 1400;
    grow();
    expect(box.scrollTop).toBe(880);
  });

  it("keeps a reader a little way up where they are when a new turn, a kept turn's update or a picture's size arrives", async () => {
    const { chat } = await import("../chat");
    const { box, size, redraw } = await setup();
    // 20px from the end: close, but not at it.
    box.scrollTop = 880;
    box.dispatchEvent(new Event("scroll"));
    // Someone else's new turn arrives (one of the reader's own would take them to the end).
    const post = (i: number) => ({ type: "posted" as const, id: `o${i}`, at: 900 + i, file: `o${i}.md`, text: `Posted ${i}` });
    chat.threads.set("w", [...thread(5), post(1)]);
    size.height = 1200;
    await redraw();
    expect(box.scrollTop).toBe(880);
    // A late progress note on a turn already drawn, so that turn is rebuilt.
    chat.threads.set("w", [...thread(5), post(1), { type: "reply" as const, id: "t4", at: 999, file: "t4.1.md", seq: 1, is_final: false, text: "Still on it" }]);
    await redraw();
    expect(box.scrollTop).toBe(880);
    // A picture decodes and takes its height.
    size.height = 1500;
    grow();
    expect(box.scrollTop).toBe(880);
    // At the end (within a pixel), new turns are followed.
    box.scrollTop = 1399.5;
    box.dispatchEvent(new Event("scroll"));
    chat.threads.set("w", [...thread(5), post(1), post(2)]);
    size.height = 1700;
    await redraw();
    expect(box.scrollTop).toBe(1600);
  });

  it("keeps a reader further up where they are when anything arrives, their own message too, and offers New messages", async () => {
    const { chat } = await import("../chat");
    const { box, size, redraw } = await setup();
    const pill = () => box.parentElement!.querySelector<HTMLButtonElement>(".chat-new-messages")!;
    expect(pill().hidden).toBe(true);
    box.scrollTop = 400;
    box.dispatchEvent(new Event("scroll"));
    // A status line changes: no new message, so no pill.
    app.state.status.set("w", { agents: [{ name: "sous", role: "sous", state: "busy" }] });
    await redraw();
    expect(box.scrollTop).toBe(400);
    expect(pill().hidden).toBe(true);
    const events: ChatEvent[] = [...thread(5)];
    for (const event of [
      { type: "posted" as const, id: "o1", at: 900, file: "o1.md", text: "Someone else's" },
      { type: "sent" as const, id: "mine", at: 901, to: "w", label: "AD", text: "My own" },
      { type: "reply" as const, id: "mine", at: 902, file: "mine.md", seq: null, is_final: true, text: "The answer" },
    ]) {
      events.push(event);
      chat.threads.set("w", [...events]);
      size.height += 200;
      await redraw();
      expect(box.scrollTop).toBe(400);
      expect(pill().hidden).toBe(false);
    }
    // At the end, it goes.
    box.scrollTop = size.height - 100;
    box.dispatchEvent(new Event("scroll"));
    expect(pill().hidden).toBe(true);
    app.state.status.clear();
  });

  it("goes to the end from New messages, and the gray dot marks where the reader was", async () => {
    const { chat } = await import("../chat");
    const { box, size, redraw } = await setup();
    const { chatView } = await import("./chatView");
    box.scrollTop = 400;
    box.dispatchEvent(new Event("scroll"));
    chat.threads.set("w", [...thread(5), { type: "posted" as const, id: "o1", at: 900, file: "o1.md", text: "New" }]);
    size.height = 1300;
    await redraw();
    // Something to read at the top of the view, where the dot goes.
    const first = box.querySelector<HTMLElement>("[data-msg]")!;
    vi.spyOn(first, "getBoundingClientRect").mockReturnValue({ top: 10, bottom: 60 } as DOMRect);
    app.render.mockImplementationOnce(() => document.body.replaceChildren(chatView(p as never)));
    box.parentElement!.querySelector<HTMLButtonElement>(".chat-new-messages")!.click();
    await Promise.resolve();
    expect(box.scrollTop).toBe(1200);
    expect(box.parentElement!.querySelector<HTMLButtonElement>(".chat-new-messages")!.hidden).toBe(true);
    expect(box.parentElement!.querySelector(".rail-back")).not.toBeNull();
  });

  it("shows New messages for a message not there before, whatever its time, and not for another channel's", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    const { choose } = await import("./channelsPanel");
    const q = { ...p, id: "q" };
    app.call.mockImplementation(((cmd: string) => Promise.resolve(cmd === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }, { id: "c-launch", name: "launch", at: 2 }], placed: { l1: "c-launch", l2: "c-launch" } } : null)) as never);
    const launch = (i: number, at: number) => ({ type: "sent" as const, id: `l${i}`, at, to: "q", label: "AD", text: `Launch ${i}` });
    const events: ChatEvent[] = [...thread(5), launch(1, 500)];
    chat.threads.set("q", [...events]);
    document.body.replaceChildren(chatView(q as never));
    for (let i = 0; i < 5; i++) await Promise.resolve();
    const box = document.querySelector<HTMLElement>(".thread")!;
    Object.defineProperty(box, "scrollHeight", { get: () => 1000 });
    Object.defineProperty(box, "clientHeight", { get: () => 100 });
    const redraw = async () => {
      document.body.replaceChildren(chatView(q as never));
      await Promise.resolve();
    };
    const pill = () => document.querySelector<HTMLButtonElement>(".chat-new-messages")!;
    await redraw();
    box.scrollTop = 400;
    box.dispatchEvent(new Event("scroll"));
    // A message taken away is nothing new.
    events.splice(0, events.length, ...events.filter((e) => e.id !== "t4"));
    chat.threads.set("q", [...events]);
    await redraw();
    expect(pill().hidden).toBe(true);
    // One that comes with the same time as the newest, or an older one (a sender's clock behind),
    // is new all the same.
    events.push({ type: "posted" as const, id: "g1", at: 42, file: "g1.md", text: "Same time" });
    chat.threads.set("q", [...events]);
    await redraw();
    expect(pill().hidden).toBe(false);
    box.scrollTop = 900;
    box.dispatchEvent(new Event("scroll"));
    expect(pill().hidden).toBe(true);
    box.scrollTop = 400;
    box.dispatchEvent(new Event("scroll"));
    events.push({ type: "posted" as const, id: "g2", at: 3, file: "g2.md", text: "Late, from a clock behind" });
    chat.threads.set("q", [...events]);
    await redraw();
    expect(pill().hidden).toBe(false);
    // One taken away as another comes, between two draws: still new.
    box.scrollTop = 900;
    box.dispatchEvent(new Event("scroll"));
    box.scrollTop = 400;
    box.dispatchEvent(new Event("scroll"));
    events.splice(0, events.length, ...events.filter((e) => e.id !== "g1"), { type: "posted" as const, id: "g3", at: 960, file: "g3.md", text: "Swapped in" });
    chat.threads.set("q", [...events]);
    await redraw();
    expect(pill().hidden).toBe(false);
    // Another channel: its messages aren't new to the reader, nor is a count change right after.
    app.render.mockImplementationOnce(() => {});
    choose("q", "c-launch");
    await redraw();
    expect(pill().hidden).toBe(true);
    box.scrollTop = 400;
    box.dispatchEvent(new Event("scroll"));
    events.push(launch(2, 950));
    chat.threads.set("q", [...events]);
    await redraw();
    expect(pill().hidden).toBe(false);
    app.call.mockImplementation(reads);
  });

  it("keeps the reader's place in each channel, and offers what came in while they were in another", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    const { choose } = await import("./channelsPanel");
    const r = { ...p, id: "r" };
    app.call.mockImplementation(((cmd: string) => Promise.resolve(cmd === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }, { id: "c-launch", name: "launch", at: 2 }], placed: { l1: "c-launch" } } : null)) as never);
    const events: ChatEvent[] = [...thread(60), { type: "sent", id: "l1", at: 700, to: "r", label: "AD", text: "Launch" }];
    chat.threads.set("r", events);
    document.body.replaceChildren(chatView(r as never));
    for (let i = 0; i < 5; i++) await Promise.resolve();
    const box = document.querySelector<HTMLElement>(".thread")!;
    Object.defineProperty(box, "scrollHeight", { get: () => 1000 });
    Object.defineProperty(box, "clientHeight", { get: () => 100 });
    // The browser scrolls no further than the end.
    box.scrollBy = ((o: ScrollToOptions) => { box.scrollTop = Math.min(900, box.scrollTop + (o.top ?? 0)); }) as typeof box.scrollBy;
    const show = async (channel: string) => {
      app.render.mockImplementationOnce(() => { chatView(r as never); });
      choose("r", channel);
      await Promise.resolve();
      return box.scrollTop;
    };
    const read = (top: number) => {
      box.scrollTop = top;
      box.dispatchEvent(new Event("scroll"));
    };
    const pill = () => document.querySelector<HTMLButtonElement>(".chat-new-messages")!;
    read(400);
    expect(await show("c-launch")).toBe(900);
    read(250);
    expect(await show("general")).toBe(400);
    expect(pill().hidden).toBe(true);
    expect(await show("c-launch")).toBe(250);
    // Left at its end, a channel follows its end.
    read(900);
    chat.threads.set("r", [...events, { type: "posted", id: "g1", at: 800, file: "g1.md", text: "Came in meanwhile" }]);
    expect(await show("general")).toBe(400);
    expect(pill().hidden).toBe(false);
    expect(await show("c-launch")).toBe(900);
    expect(pill().hidden).toBe(true);
    // Each channel has its own New messages, and one left at its very top opens there.
    read(0);
    expect(await show("general")).toBe(400);
    expect(pill().hidden).toBe(false);
    expect(await show("c-launch")).toBe(0);
    expect(pill().hidden).toBe(true);
    app.call.mockImplementation(reads);
  });

  it("brings a thread back by the message being read when it returns at another width", async () => {
    const { box, size } = await setup();
    const { chatView } = await import("./chatView");
    let row = 100;
    const messages = () => [...box.querySelectorAll<HTMLElement>("[data-msg]")];
    size.height = messages().length * row;
    box.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
    // Rows are kept across redraws and tests, so each has its own stand-in, taken off at the end.
    const rows = messages();
    rows.forEach((m, at) => { m.getBoundingClientRect = () => new DOMRect(0, at * row - box.scrollTop, 100, row); });
    box.scrollBy = ((o: ScrollToOptions) => { box.scrollTop += o.top ?? 0; }) as typeof box.scrollBy;
    const back = async () => {
      document.body.replaceChildren();
      box.scrollTop = 0;
      document.body.replaceChildren(chatView(p as never));
      await Promise.resolve();
      return box.scrollTop;
    };
    try {
      box.scrollTop = 300;
      box.dispatchEvent(new Event("scroll"));
      // The place is read once the thread has been still.
      await new Promise((r) => setTimeout(r, 200));
      row = 50;
      expect(await back()).toBe(150);
      // A redraw that hears of a scroll before its event drops the place kept from before it.
      row = 100;
      box.scrollTop = 400;
      box.dispatchEvent(new Event("wheel"));
      chatView(p as never);
      box.dispatchEvent(new Event("scroll"));
      expect(await back()).toBe(400);
    } finally {
      for (const m of rows) delete (m as Partial<HTMLElement>).getBoundingClientRect;
    }
  });

  it("leaves a scroll under way alone when a redraw keeps the thread on the page", async () => {
    const { box } = await setup();
    const { chatView } = await import("./chatView");
    box.scrollTop = 400;
    box.dispatchEvent(new Event("scroll"));
    const main = box.closest("main")!;
    // A redraw starts at 400; the reader's glide has moved on before its restore runs.
    expect(chatView(p as never)).toBe(main);
    expect(box.isConnected).toBe(true);
    box.scrollTop = 380;
    await Promise.resolve();
    expect(box.scrollTop).toBe(380);
  });

  it("stops following when the reader opens something in the thread", async () => {
    const { box, size, redraw } = await setup();
    box.querySelector<HTMLElement>(".project-facts summary")!.click();
    size.height = 1400;
    grow();
    expect(box.scrollTop).toBe(900);
    // Nor does the next redraw take it away.
    await redraw();
    expect(box.scrollTop).toBe(900);
    // Back at the end, the view follows again.
    box.scrollTop = 1300;
    box.dispatchEvent(new Event("scroll"));
    size.height = 1800;
    grow();
    expect(box.scrollTop).toBe(1700);
    size.height = 2200;
    await redraw();
    expect(box.scrollTop).toBe(2100);
  });
});

describe("while the reader scrolls", () => {
  // The app counts the time since the last scroll step: a slow draw on a loaded Mac isn't that.
  let now = 0;
  beforeEach(() => {
    now = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
  });
  afterEach(() => void vi.restoreAllMocks());

  const shown = async (n: number) => {
    const { chat } = await import("../chat");
    const { chatView, dropScrollers } = await import("./chatView");
    dropScrollers(new Set());
    chat.threads.set("w", thread(n));
    document.body.replaceChildren(chatView(p as never));
    await channelsRead();
    const box = document.querySelector<HTMLElement>(".thread")!;
    const size = { height: 1000 };
    Object.defineProperty(box, "scrollHeight", { get: () => size.height });
    Object.defineProperty(box, "clientHeight", { get: () => 100 });
    box.scrollTop = 400;
    box.dispatchEvent(new Event("scroll"));
    /** A message lands and the thread is redrawn: whether it is on the page now. */
    const landed = async () => {
      const id = `n${chat.threads.get("w")!.length}`;
      chat.threads.set("w", [...chat.threads.get("w")!, { type: "sent" as const, id, at: 90_000 + chat.threads.get("w")!.length, to: "w", label: "AD", text: "New" }]);
      chatView(p as never);
      await Promise.resolve();
      return box.querySelector(`[data-msg="${id}"]`) !== null;
    };
    const press = (el: Element, key: string) => el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    return { box, size, landed, press, draw: () => chatView(p as never) };
  };

  /** The thread grows by 1000 px as the rest of a page goes on it. */
  const tallerWithMore = (box: HTMLElement, size: { height: number }) =>
    Object.defineProperty(size, "height", { get: () => (turnIds(box).length > 30 ? 2000 : 1000) });

  it("waits to draw what arrives, and leaves the rail's marks as they are until then", async () => {
    const { box, landed } = await shown(5);
    const marks = () => box.parentElement!.querySelector<HTMLElement>(".rail-line i")!.title;
    expect(marks()).toBe("5 prompts");
    box.dispatchEvent(new Event("wheel"));
    expect(await landed()).toBe(false);
    expect(marks()).toBe("5 prompts");
    now += 300;
    expect(await landed()).toBe(true);
    expect(marks()).toBe("7 prompts");
  });

  it("draws Show earlier at once, pressed right after a wheel step or with Space", async () => {
    for (const how of ["wheel", "Space"]) {
      const { box, size, draw, press } = await shown(250);
      const button = box.querySelector<HTMLButtonElement>(".chat-earlier")!;
      if (how === "wheel") box.dispatchEvent(new Event("wheel"));
      else press(button, " ");
      app.render.mockImplementationOnce(() => { size.height = 2000; draw(); });
      button.click();
      await Promise.resolve();
      expect(turnIds(box), how).toHaveLength(130);
      // The 1000 px drawn above moves the view down as far, so the reader sees the same messages.
      expect(box.scrollTop, how).toBe(1400);
    }
  });

  /** Long enough for the page to be filled, were it going to be. */
  const later = () => new Promise((done) => setTimeout(done, 400));

  it("draws the rest of a page above a reader who scrolled up, leaves them where they were, and draws nothing older until asked", async () => {
    const { box, size, draw } = await shown(250);
    expect(turnIds(box)).toHaveLength(30);
    tallerWithMore(box, size);
    app.render.mockClear();
    app.render.mockImplementationOnce(() => { draw(); });
    // However long the tests before it took, the redraw below asks for nothing that is drawn again.
    const at = Date.now() + 60_000;
    vi.spyOn(Date, "now").mockReturnValue(at);
    await vi.waitFor(() => expect(turnIds(box)).toHaveLength(100));
    expect(turnIds(box)[0]).toBe("t150");
    await Promise.resolve();
    expect(box.scrollTop).toBe(1400);
    expect(document.activeElement).toBe(document.body);
    // Older ones wait for Show earlier, so the project's details above stay in reach.
    box.scrollTop = 50;
    box.dispatchEvent(new Event("scroll"));
    await later();
    expect(app.render).toHaveBeenCalledTimes(1);
    expect(box.querySelector(".chat-earlier")?.textContent).toBe("Show 100 earlier (150 more)");
  });

  it("leaves a reader who still sees Show earlier with it and the project's details, and draws the rest once they are lower", async () => {
    const { box, draw } = await shown(250);
    app.render.mockClear();
    app.render.mockImplementationOnce(() => { draw(); });
    const button = box.querySelector<HTMLElement>(".chat-earlier")!;
    Object.defineProperty(button, "offsetTop", { value: 60 });
    Object.defineProperty(button, "offsetHeight", { value: 20 });
    for (const top of [0, 70]) {
      box.scrollTop = top;
      box.dispatchEvent(new Event("scroll"));
      await later();
      expect(app.render, String(top)).not.toHaveBeenCalled();
    }
    expect(turnIds(box)).toHaveLength(30);
    box.scrollTop = 200;
    box.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(turnIds(box)).toHaveLength(100));
  });

  it("holds the rest of a page back while the wheel still turns", async () => {
    const { box, draw } = await shown(250);
    app.render.mockClear();
    app.render.mockImplementationOnce(() => { draw(); });
    // Steps at the top of what is drawn move nothing, so no scroll event says they go on.
    box.dispatchEvent(new Event("wheel"));
    await later();
    expect(app.render).not.toHaveBeenCalled();
    now += 300;
    await vi.waitFor(() => expect(turnIds(box)).toHaveLength(100));
  });

  it("draws no more for a reader who went back to the end, or away, before it could, or in a chat drawn whole", async () => {
    for (const how of ["end", "away", "whole"]) {
      const { box, draw } = await shown(how === "whole" ? 20 : 250);
      app.render.mockClear();
      box.dispatchEvent(new Event("wheel"));
      await later();
      if (how === "end") box.scrollTop = 900;
      if (how === "away") document.body.replaceChildren();
      now += 300;
      await later();
      expect(app.render, how).not.toHaveBeenCalled();
      if (how !== "away") continue;
      // Back on the page it is as they left it.
      document.body.replaceChildren(draw());
      await Promise.resolve();
      expect(turnIds(box)).toHaveLength(30);
      expect(box.scrollTop).toBe(400);
    }
  });

  it("draws what New messages leads to at once, pressed right after a wheel step", async () => {
    const { box, landed, draw } = await shown(5);
    box.dispatchEvent(new Event("wheel"));
    expect(await landed()).toBe(false);
    const pill = document.querySelector<HTMLButtonElement>(".chat-new-messages")!;
    expect(pill.hidden).toBe(false);
    app.render.mockImplementationOnce(() => { draw(); });
    pill.click();
    await Promise.resolve();
    expect(turnIds(box).at(-1)).toBe("n10");
  });

  it("counts only keys that scroll the thread", async () => {
    const { box, landed, press } = await shown(250);
    const field = box.appendChild(document.createElement("textarea"));
    press(field, "ArrowDown");
    press(field, " ");
    press(box.querySelector(".chat-earlier")!, " ");
    press(box.querySelector(".project-facts summary")!, " ");
    expect(await landed()).toBe(true);
    press(box, "PageDown");
    expect(await landed()).toBe(false);
  });

  it("draws another channel at once", async () => {
    const { box, draw } = await shown(5);
    const { choose } = await import("./channelsPanel");
    box.dispatchEvent(new Event("wheel"));
    app.render.mockImplementationOnce(() => { draw(); });
    choose(p.id, "c-launch");
    await Promise.resolve();
    expect(turnIds(box)).toEqual([]);
    choose(p.id, "general");
  });
});

describe("after a slow redraw", () => {
  let now = 0;
  let still = 0;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    now = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    // A frame is drawn as soon as one is asked for.
    vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => (f(now), 0));
    const { STILL } = await import("../scrollStill");
    still = STILL.ms;
    STILL.ms = 50;
  });
  afterEach(async () => {
    (await import("../scrollStill")).STILL.ms = still;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const pass = (ms: number) => { now += ms; vi.advanceTimersByTime(ms); };

  it("draws at once when the channels move a message on screen to another one", async () => {
    const { chat } = await import("../chat");
    const { chatView, dropScrollers } = await import("./chatView");
    const { dropThread } = await import("../threadOpen");
    dropScrollers(new Set());
    dropThread();
    const joined = { room: "w", member: "g1", name: "Sam", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox: [] };
    const channels = (placed: Record<string, string>) => ({ channels: [{ id: "general", name: "General" }, { id: "c-launch", name: "launch" }], placed, names: {} });
    const state = app.state as Record<string, unknown>;
    try {
      state.joined = [joined];
      chat.threads.set("w", thread(3));
      document.body.replaceChildren(chatView(p as never));
      await Promise.resolve();
      const box = document.querySelector<HTMLElement>(".thread")!;
      expect(turnIds(box)).toEqual(["t0", "t1", "t2"]);
      // The host's channels arrive: the list and the messages change in one piece of work.
      state.joined = [{ ...joined, channels: channels({ t1: "c-launch" }) }];
      const view = chatView(p as never);
      expect(view.querySelector('[data-channel="c-launch"]')).not.toBeNull();
      expect(turnIds(box)).toEqual(["t0", "t2"]);
      await Promise.resolve();
      // Nothing on screen moves: a later change waits for a still page, as any redraw does.
      state.joined = [{ ...joined, channels: channels({ t1: "c-launch", t9: "c-launch" }) }];
      chat.threads.set("w", [...thread(3), { type: "sent", id: "new", at: 90_000, to: "w", label: "AD", text: "New" }]);
      chatView(p as never);
      expect(turnIds(box)).toEqual(["t0", "t2"]);
      await Promise.resolve();
      pass(60);
      expect(turnIds(box)).toEqual(["t0", "t2", "new"]);
    } finally {
      state.joined = [];
      dropScrollers(new Set());
    }
  });

  it("takes a channel's messages off at once when the person is taken out of it, instead of moving them to General", async () => {
    const { chat } = await import("../chat");
    const { chatView, dropScrollers } = await import("./chatView");
    const { dropThread } = await import("../threadOpen");
    const { showChannel } = await import("./channelsPanel");
    dropScrollers(new Set());
    dropThread();
    const general = { id: "general", name: "General" };
    const joined = (channels: object[], placed: Record<string, string>) => ({ room: "w", member: "g1", name: "Sam", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox: [], channels: { channels, placed, names: {} } });
    const state = app.state as Record<string, unknown>;
    try {
      // The last message names them, so its channel's row would count it.
      const said = [...thread(3), { type: "sent" as const, id: "t9", at: Date.now(), to: "w", label: "AD", text: "@Sam the plans?" }];
      state.joined = [joined([general, { id: "c-launch", name: "launch" }], {})];
      chat.threads.set("w", said);
      document.body.replaceChildren(chatView(p as never));
      await Promise.resolve();
      const box = document.querySelector<HTMLElement>(".thread")!;
      expect(turnIds(box)).toEqual(["t0", "t1", "t2", "t9"]);
      const generalRow = () => {
        showChannel("w", "c-launch");
        const words = chatView(p as never).querySelector('[data-channel="general"]')!.textContent;
        showChannel("w", "general");
        chatView(p as never);
        return words;
      };
      expect(generalRow()).toBe("#General@");
      await Promise.resolve();
      // The thread was read before they were taken out of plans, the channels after.
      state.joined = [joined([general, { id: "c-launch", name: "launch" }], { t1: "c-plans", t9: "c-plans" })];
      chatView(p as never);
      expect(turnIds(box)).toEqual(["t0", "t2"]);
      await Promise.resolve();
      // From another channel, General's row counts nothing of it either.
      expect(generalRow()).toBe("#General");
    } finally {
      showChannel("w", "general");
      state.joined = [];
      dropScrollers(new Set());
    }
  });

  /** A thread of 5 turns, the reader at the end; `freeze` redraws it with a new message, taking
   *  `ms`, while the reader scrolls to `to`, which the page hears only `after` it. */
  const shown = async (turns = 5) => {
    const { chat } = await import("../chat");
    const { chatView, dropScrollers } = await import("./chatView");
    dropScrollers(new Set());
    chat.threads.set("w", thread(turns));
    document.body.replaceChildren(chatView(p as never));
    const box = document.querySelector<HTMLElement>(".thread")!;
    const size = { height: 1000 };
    let top = 0;
    const writes: number[] = [];
    Object.defineProperty(box, "scrollHeight", { get: () => size.height });
    Object.defineProperty(box, "clientHeight", { get: () => 100 });
    Object.defineProperty(box, "scrollTop", { get: () => top, set: (v: number) => { top = Math.min(v, size.height - 100); writes.push(top); } });
    await Promise.resolve();
    writes.length = 0;
    const lands = () => box.querySelector('[data-msg="new"]') !== null;
    const redraw = async (ms: number) => {
      chat.threads.set("w", [...thread(turns), { type: "sent" as const, id: "new", at: 90_000, to: "w", label: "AD", text: "New" }]);
      chatView(p as never);
      now += ms;
      await Promise.resolve();
    };
    return { box, size, writes, lands, redraw, reader: (to: number) => { top = to; } };
  };

  it("leaves a reader who scrolled up during it where they went", async () => {
    const { box, writes, lands, redraw, reader } = await shown();
    await redraw(1500);
    expect(lands()).toBe(false);
    expect(writes).toEqual([]);
    reader(300);
    pass(50); // The page hears of it: it is still moving.
    expect(lands()).toBe(false);
    pass(50);
    expect(lands()).toBe(true);
    expect(box.scrollTop).toBe(300);
    expect(writes).toEqual([]);
    expect(document.querySelector<HTMLElement>(".chat-new-messages")!.hidden).toBe(false);
  });

  /** Each message is 100 px tall, below `above()` px of something else. */
  const layOut = (box: HTMLElement, above = () => 0) => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const at = [...box.querySelectorAll("[data-msg]")].indexOf(this);
      const top = at < 0 ? 0 : above() + at * 100 - box.scrollTop;
      return { top, bottom: top + 100, height: 100 } as DOMRect;
    });
    box.scrollBy = ((by: ScrollToOptions) => { box.scrollTop += by.top!; }) as typeof box.scrollBy;
  };

  it("leaves a reader where they went when a redraw reads their new place before its scroll event", async () => {
    const { box, lands, redraw, reader } = await shown();
    layOut(box);
    reader(400);
    box.dispatchEvent(new Event("scroll"));
    pass(200); // Still for long enough that this place is kept for them.
    reader(300);
    await redraw(0);
    box.dispatchEvent(new Event("scroll"));
    pass(100);
    expect(lands()).toBe(true);
    expect(box.scrollTop).toBe(300);
  });

  it("keeps the older turns around a reader who leaves the end before a redraw made there is shown", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    const { box, size, lands, redraw, reader } = await shown(150);
    layOut(box);
    app.render.mockImplementation(() => { chatView(p as never); });
    try {
      const drawn = () => box.querySelectorAll('[data-msg^="t"]').length;
      // `heard`: their scroll event comes before the redraw is shown.
      for (const { second, heard } of [{ second: false, heard: true }, { second: true, heard: true }, { second: false, heard: false }]) {
        const how = JSON.stringify({ second, heard });
        chat.threads.set("w", thread(150));
        size.height = 3000;
        reader(2500); // Up a little: a page of older turns is drawn.
        box.dispatchEvent(new Event("scroll"));
        pass(400);
        await Promise.resolve();
        pass(200);
        expect(drawn()).toBe(100);
        size.height = 10_000;
        reader(9900); // And back to the end, where a message comes in.
        box.dispatchEvent(new Event("scroll"));
        await redraw(1);
        reader(9600);
        if (heard) box.dispatchEvent(new Event("scroll"));
        if (second) await redraw(1);
        let fewest = 100;
        for (let i = 0; i < 6; i++) { pass(60); fewest = Math.min(fewest, drawn()); await Promise.resolve(); }
        expect(lands(), how).toBe(true);
        expect(fewest, how).toBe(100);
      }
    } finally {
      app.render.mockReset();
    }
  });

  it("puts right a picture that grew above the reader while the page was too busy to at once", async () => {
    const { box, lands, redraw, reader } = await shown();
    let picture = 0;
    layOut(box, () => picture);
    reader(400);
    box.dispatchEvent(new Event("scroll"));
    pass(200);
    await redraw(1500);
    pass(50);
    expect(lands()).toBe(true);
    // The step's own scroll event comes, then the picture's height, and each pause is held up.
    box.dispatchEvent(new Event("scroll"));
    picture = 200;
    box.dispatchEvent(new Event("load"));
    for (let i = 0; i < 4; i++) {
      now += 150;
      vi.advanceTimersByTime(50);
    }
    expect(box.scrollTop).toBe(400);
    pass(50);
    expect(box.scrollTop).toBe(600);
  });

  it("waits before it puts right a picture that grew above the reader just after a slow switch back to their channel", async () => {
    const { chatView } = await import("./chatView");
    const { choose } = await import("./channelsPanel");
    const { box, reader } = await shown();
    let picture = 0;
    layOut(box, () => picture);
    reader(400);
    box.dispatchEvent(new Event("scroll"));
    pass(200);
    const show = async (channel: string) => {
      app.render.mockImplementationOnce(() => { chatView(p as never); now += 1500; });
      choose(p.id, channel);
      await Promise.resolve();
    };
    await show("c-launch");
    expect(turnIds(box)).toEqual([]);
    await show("general");
    expect(box.scrollTop).toBe(400);
    // The page was too busy to hear whether the reader scrolls: it pauses to find out first.
    picture = 200;
    box.dispatchEvent(new Event("load"));
    expect(box.scrollTop).toBe(400);
    pass(50);
    pass(50);
    expect(box.scrollTop).toBe(600);
  });

  it("reads a new place when the message kept for the reader is gone", async () => {
    const { chat } = await import("../chat");
    const { box, lands, redraw, reader } = await shown();
    let picture = 0;
    layOut(box, () => picture);
    reader(400);
    box.dispatchEvent(new Event("scroll"));
    pass(200);
    // The message at the top of the view, taken away by the redraw.
    const kept = box.querySelectorAll<HTMLElement>("[data-msg]")[4].dataset.msg!.split("#")[0];
    await redraw(0);
    chat.threads.set("w", chat.threads.get("w")!.filter((e) => e.id !== kept));
    const { chatView } = await import("./chatView");
    chatView(p as never);
    await Promise.resolve();
    pass(100);
    expect(lands()).toBe(true);
    expect(box.querySelector(`[data-msg="${kept}"]`)).toBeNull();
    pass(200);
    picture = 200;
    box.dispatchEvent(new Event("load"));
    expect(box.scrollTop).toBe(600);
  });

  it("goes by the distance from the end when Show earlier's redraw takes away the message being read", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    const { box, size, reader } = await shown(40);
    layOut(box);
    // The older turns make it 2000 px taller as they are drawn.
    Object.defineProperty(size, "height", { get: () => (turnIds(box).length > 30 ? 8000 : 6000) });
    reader(400);
    box.dispatchEvent(new Event("scroll"));
    const kept = box.querySelectorAll<HTMLElement>("[data-msg]")[4].dataset.msg!.split("#")[0];
    box.querySelector<HTMLButtonElement>(".chat-earlier")!.click();
    chat.threads.set("w", chat.threads.get("w")!.filter((e) => e.id !== kept));
    chatView(p as never);
    await Promise.resolve();
    pass(100);
    expect(box.querySelector(`[data-msg="${kept}"]`)).toBeNull();
    expect(box.querySelector('[data-msg="t0"]')).not.toBeNull();
    expect(box.scrollTop).toBe(2400);
  });

  it("follows the end for a reader who stayed there", async () => {
    const { box, size, lands, redraw } = await shown();
    await redraw(1500);
    size.height = 1200;
    pass(50);
    expect(lands()).toBe(true);
    expect(box.scrollTop).toBe(1100);
  });

  it("follows the end for a reader who went back there while the rest of a page was being drawn", async () => {
    const { box, size, lands, redraw, reader } = await shown(250);
    // What comes meanwhile makes the thread taller.
    Object.defineProperty(size, "height", { get: () => (lands() ? 1200 : 1000) });
    // The view is 100 px tall, and the last answer starts 50 px above the end.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const [top, height] = this === box ? [0, 100] : this.dataset.msg === "t249#0" ? [950 - box.scrollTop, 50] : [-5000, 10];
      return { top, height, bottom: top + height } as DOMRect;
    });
    reader(400);
    box.dispatchEvent(new Event("scroll"));
    let drawing: Promise<void> | null = null;
    app.render.mockImplementationOnce(() => { drawing = redraw(1500); });
    pass(150);
    pass(50);
    expect(drawing).not.toBeNull();
    await drawing;
    expect(lands()).toBe(false);
    reader(900);
    pass(50);
    pass(50);
    expect(lands()).toBe(true);
    expect(box.scrollTop).toBe(1100);
  });

  it("keeps the rest of a page off while the reader scrolls on, whatever quick redraw comes meanwhile", async () => {
    const { box, writes, lands, redraw, reader } = await shown(250);
    reader(400);
    box.dispatchEvent(new Event("scroll"));
    let drawing: Promise<void> | null = null;
    app.render.mockImplementationOnce(() => { drawing = redraw(1500); });
    pass(150);
    pass(50);
    expect(drawing).not.toBeNull();
    await drawing;
    box.dispatchEvent(new Event("wheel"));
    await redraw(0);
    expect(lands()).toBe(false);
    expect(writes).toEqual([]);
    pass(300);
    pass(50);
    pass(50);
    expect(lands()).toBe(true);
    expect(turnIds(box)).toHaveLength(100);
  });

  it("pauses again when the page froze during the pause, but not for good", async () => {
    const { lands, redraw } = await shown();
    await redraw(0);
    now += 1500;
    pass(50);
    expect(lands()).toBe(false);
    pass(50);
    expect(lands()).toBe(true);
    const busy = await shown();
    await busy.redraw(0);
    for (let i = 0; i < 6; i++) {
      expect(busy.lands()).toBe(false);
      now += 1500;
      pass(50);
    }
    expect(busy.lands()).toBe(true);
  });

  it("puts what a press in the thread changed on the page right away, unless the redraw was slow", async () => {
    for (const [ms, atOnce] of [[10, true], [1500, false]] as const) {
      const { box, lands, redraw } = await shown();
      box.click();
      await redraw(ms);
      expect(lands(), `${ms}ms`).toBe(atOnce);
      pass(50);
      expect(lands(), `${ms}ms`).toBe(true);
    }
  });

  it("counts only held-up pauses in a row towards giving up", async () => {
    const { box, lands, redraw, reader } = await shown();
    await redraw(0);
    for (let i = 0; i < 8; i++) {
      now += 1500;
      pass(50);
      expect(lands(), `freeze ${i}`).toBe(false);
      // An undisturbed pause, in which they scroll on.
      reader(box.scrollTop - 20);
      pass(50);
      expect(lands(), `scroll ${i}`).toBe(false);
    }
    pass(50);
    expect(lands()).toBe(true);
  });

  it("leaves the email someone is typing for a Help ticket in place, with its focus", async () => {
    const { chat } = await import("../chat");
    const { keepingFocus } = await import("../dom");
    const { chatView } = await import("./chatView");
    const { lands } = await shown();
    const help = [
      { type: "sent" as const, id: "help", at: 80_000, text: "@help it says offline", to: "w", label: "Concierge" },
      { type: "reply" as const, id: "help", at: 80_001, file: "help.md", seq: null, is_final: true, text: "A bug.\n\n<!-- yoke:ticket\nsubject: Offline\nsummary: It says offline.\n-->" },
    ];
    const draw = (events: ChatEvent[]) => {
      chat.threads.set("w", events);
      keepingFocus(() => void chatView(p as never));
    };
    draw([...thread(5), ...help]);
    await Promise.resolve();
    pass(50);
    const email = document.querySelector<HTMLInputElement>(".help-card input[name=email]")!;
    email.focus();
    draw([...thread(5), ...help, { type: "sent", id: "new", at: 90_000, to: "w", label: "AD", text: "New" }]);
    await Promise.resolve();
    expect(lands()).toBe(false);
    expect(document.activeElement).toBe(email);
    pass(50);
    expect(lands()).toBe(true);
    expect(document.querySelector(".help-card input[name=email]")).toBe(email);
    expect(document.activeElement).toBe(email);
  });

  it("keeps why a reading was refused beside its Listen button", async () => {
    app.call.mockImplementation((async (cmd: string) =>
      cmd === "ai_status" ? { enabled: true, active: true, balance_units: 100, units_per_credit: 1, problem: null }
      : cmd === "tts_charge" ? { status: "no_credits" } : null) as never);
    try {
      const { box, lands, redraw } = await shown();
      const { chat } = await import("../chat");
      const { chatView } = await import("./chatView");
      const notice = () => box.querySelector('[data-msg="new#0"] .listen-button + .listen-notice')?.textContent;
      // Still changing, so every redraw makes its Listen button anew.
      const draw = async (text: string) => {
        chat.threads.set("w", [...thread(5), { type: "posted", id: "new", at: 90_000, file: "new.md", text }]);
        chatView(p as never);
        await Promise.resolve();
        pass(50);
      };
      await redraw(0);
      pass(50);
      expect(lands()).toBe(true);
      await draw("New");
      const button = box.querySelector<HTMLButtonElement>('[data-msg="new#0"] .listen-button')!;
      button.click();
      for (let i = 0; i < 50 && !notice(); i++) await Promise.resolve();
      expect(notice()).toContain("no credits left");
      await draw("New, edited");
      expect(box.querySelector('[data-msg="new#0"] .listen-button')).not.toBe(button);
      expect(notice()).toContain("no credits left");
    } finally {
      app.call.mockImplementation(reads);
    }
  });

  it("keeps the project's details whole until the new ones are on the page", async () => {
    // The details read who is Accountable as they are first drawn, and show what that read found
    // from the next draw: draw them once and let the read answer, so both draws below agree.
    (await import("./chatView")).chatView(p as never);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    const { box, redraw } = await shown();
    const fields = () => box.querySelector(".project-facts")!.querySelectorAll("*").length;
    const was = fields();
    await redraw(10);
    expect(fields()).toBe(was);
    pass(50);
    expect(fields()).toBe(was);
  });
});

it("keeps the reader's place after Show earlier once pictures above finish decoding (WebKit decodes them late)", async () => {
  const { chat } = await import("../chat");
  const { chatView, dropScrollers } = await import("./chatView");
  dropScrollers(new Set());
  const turns = thread(250);
  turns[300] = { ...turns[300], text: "![pic](yoke-image:01T.0.0.100.1320.744)" } as (typeof turns)[number];
  chat.threads.set("w", turns);
  const decode = vi.spyOn(HTMLImageElement.prototype, "decode");
  const check = async (scrolledMeanwhile: boolean) => {
    let decoded!: () => void;
    const decoding = new Promise<void>((resolve) => { decoded = resolve; });
    decode.mockImplementation(() => decoding);
    dropScrollers(new Set());
    const first = chatView(p as never);
    document.body.replaceChildren(first);
    const el = first.querySelector<HTMLElement>(".thread")!;
    let height = 1000;
    let top = 0;
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => height });
    Object.defineProperty(el, "scrollTop", { configurable: true, get: () => top, set: (v: number) => (top = v) });
    await Promise.resolve();
    el.scrollTop = 0;
    el.querySelector<HTMLButtonElement>(".chat-earlier")!.click();
    height = 2000;
    document.body.replaceChildren(chatView(p as never));
    expect(el.querySelector(".message-image.sized img")).not.toBeNull();
    await Promise.resolve();
    expect(el.scrollTop).toBe(1000);
    // The stand-ins above take their height only now.
    height = 2900;
    if (scrolledMeanwhile) el.scrollTop = 400;
    decoded();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return el.scrollTop;
  };
  try {
    expect(await check(false)).toBe(1900);
    expect(await check(true)).toBe(400);
  } finally {
    decode.mockRestore();
  }
});

describe("the message box taking room from the chat", () => {
  const setup = async () => {
    const watched = new Map<Element, () => void>();
    vi.stubGlobal("ResizeObserver", class {
      on = new Set<Element>();
      constructor(private cb: () => void) {}
      observe(el: Element) { this.on.add(el); watched.set(el, this.cb); }
      disconnect() { for (const el of this.on) watched.delete(el); this.on.clear(); }
    });
    const { chat } = await import("../chat");
    const { chatView, dropScrollers } = await import("./chatView");
    dropScrollers(new Set());
    chat.threads.set("w", thread(5));
    const draw = () => document.body.replaceChildren(chatView(p as never));
    draw();
    const box = document.querySelector<HTMLElement>(".thread")!;
    const size = { view: 500 };
    Object.defineProperty(box, "scrollHeight", { get: () => 2000 });
    Object.defineProperty(box, "clientHeight", { get: () => size.view });
    draw();
    await Promise.resolve();
    expect(box.scrollTop).toBe(1500);
    return { box, draw, shrink: (by: number) => { size.view -= by; watched.get(box)?.(); } };
  };
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the newest message in view, and a reader further up where they are", async () => {
    const { box, shrink } = await setup();
    shrink(21);
    expect(box.scrollTop).toBe(1521);
    box.scrollTop = 900;
    box.dispatchEvent(new Event("scroll"));
    shrink(21);
    expect(box.scrollTop).toBe(900);
  });

  it("puts back a reader whom the redraw's own layout moved up, but not one who is scrolling", async () => {
    const { STILL } = await import("../scrollStill");
    const { box, draw } = await setup();
    const ms = STILL.ms;
    STILL.ms = 50;
    // A wheel step counts as scrolling for READER_MS of real time, which a slow redraw on a loaded Mac can outlast.
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    try {
      draw();
      box.scrollTop = 1422;
      await Promise.resolve();
      expect(box.scrollTop).toBe(1500);
      box.dispatchEvent(new Event("wheel"));
      draw();
      box.scrollTop = 1422;
      await Promise.resolve();
      expect(box.scrollTop).toBe(1422);
    } finally {
      clock.mockRestore();
      STILL.ms = ms;
    }
  });
});

describe("unopened messages that @-mention the viewer, far from what's drawn", () => {
  /** 1,000 turns over the last 10 hours; the turns at `at` are another person's, to everyone. */
  const mentioning = (at: number[]): ChatEvent[] => {
    const from = Date.now() - 36_000_000;
    return thread(1000).map((e, i) => ({ ...e, at: from + i * 10, ...(e.type === "sent" && at.includes(i / 2) ? { text: `@all look at ${i / 2}`, author: { id: "user_omar", name: "Omar Diaz", role: "guest" as const } } : {}) }) as ChatEvent);
  };
  const blue = (view: HTMLElement) => [...view.querySelectorAll<HTMLButtonElement>(".rail-answer")].map((b) => b.getAttribute("aria-label"));
  const press = async (view: HTMLElement, i: number) => {
    view.querySelectorAll<HTMLButtonElement>(".rail-answer")[i].click();
    await channelsRead();
    return chatView(p as never);
  };
  let chatView: typeof import("./chatView").chatView;
  beforeEach(async () => {
    const { chat } = await import("../chat");
    const view = await import("./chatView");
    chatView = view.chatView;
    view.dropScrollers(new Set());
    chat.threads.clear();
    chat.threads.set("w", mentioning([10, 200, 990]));
  });

  it("keeps a mark for them without drawing the chat back to them", () => {
    const view = chatView(p as never);
    expect(turnIds(view)).toHaveLength(30);
    expect(blue(view)).toEqual(["Mentions you: @all look at 200 (and 1 more above)", "Mentions you: @all look at 990"]);
  });

  it("goes to the nearest one when its mark is pressed, and then marks those on either side", async () => {
    let view = await press(chatView(p as never), 0);
    expect(view.querySelector('[data-msg="t200"].shown')).not.toBeNull();
    expect(turnIds(view).length).toBeLessThanOrEqual(130);
    expect(blue(view)).toEqual(["Mentions you: @all look at 10", "Mentions you: @all look at 990"]);
    view = await press(view, 1);
    expect(view.querySelector('[data-msg="t990"].shown')).not.toBeNull();
    expect(blue(view)).toEqual(["Mentions you: @all look at 10"]);
    view = await press(view, 0);
    expect(view.querySelector('[data-msg="t10"].shown')).not.toBeNull();
    expect(blue(view)).toEqual([]);
  });
});

describe("what waits on the reader, far from what's drawn", () => {
  const question = (id: string, at: number, text: string): ChatEvent => ({ type: "posted", id, at, file: `${id}.md`, text: `${NEEDS_ANSWER_MARKER}\n${text}` });
  /** `n` posts nobody asked for, 10 ms apart: a question before one still waits on the person. */
  const posts = (n: number): ChatEvent[] => Array.from({ length: n }, (_, i) => ({ type: "posted", id: `p${i}`, at: i * 10, file: `p${i}.md`, text: `Update ${i}` }));
  /** As a thread is stored: oldest first. */
  const inOrder = (events: ChatEvent[]) => events.sort((a, b) => a.at - b.at);
  const marks = (view: HTMLElement) => [...view.querySelectorAll<HTMLButtonElement>(".rail-answer")];
  const labels = (view: HTMLElement) => marks(view).map((b) => b.getAttribute("aria-label"));
  let chatView: typeof import("./chatView").chatView, showInChat: typeof import("./chatView").showInChat;
  let threads: { set: (id: string, events: ChatEvent[]) => void };
  beforeEach(async () => {
    const { chat, replaceThread } = await import("../chat");
    const view = await import("./chatView");
    ({ chatView, showInChat } = view);
    view.dropScrollers(new Set());
    chat.threads.clear();
    // Saved, so the Inbox lists its questions.
    threads = { set: replaceThread };
  });
  const press = async (view: HTMLElement, i: number) => {
    marks(view)[i].click();
    await channelsRead();
    return chatView(p as never);
  };

  it("draws 30 messages past two old questions, each with a mark at the top that goes to it", async () => {
    threads.set("w", inOrder([...posts(3000), question("first", 95, "Which day?"), question("second", 1_005, "Ship it?")]));
    let view = chatView(p as never);
    expect(turnIds(view)).toHaveLength(30);
    expect(labels(view)).toEqual(["Needs you: Which day?", "Needs you: Ship it?"]);
    view = await press(view, 1);
    expect(view.querySelector('[data-msg^="second"].shown')).not.toBeNull();
    expect(turnIds(view)).toHaveLength(100);
    expect(labels(view)).toEqual(["Needs you: Which day?", "Needs you: Ship it?"]);
    view = await press(view, 0);
    expect(view.querySelector('[data-msg^="first"].shown')).not.toBeNull();
  });

  it("marks a newer question at the bottom, and doesn't draw it below a page around an old message", async () => {
    threads.set("w", [...posts(500), question("ask", 99_999, "Ship it?")]);
    chatView(p as never);
    await channelsRead();
    showInChat("w", "p200");
    let view = chatView(p as never);
    expect(turnIds(view).at(-1)).toBe("p294");
    expect(view.querySelector(".thread .chat-later")?.textContent).toBe("Show 100 later (206 more)");
    expect(labels(view)).toEqual(["Needs you: Ship it?"]);
    view = await press(view, 0);
    expect(view.querySelector('[data-msg^="ask"].shown')).not.toBeNull();
  });

  it("gives an unopened mention and a question at the same end a mark each", async () => {
    const from = Date.now() - 36_000_000;
    const mention: ChatEvent = { type: "sent", id: "hey", at: 55, to: "w", label: "AD", text: "@all look here", author: { id: "user_omar", name: "Omar Diaz", role: "guest" } };
    threads.set("w", inOrder([...posts(300), mention, question("ask", 1_005, "Ship it?")]).map((e) => ({ ...e, at: from + e.at }) as ChatEvent));
    const view = chatView(p as never);
    expect(turnIds(view)).toHaveLength(30);
    expect(marks(view).map((b) => [b.classList.contains("mention"), b.getAttribute("aria-label")])).toEqual([[true, "Mentions you: @all look here"], [false, "Needs you: Ship it?"]]);
  });

  it("keeps a mark for each question beside the one shared by messages with no answer", async () => {
    const from = Date.now() - 36_000_000;
    const asked = (id: string, at: number): ChatEvent[] => [
      { type: "sent", id, at, to: "w", label: "AD", text: `Ship ${id}` },
      { type: "asked_again", id, at: at + 1, resent: false, retry: 13, author: { role: "notice", name: "Yoke" } } as ChatEvent,
    ];
    threads.set("w", inOrder([...asked("one", 1), ...asked("two", 5), ...posts(300), question("day", 95, "Which day?"), question("ship", 1_005, "Ship it?")]).map((e) => ({ ...e, at: from + e.at }) as ChatEvent));
    let view = chatView(p as never);
    expect(turnIds(view)).toHaveLength(30);
    expect(labels(view)).toEqual(["No answer when Yoke stopped asking, despite 13 retries: Ship two (and 1 more above)", "Needs you: Which day?", "Needs you: Ship it?"]);
    view = await press(view, 0);
    expect(view.querySelector('[data-msg="two"].shown')).not.toBeNull();
  });

  it("marks a question waiting on a joined person, which no Inbox lists, before and after going to it", async () => {
    Object.assign(app.state, { role: "guest", joined: [{ room: "w", member: "g1", name: "Sam", access: "owner", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox: [] }] });
    try {
      const asked: ChatEvent[] = [
        { type: "sent", id: "mine", at: 1, to: "w", label: "AD", text: "Ship?", author: { id: "g1", name: "Sam", role: "guest" } },
        { type: "reply", id: "mine", at: 2, file: "mine.md", seq: 1, is_final: true, text: `${NEEDS_ANSWER_MARKER}\nWhich build?` },
        { type: "reply", id: "mine", at: 3, file: "mine2.md", seq: 2, is_final: true, text: `${NEEDS_ANSWER_MARKER}\nTonight or tomorrow?` },
      ];
      threads.set("w", [...asked, ...posts(300)]);
      let view = chatView(p as never);
      expect(turnIds(view)).toHaveLength(30);
      expect(labels(view)).toEqual(["Needs you: Tonight or tomorrow?"]);
      view = await press(view, 0);
      expect(view.querySelector('[data-msg="mine"].shown')).not.toBeNull();
      // The question is a reply, which only its thread shows.
      expect(openThread("w")).toMatchObject({ root: "mine", show: "mine#1" });
      expect(labels(view)).toEqual(["Needs you: Tonight or tomorrow?"]);
    } finally {
      Object.assign(app.state, { role: "host", joined: null });
    }
  });

  it("marks a question an agent on another Mac asks in its own project, which the Inbox leaves out, in red alone", async () => {
    const remote = { ...p, remote_agent: true, kitchen: { host: "mini", name: "yoke" } };
    app.state.projects = [remote];
    try {
      threads.set("w", inOrder([...posts(300),
        { type: "sent", id: "ask", at: 95, to: "w", label: "AD", text: "@all what next?", author: { id: "user_omar", name: "Omar Diaz", role: "guest" } },
        { type: "reply", id: "ask", at: 96, file: "ask.md", seq: null, is_final: true, text: `${NEEDS_ANSWER_MARKER}\nShip it?` },
      ]).map((e) => ({ ...e, at: Date.now() - 36_000_000 + e.at })));
      let view = chatView(remote as never);
      expect(turnIds(view)).toHaveLength(30);
      expect(labels(view)).toEqual(["Needs you: Ship it?"]);
      marks(view)[0].click();
      await channelsRead();
      view = chatView(remote as never);
      expect(view.querySelector('[data-msg^="ask"].shown')).not.toBeNull();
    } finally {
      app.state.projects = [p];
    }
  });

  it("drops the mark and the count of such a question once the task it is about needs nothing", async () => {
    const { forgetTaskAsks, noteNeeds } = await import("../taskAsks");
    const remote = { ...p, id: "settles", remote_agent: true, kitchen: { host: "mini", name: "yoke" } };
    app.state.projects = [remote];
    app.call.mockImplementation(((cmd: string) => Promise.resolve(cmd === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }, { id: "c-launch", name: "launch", at: 2 }], placed: { away: "c-launch" } } : null)) as never);
    try {
      const from = Date.now() - 36_000_000;
      const needs = (minute: number, ...ids: string[]) => noteNeeds("settles", new Set(ids), ["yoke-k1"], from + minute * 60_000);
      threads.set("settles", inOrder([...posts(300), question("key", 95, "yoke-k1 needs you: is the key on?"), question("away", 100, "yoke-k1 needs you: is it on yet?"), question("ship", 1_005, "Ship it?")]).map((e) => ({ ...e, at: from + e.at }) as ChatEvent));
      const waits = () => {
        const view = chatView(remote as never);
        return [labels(view), view.querySelector('[data-channel="c-launch"] .channel-waiting')?.textContent];
      };
      // Yoke was already reading the tasks when it was asked, and never stopped for long.
      needs(-1);
      needs(1, "yoke-k1");
      chatView(remote as never);
      await channelsRead();
      expect(waits()).toEqual([["Needs you: yoke-k1 needs you: is the key on?", "Needs you: Ship it?"], "1"]);
      needs(2);
      needs(4);
      expect(waits()).toEqual([["Needs you: Ship it?"], undefined]);
    } finally {
      app.state.projects = [p];
      app.call.mockImplementation(reads);
      forgetTaskAsks();
    }
  });

  it("counts that question's channel as waiting on them, not as a mention too", async () => {
    const remote = { ...p, id: "far", remote_agent: true, kitchen: { host: "mini", name: "yoke" } };
    app.state.projects = [remote];
    app.call.mockImplementation(((cmd: string) => Promise.resolve(cmd === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }, { id: "c-launch", name: "launch", at: 2 }], placed: { ask: "c-launch", hey: "c-launch" } } : null)) as never);
    try {
      const omar = { id: "user_omar", name: "Omar Diaz", role: "guest" as const };
      const now = Date.now();
      const asked: ChatEvent[] = [
        { type: "sent", id: "ask", at: now - 9, to: "far", label: "AD", text: "@all what next?", author: omar },
        { type: "reply", id: "ask", at: now - 8, file: "ask.md", seq: null, is_final: true, text: `${NEEDS_ANSWER_MARKER}\nShip it?` },
      ];
      const row = () => {
        const el = chatView(remote as never).querySelector('[data-channel="c-launch"]')!;
        return [el.querySelector(".channel-waiting")?.textContent, el.querySelector(".channel-mentions")?.textContent];
      };
      threads.set("far", asked);
      chatView(remote as never);
      await channelsRead();
      expect(row()).toEqual(["1", undefined]);
      threads.set("far", [...asked, { type: "sent", id: "hey", at: now - 7, to: "far", label: "AD", text: "@all look", author: omar }]);
      expect(row()[1]).toBe("@");
    } finally {
      app.state.projects = [p];
      app.call.mockImplementation(async () => null);
    }
  });

  it("marks the thread where a joined person's message didn't go, and opens it", async () => {
    const { encodeReply } = await import("../replyLogic");
    const reply = (id: string, to: string, status: string) => ({ id, at: 9, text: `Words ${id}`, context: encodeReply({ id: to, source: `message|${to}`, from: "Owner", text: "Q" }), ack: { status, message: "No" } });
    Object.assign(app.state, { role: "guest", joined: [{ room: "w", member: "g1", name: "Sam", access: "member", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0,
      outbox: [reply("held", "t4", "held"), reply("refused", "t7", "refused")] }] });
    try {
      threads.set("w", thread(300));
      let view = chatView(p as never);
      expect(turnIds(view)).toHaveLength(30);
      expect(labels(view)).toEqual(["Not sent: Words refused"]);
      view = await press(view, 0);
      expect(view.querySelector('.thread [data-msg="t7"].shown')).not.toBeNull();
      expect(openThread("w")?.root).toBe("t7");
      expect(view.querySelector('.thread-bar[data-thread="t7"]')?.textContent).toContain("Not sent");
      expect(labels(view)).toEqual([]);
    } finally {
      Object.assign(app.state, { role: "host", joined: null });
    }
  });

  it.each([["far from the end", 200, 100], ["just past what is drawn at the end", 460, 46]])("goes back to the exact place New messages left, %s", async (_, at, drawn) => {
    const PX = 100;
    threads.set("w", posts(500));
    app.render.mockImplementation(() => document.body.replaceChildren(chatView(p as never)));
    const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const n = /^p(\d+)/.exec(this.dataset.msg ?? "");
      const top = n ? Number(n[1]) * PX - document.querySelector(".thread")!.scrollTop : 0;
      return { top, bottom: top + (n ? PX : 500), left: 0, right: 0, height: n ? PX : 500 } as DOMRect;
    });
    try {
      app.render();
      const box = document.querySelector<HTMLElement>(".thread")!;
      Object.defineProperty(box, "scrollHeight", { get: () => 60_000 });
      Object.defineProperty(box, "clientHeight", { get: () => 500 });
      await channelsRead();
      showInChat("w", `p${at}`);
      app.render();
      await channelsRead();
      box.scrollTop = at * PX + 30;
      box.dispatchEvent(new Event("scroll"));
      threads.set("w", [...posts(500), { type: "posted", id: "new", at: 99_999, file: "new.md", text: "New" }]);
      app.render();
      await channelsRead();
      document.querySelector<HTMLButtonElement>(".chat-new-messages")!.click();
      await channelsRead();
      expect(box.scrollTop).toBe(59_500);
      expect(turnIds(box)).toHaveLength(30);
      document.querySelector<HTMLButtonElement>(".rail-back")!.click();
      await channelsRead();
      expect(turnIds(box)).toHaveLength(drawn);
      expect(box.scrollTop).toBe(at * PX + 30);
      expect(document.querySelector(".rail-back")).toBeNull();
      app.render();
      await channelsRead();
      expect(box.scrollTop).toBe(at * PX + 30);
    } finally {
      rects.mockRestore();
      app.render.mockReset();
    }
  });
});

describe("messages Yoke stopped asking about unanswered, far from what's drawn", () => {
  const TRIES = 13;
  /** 1,000 turns over the last 10 hours: those at `at` never got an answer, and the one at `mention` is another person's, to everyone. */
  const unanswered = (at: number[], mention?: number): ChatEvent[] => {
    const from = Date.now() - 36_000_000;
    return thread(1000).flatMap((e, i): ChatEvent[] => {
      const n = Math.floor(i / 2);
      const own = { ...e, at: from + i * 10 } as ChatEvent;
      if (n === mention && e.type === "sent") return [{ ...own, text: "@all look here", author: { id: "user_omar", name: "Omar Diaz", role: "guest" } } as ChatEvent];
      if (!at.includes(n)) return [own];
      return e.type === "sent" ? [{ ...own, text: `Ship ${n}` } as ChatEvent, { type: "asked_again", id: e.id, at: from + i * 10 + 5, resent: false, retry: TRIES, author: { role: "notice", name: "Yoke" } } as ChatEvent] : [];
    });
  };
  const marks = (view: HTMLElement) => [...view.querySelectorAll<HTMLButtonElement>(".rail-answer")].map((b) => [b.classList.contains("unanswered") ? "red" : "blue", b.getAttribute("aria-label")]);
  const NONE = "No answer when Yoke stopped asking, despite 13 retries: ";
  let chatView: typeof import("./chatView").chatView;
  let threads: Map<string, ChatEvent[]>;
  beforeEach(async () => {
    const { chat } = await import("../chat");
    const view = await import("./chatView");
    chatView = view.chatView;
    view.dropScrollers(new Set());
    threads = chat.threads;
    threads.clear();
  });

  it("keeps a red mark for them without drawing the chat back to them, and goes to the nearest when it is pressed", async () => {
    threads.set("w", unanswered([10, 200, 990]));
    let view = chatView(p as never);
    expect(turnIds(view)).toHaveLength(30);
    expect(marks(view)).toEqual([["red", `${NONE}Ship 200 (and 1 more above)`], ["red", `${NONE}Ship 990`]]);
    view.querySelector<HTMLButtonElement>(".rail-answer")!.click();
    await channelsRead();
    view = chatView(p as never);
    expect(view.querySelector('[data-msg="t200"].shown')).not.toBeNull();
    expect(turnIds(view).length).toBeLessThanOrEqual(130);
    // Seeing it answers nothing, so it keeps its mark, now where it stands.
    expect(marks(view)).toEqual([["red", `${NONE}Ship 10`], ["red", `${NONE}Ship 200`], ["red", `${NONE}Ship 990`]]);
  });

  it("keeps its mark apart from a mention's past the same end, through redraws", () => {
    threads.set("w", unanswered([200], 100));
    const both = [["red", `${NONE}Ship 200`], ["blue", "Mentions you: @all look here"]];
    const view = chatView(p as never);
    expect(marks(view)).toEqual(both);
    const buttons = [...view.querySelectorAll(".rail-answer")];
    const again = chatView(p as never);
    expect(marks(again)).toEqual(both);
    expect([...again.querySelectorAll(".rail-answer")].every((b, i) => b === buttons[i])).toBe(true);
  });
});
