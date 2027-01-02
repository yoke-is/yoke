// @vitest-environment happy-dom
// An invited person's new message on the host's Mac shows in the channel it was sent in, and never
// in General first, whichever read brings it to the window. So does a message to an Owner's own
// agent, the host's own too.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { turns, type Author, type ChatEvent } from "./thread";

const app = vi.hoisted(() => ({
  call: vi.fn(), render: vi.fn(), onProjectReadable: vi.fn(), refreshProject: vi.fn(),
  state: { projects: [{ id: "p" }], loaded: true, setup: false, role: "host", joined: [], mode: { kind: "view" }, view: "chat", notice: "", status: new Map() },
}));
const events = vi.hoisted(() => ({ listen: vi.fn(async (_name: string, _f: unknown) => () => undefined) }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => events);
vi.mock("./components/composer", () => ({ hasComposerDrafts: () => false }));
vi.mock("./components/memoryView", () => ({ memoryBlocksRestart: () => false }));
vi.mock("./voice/composer", () => ({ voiceBlocksRestart: () => false }));
vi.mock("./components/attachments", () => ({ messageFor: () => ({ sent: [] }) }));

const at = Date.now();
const said = (id: string): ChatEvent => ({ type: "sent", id, at, text: `words ${id}`, to: "p", label: "AD", author: { id: "sam", name: "Sam", role: "guest" } });
const channels = [{ id: "general", name: "General", at: 0 }, { id: "c-launch", name: "launch", at: 1 }];

/** What the backend has saved. */
let thread: ChatEvent[];
let placed: Record<string, string>;
/** What General and the launch channel showed at each redraw. */
let drawn: { general: string[]; launch: string[] }[];
let changed: (e: { payload: string }) => Promise<void>;
let chat: typeof import("./chat");
let panel: typeof import("./components/channelsPanel");
const reads = () => app.call.mock.calls.filter(([cmd]) => cmd === "channels_list").length;

beforeEach(async () => {
  vi.resetModules(); vi.useFakeTimers(); events.listen.mockClear();
  thread = [said("old")]; placed = {}; drawn = [];
  app.call.mockReset();
  app.call.mockImplementation(async (cmd: string, a?: { since?: number; cursor?: boolean }) => {
    if (cmd === "channels_list") return structuredClone({ channels, placed });
    if (cmd === "chat_history" && !a?.cursor) return structuredClone(thread);
    if (cmd === "chat_history" || cmd === "chat_poll" || cmd === "chat_outbox") return { events: structuredClone(thread.slice(a?.since ?? 0)), errors: [], agent_requests: [], cursor: thread.length, full: a?.since === undefined };
    return null;
  });
  chat = await import("./chat");
  panel = await import("./components/channelsPanel");
  const { watchRooms } = await import("./room");
  watchRooms();
  changed = events.listen.mock.calls.find(([name]) => name === "room-changed")![1] as typeof changed;
  chat.chat.threads.set("p", thread);
  // The host's chat is open: its channels were read before the message came.
  panel.channelsOf("p");
  await vi.advanceTimersByTimeAsync(0);
  const inChannel = (id: string) => (panel.showChannel("p", id), panel.channelTurns("p", turns(chat.chat.threads.get("p")!)).map((t) => t.id));
  let drawing = false;
  app.render.mockImplementation(() => {
    if (drawing) return;
    drawing = true;
    drawn.push({ launch: inChannel("c-launch"), general: inChannel("general") });
    drawing = false;
  });
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

const arrives = (id: string, channel?: string, line = said(id)) => {
  thread = [...thread, line];
  if (channel) placed = { ...placed, [id]: channel };
};

it("a message the room says has come shows only in its channel", async () => {
  arrives("new", "c-launch");
  await changed({ payload: "p" });
  expect(drawn.at(-1)).toEqual({ general: ["old"], launch: ["new"] });
  expect(drawn.filter((d) => d.general.includes("new"))).toEqual([]);
});

it("a message a poll brings first shows only in its channel", async () => {
  chat.startPolling();
  await vi.advanceTimersByTimeAsync(4000);
  arrives("new", "c-launch");
  await vi.advanceTimersByTimeAsync(4000);
  expect(drawn.at(-1)).toEqual({ general: ["old"], launch: ["new"] });
  expect(drawn.filter((d) => d.general.includes("new"))).toEqual([]);
});

it("a message shown as soon as it is saved shows only in its channel", async () => {
  chat.watchThreads();
  const saved = events.listen.mock.calls.find(([name]) => name === "thread-changed")![1] as (e: { payload: string }) => void;
  arrives("new", "c-launch");
  saved({ payload: "p" });
  await vi.advanceTimersByTimeAsync(0);
  expect(drawn.at(-1)).toEqual({ general: ["old"], launch: ["new"] });
  expect(drawn.filter((d) => d.general.includes("new"))).toEqual([]);
});

it("waits for a channels read begun after the message, not one already under way", async () => {
  panel.watchChannels();
  const told = events.listen.mock.calls.find(([name]) => name === "channels-changed")![1] as (e: { payload: string }) => void;
  // That read has its answer, from before the message, but hasn't come back.
  let back = () => {};
  const older = structuredClone({ channels, placed });
  app.call.mockImplementationOnce(() => new Promise((done) => { back = () => done(older); }));
  told({ payload: "p" });
  arrives("new", "c-launch");
  const showing = changed({ payload: "p" });
  await vi.advanceTimersByTimeAsync(0);
  back();
  await showing;
  expect(drawn.at(-1)).toEqual({ general: ["old"], launch: ["new"] });
  expect(drawn.filter((d) => d.general.includes("new"))).toEqual([]);
});

it("a message in General shows there, and is looked up once", async () => {
  arrives("new");
  await changed({ payload: "p" });
  expect(drawn.at(-1)).toEqual({ general: ["old", "new"], launch: [] });
  const before = reads();
  await changed({ payload: "p" });
  expect(reads()).toBe(before);
});

it("a message still shows, in General, while the channels can't be read", async () => {
  const answer = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a?: object) => {
    if (cmd === "channels_list") throw { kind: "failed", message: "locked" };
    return answer(cmd, a);
  });
  arrives("new", "c-launch");
  await changed({ payload: "p" });
  expect(drawn.at(-1)).toEqual({ general: ["old", "new"], launch: [] });
  // Read again with the next change, once it can be.
  app.call.mockImplementation(answer);
  await changed({ payload: "p" });
  expect(drawn.at(-1)).toEqual({ general: ["old"], launch: ["new"] });
});

/** A message to an Owner's own agent, as the thread keeps it. */
const toAgent = (id: string, author?: Author): ChatEvent => ({ type: "bot", id, at, alias: "finch", role: "me", from: "me", text: "@finch check the page", ...(author ? { author } : {}) });

for (const [whose, author] of [["the host's", undefined], ["an invited person's", { id: "sam", name: "Sam", role: "guest" }]] as const) {
  it(`${whose} message to an Owner's own agent, and what comes of it, show only in its channel`, async () => {
    // Looks for the older message, so that isn't what reads the channels again below.
    await changed({ payload: "p" });
    arrives("new", "c-launch", toAgent("new", author));
    await changed({ payload: "p" });
    thread = [...thread, { type: "bot", id: "new", at, alias: "finch", role: "bot", from: "finch (Dana's agent)", text: "It works." }];
    await changed({ payload: "p" });
    expect(drawn.at(-1)).toEqual({ general: ["old"], launch: ["new"] });
    expect(drawn.filter((d) => d.general.includes("new"))).toEqual([]);
  });

  it(`${whose} message to an Owner's own agent that a poll brings first shows only in its channel`, async () => {
    chat.startPolling();
    await vi.advanceTimersByTimeAsync(4000);
    arrives("new", "c-launch", toAgent("new", author));
    await vi.advanceTimersByTimeAsync(4000);
    expect(drawn.at(-1)).toEqual({ general: ["old"], launch: ["new"] });
    expect(drawn.filter((d) => d.general.includes("new"))).toEqual([]);
  });
}

it("a message to an Owner's own agent in General shows there, and is looked up once", async () => {
  arrives("new", undefined, toAgent("new"));
  await changed({ payload: "p" });
  expect(drawn.at(-1)).toEqual({ general: ["old", "new"], launch: [] });
  const before = reads();
  await changed({ payload: "p" });
  expect(reads()).toBe(before);
});
