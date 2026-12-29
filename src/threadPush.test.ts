// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatEvent, Polled } from "./thread";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(), state: { projects: [{ id: "p" }], role: "host", mode: { kind: "view" }, view: "chat", joined: null } }));
const heard = vi.hoisted(() => new Map<string, (e: { payload: string }) => void>());
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: async (name: string, f: (e: { payload: string }) => void) => (heard.set(name, f), () => {}) }));

const post = (id: string): ChatEvent => ({ type: "posted", id, at: 1, file: `${id}.md`, text: id });
const file: ChatEvent[] = [];
/** The core's answer to a read of the file from `since`: here the cursor is an index into it. */
const read = (since?: number): Polled => ({ events: file.slice(since ?? 0), errors: [], cursor: file.length, full: since === undefined });
const commands = () => app.call.mock.calls.map(([cmd]) => cmd as string);
const shown = (chat: { threads: Map<string, ChatEvent[]> }) => chat.threads.get("p")?.map((e) => e.id);

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  heard.clear();
  file.length = 0;
  app.call.mockReset();
  app.render.mockReset();
  app.call.mockImplementation(async (cmd: string, args: { since?: number }) => {
    if (cmd === "chat_history" || cmd === "chat_poll") return read(args.since);
    throw { message: cmd };
  });
});
afterEach(() => void vi.useRealTimers());

/** The window with `p`'s thread loaded, and what the core says when a line is saved. */
async function opened() {
  const chatModule = await import("./chat");
  file.push(post("old"));
  await chatModule.loadThreads([{ id: "p" }] as never);
  chatModule.watchThreads();
  app.call.mockClear();
  app.render.mockClear();
  return { ...chatModule, saved: () => heard.get("thread-changed")!({ payload: "p" }) };
}

it("shows a saved line at once, reading only what is new and asking no swarm", async () => {
  const { chat, saved } = await opened();
  file.push(post("reply"));
  saved();
  await vi.advanceTimersByTimeAsync(0);
  expect(shown(chat)).toEqual(["old", "reply"]);
  expect(app.call).toHaveBeenCalledWith("chat_history", { id: "p", cursor: true, since: 1 });
  expect(commands()).not.toContain("chat_poll");
  expect(app.render).toHaveBeenCalledWith(expect.objectContaining({ project: "p", saved: true }));
});

it("shows it by the poll when no word comes", async () => {
  const { chat, startPolling } = await opened();
  app.call.mockImplementation(async (cmd: string, args: { since?: number }) => {
    if (cmd === "chat_poll" || cmd === "chat_outbox") return read(args.since);
    throw { message: cmd };
  });
  startPolling();
  file.push(post("reply"));
  expect(shown(chat)).toEqual(["old"]);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(shown(chat)).toEqual(["old", "reply"]);
});

it("reads once more for lines saved during a read, not once for each", async () => {
  const { chat, saved } = await opened();
  const answers: (() => void)[] = [];
  app.call.mockImplementation((cmd: string, args: { since?: number }) => {
    if (cmd !== "chat_history") return Promise.reject({ message: cmd });
    const now = read(args.since);
    return new Promise((done) => answers.push(() => done(now)));
  });
  file.push(post("a"));
  saved();
  for (const id of ["b", "c", "d"]) {
    file.push(post(id));
    saved();
  }
  expect(answers).toHaveLength(1);
  answers[0]();
  await vi.advanceTimersByTimeAsync(0);
  expect(shown(chat)).toEqual(["old", "a"]);
  expect(answers).toHaveLength(2);
  answers[1]();
  await vi.advanceTimersByTimeAsync(0);
  expect(shown(chat)).toEqual(["old", "a", "b", "c", "d"]);
  expect(answers).toHaveLength(2);
});

it("shows a line once when a poll that ran meanwhile brings it too", async () => {
  const { chat, saved, startPolling } = await opened();
  let answer = () => {};
  app.call.mockImplementation((cmd: string, args: { since?: number }) => {
    if (cmd === "chat_history") return Promise.resolve(read(args.since));
    if (cmd !== "chat_outbox") return Promise.reject({ message: cmd });
    return new Promise((done) => (answer = () => done(read(args.since))));
  });
  startPolling();
  await vi.advanceTimersByTimeAsync(15_000);
  file.push(post("reply"));
  saved();
  await vi.advanceTimersByTimeAsync(0);
  expect(shown(chat)).toEqual(["old", "reply"]);
  answer();
  await vi.advanceTimersByTimeAsync(0);
  expect(shown(chat)).toEqual(["old", "reply"]);
});

