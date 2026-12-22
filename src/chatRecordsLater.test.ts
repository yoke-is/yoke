// @vitest-environment happy-dom
// At launch a thread's agents' records come without their words, which follow once the messages are
// there (`fillWords` in src/chat.ts). Whatever happens meanwhile must stand.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(),
  state: { projects: [{ id: "p" }], loaded: true, setup: false, role: "host", mode: { kind: "view" }, view: "chat", notice: "" },
}));
vi.mock("./app", () => app);
vi.mock("./components/composer", () => ({ hasComposerDrafts: () => false }));
vi.mock("./components/memoryView", () => ({ memoryBlocksRestart: () => false }));
vi.mock("./voice/composer", () => ({ voiceBlocksRestart: () => false }));
vi.mock("./components/attachments", () => ({ messageFor: () => ({ sent: [] }) }));

beforeEach(() => { vi.resetModules(); vi.useFakeTimers(); app.call.mockReset(); app.render.mockClear(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const who = (name: string) => ({ name, project: "p" });
const record = (id: string, text = "") => ({ type: "agent_chat" as const, id, at: 1, from: who("wren"), to: who("AD"), activity: "report" as const, is_final: true, text });
const said = { type: "sent" as const, id: "m", at: 1, text: "Hello", to: "p", label: "AD" };
const whole = [record("r1", "One"), said, record("r2", "Two"), record("r3", "Three")];

type Part = { texts: [string, string][]; next: number | null };
/** The chat after launch, each ask for the records' words left open in `asks` until answered. */
async function launched(hidden = false) {
  const chat = await import("./chat");
  const { unreadIn, seenAll } = await import("./inboxLogic");
  const { HOST } = await import("./thread");
  const asks: { args: unknown; answer: (p: Part) => void; fail: (e: unknown) => void }[] = [];
  const sinces: unknown[] = [];
  let polled: unknown[] = [];
  app.call.mockImplementation((cmd: string, a: { since?: number }) => {
    if (cmd === "chat_history") return Promise.resolve({ events: [record("r1"), said, record("r2"), record("r3")], errors: [], cursor: 40, full: true, later: [0, 2, 3] });
    if (cmd === "chat_record_texts") return new Promise((answer, fail) => asks.push({ args: a, answer: answer as (p: Part) => void, fail }));
    if (cmd !== "chat_outbox") return Promise.resolve(null);
    sinces.push(a.since);
    const events = typeof a.since === "number" ? polled.splice(0) : [...whole, ...polled];
    return Promise.resolve({ events, errors: [], cursor: 40 + events.length, full: typeof a.since !== "number" });
  });
  await chat.loadThreads([{ id: "p" } as never]);
  chat.startPolling();
  // Nothing asks for the rest until a frame has shown the messages.
  let frame: FrameRequestCallback = () => {};
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => ((frame = f), 1));
  await vi.advanceTimersByTimeAsync(900);
  expect(asks).toEqual([]);
  if (!hidden) frame(0);
  await vi.advanceTimersByTimeAsync(hidden ? 600 : 0);
  expect(asks).toHaveLength(1);
  return {
    asks, sinces, chat,
    thread: () => chat.chat.threads.get("p")!,
    texts: () => chat.chat.threads.get("p")!.map((e) => ("text" in e ? e.text : "")),
    unread: () => unreadIn(chat.chat.threads.get("p")!, seenAll([whole[0]]), HOST, "agents"),
    poll: async (...events: unknown[]) => { polled = events; await vi.advanceTimersByTimeAsync(15_000); },
  };
}

it("shows the messages first, counts every record, and puts all the words in at once", async () => {
  const { asks, texts, thread, unread, chat } = await launched();
  expect(texts()).toEqual(["", "Hello", "", ""]);
  expect(unread()).toBe(2);
  expect(asks.map((a) => a.args)).toEqual([{ id: "p", from: 0, until: 40 }]);
  const message = thread()[1];
  app.render.mockClear();
  asks[0].answer({ texts: [["r1", "One"], ["r2", "Two"]], next: 25 });
  await vi.advanceTimersByTimeAsync(0);
  // Half of them: nothing is drawn for that.
  expect(texts()).toEqual(["", "Hello", "", ""]);
  expect(app.render).not.toHaveBeenCalled();
  expect(asks[1].args).toEqual({ id: "p", from: 25, until: 40 });
  asks[1].answer({ texts: [["r3", "Three"]], next: null });
  await vi.advanceTimersByTimeAsync(0);
  expect(thread()).toEqual(whole);
  // The message is the one on screen already, not a copy to read and draw afresh.
  expect(thread()[1]).toBe(message);
  expect(chat.savedThread("p")).toEqual(whole);
  expect(app.render).toHaveBeenCalledTimes(1);
  expect(unread()).toBe(2);
});

it("keeps what arrives while the words are on their way, and polls on from the same place", async () => {
  const { asks, thread, poll, sinces } = await launched();
  const answer = { ...said, id: "n", text: "New" };
  await poll(answer);
  expect(thread().map((e) => e.id)).toEqual(["r1", "m", "r2", "r3", "n"]);
  asks[0].answer({ texts: [["r1", "One"], ["r2", "Two"], ["r3", "Three"]], next: null });
  await vi.advanceTimersByTimeAsync(0);
  expect(thread()).toEqual([...whole, answer]);
  const later = record("r4", "Four");
  await poll(later);
  expect(thread()).toEqual([...whole, answer, later]);
  expect(sinces).toEqual([40, 41]);
});

it.each([
  ["the read fails", (a: { fail: (e: unknown) => void }) => a.fail({ message: "gone" })],
  ["another record answers", (a: { answer: (p: Part) => void }) => a.answer({ texts: [["r1", "One"], ["r3", "Three"], ["r2", "Two"]], next: null })],
  ["some never come", (a: { answer: (p: Part) => void }) => a.answer({ texts: [["r1", "One"]], next: null })],
])("reads the whole thread again when %s", async (_, end) => {
  const { asks, thread, poll, sinces } = await launched();
  end(asks[0]);
  await vi.advanceTimersByTimeAsync(0);
  app.render.mockClear();
  await poll();
  // The log said "Loading…" until now.
  expect(app.render).toHaveBeenCalled();
  expect(sinces).toEqual([undefined]);
  expect(thread()).toEqual(whole);
});

it("still gets the words while the window is hidden and draws no frames", async () => {
  const { asks, texts } = await launched(true);
  asks[0].answer({ texts: [["r1", "One"], ["r2", "Two"], ["r3", "Three"]], next: null });
  await vi.advanceTimersByTimeAsync(0);
  expect(texts()).toEqual(["One", "Hello", "Two", "Three"]);
});