it("shows a line saved while the thread was first being read", async () => {
  const { chat, loadThreads, watchThreads } = await import("./chat");
  watchThreads();
  let answer = () => {};
  app.call.mockImplementationOnce(() => {
    const now = read();
    return new Promise((done) => (answer = () => done(now)));
  });
  const loading = loadThreads([{ id: "p" }] as never);
  file.push(post("early"));
  heard.get("thread-changed")!({ payload: "p" });
  answer();
  await loading;
  await vi.advanceTimersByTimeAsync(0);
  expect(shown(chat)).toEqual(["early"]);
});

it("reads the tasks at most once in 4 seconds however many lines come", async () => {
  const { saved } = await opened();
  const reads = () => commands().filter((c) => c === "bead_ids" || c === "beads_list").length;
  file.push(post("a"));
  saved();
  await vi.advanceTimersByTimeAsync(0);
  const one = reads();
  expect(one).toBeGreaterThan(0);
  for (const id of ["b", "c", "d"]) {
    file.push(post(id));
    saved();
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(reads()).toBe(one);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(reads()).toBe(one * 2);
});

it("puts a message of the host's that comes before its send answers in the channel it was said in", async () => {
  const { chat, saved } = await opened();
  const placed = vi.spyOn(await import("./components/channelsPanel"), "placeSent");
  chat.sending.set("p", [{ id: "mine", at: 1, text: "hi", context: undefined, channel: "design" }]);
  file.push({ type: "sent", id: "mine", at: 1, text: "hi", to: "p", label: "Concierge" });
  saved();
  await vi.advanceTimersByTimeAsync(0);
  expect(shown(chat)).toEqual(["old", "mine"]);
  expect(placed.mock.calls).toEqual([["p", "mine", "design"]]);
});

it("holds back only what the running read of the tasks can't settle, however busy the thread", async () => {
  const { chat, saved } = await opened();
  const lists: (() => void)[] = [];
  app.call.mockImplementation((cmd: string, args: { since?: number }) => {
    if (cmd === "chat_history") return Promise.resolve(read(args.since));
    if (cmd === "beads_list") return new Promise((done) => lists.push(() => done({ version: "1", beads: [] })));
    return Promise.reject({ message: cmd });
  });
  const reply = async (id: string, n: number) => {
    file.push({ type: "reply", id, at: n, file: `${id}.${n}.md`, seq: n, is_final: false, text: "Working on it." });
    saved();
    await vi.advanceTimersByTimeAsync(0);
  };
  const unsettled = () => [...(chat.beadsUnread.get("p")?.keys() ?? [])];
  await reply("m1", 1);
  await reply("m2", 1);
  expect(unsettled()).toEqual(["m1", "m2"]);
  lists[0]();
  await vi.advanceTimersByTimeAsync(0);
  // m1's reply came before that read began; m2's came while it ran.
  expect(unsettled()).toEqual(["m2"]);
  await vi.advanceTimersByTimeAsync(4_000);
  await reply("m2", 2);
  lists[1]();
  await vi.advanceTimersByTimeAsync(0);
  // Read again for a message: only its newest reply counts.
  expect(unsettled()).toEqual(["m2"]);
  await vi.advanceTimersByTimeAsync(4_000);
  lists[2]();
  await vi.advanceTimersByTimeAsync(0);
  expect(unsettled()).toEqual([]);
  expect(chat.beadReadPending.has("p")).toBe(false);
});

it("takes in how handoffs stand from each read of the thread, and a reply as it is written", async () => {
  let stage = "sent";
  const line = () => [{ id: "m1", stage, to: "sous", ask: false }];
  app.call.mockImplementation(async (cmd: string, args: { since?: number }) => {
    if (cmd === "chat_history" || cmd === "chat_poll") return { ...read(args.since), handoffs: line() };
    throw { message: cmd };
  });
  file.push({ type: "sent", id: "m1", at: Date.now(), text: "Why is it slow?", to: "p", label: "Dragon" } as ChatEvent);
  const { saved, startPolling } = await opened();
  const { handoffOf, beingWritten } = await import("./frontLine");
  const stands = () => handoffOf("p", "m1")?.stage;
  expect(stands()).toBe("sent");
  stage = "picked_up";
  saved();
  await vi.advanceTimersByTimeAsync(0);
  expect(stands()).toBe("picked_up");
  expect(app.render).toHaveBeenCalledWith(expect.objectContaining({ project: "p", saved: true }));
  app.render.mockClear();
  const writes = (text: string) => heard.get("front-line-text")!({ payload: { thread: "p", id: "m1", text } as never });
  writes("Passing");
  expect(app.render.mock.calls).toEqual([[expect.objectContaining({ project: "p", saved: true })]]);
  // The same words again change nothing.
  writes("Passing");
  expect(app.render).toHaveBeenCalledTimes(1);
  expect(beingWritten({ id: "m1", answered: false, replies: [] })).toBe("Passing");
  stage = "findings_in";
  startPolling();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(stands()).toBe("findings_in");
});
