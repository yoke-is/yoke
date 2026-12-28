// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { seenAll, unreadIn } from "./inboxLogic";
import { HOST, type ChatEvent } from "./thread";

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
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

const at = Date.now();
const sent = (id: string): ChatEvent => ({ type: "sent", id, at, text: `work ${id}`, to: "p", label: "AD" });
const note = (n: number): ChatEvent => ({ type: "bot", id: "m", at: at + n, alias: "help", role: "note", from: "Help", text: `note ${n}` });
/** Each answer parsed afresh, as the backend's are: equal lines, never the same objects. */
const fresh = (events: ChatEvent[]) => structuredClone(events);

it("an unchanged full poll doesn't redraw, and one whose last line changes at the same length does", async () => {
  const { chat, startPolling } = await import("./chat");
  // The screen already shows both notes: only the saved copy can change.
  chat.threads.set("p", [sent("m"), note(1), note(2)]);
  let answer = [sent("m"), note(1)];
  app.call.mockImplementation(async (cmd: string) => cmd === "chat_poll"
    ? { events: fresh(answer), errors: [], agent_requests: [], cursor: 1, full: true }
    : { events: [], errors: [], cursor: 1, full: false });
  startPolling();

  await vi.advanceTimersByTimeAsync(4000);
  expect(app.render).toHaveBeenCalledOnce();

  app.render.mockClear();
  await vi.advanceTimersByTimeAsync(4000);
  expect(app.render).not.toHaveBeenCalled();

  answer = [sent("m"), note(2)];
  await vi.advanceTimersByTimeAsync(4000);
  expect(app.render).toHaveBeenCalledOnce();
});

it("a reply saved before the host's sent line but polled after it still counts as new", async () => {
  const { chat, savedThread, startPolling } = await import("./chat");
  const reply: ChatEvent = { type: "reply", id: "m1", at: at + 1, text: "done", file: "answer", seq: null, is_final: true };
  chat.threads.set("p", [sent("m1")]);
  let answer: { events: ChatEvent[]; cursor: number; full: boolean } = { events: [sent("m1")], cursor: 1, full: true };
  app.call.mockImplementation(async (cmd: string) => cmd === "chat_poll"
    ? { ...answer, events: fresh(answer.events), errors: [], agent_requests: [] }
    : { events: [], errors: [], cursor: answer.cursor, full: false });
  startPolling();
  await vi.advanceTimersByTimeAsync(4000);

  // The host sends m2 and reads the thread as the inbox sees it; the agent's reply to m1 was
  // saved just before m2, but no poll has read it yet.
  chat.threads.set("p", [...chat.threads.get("p")!, sent("m2")]);
  const cursor = seenAll(savedThread("p")!);
  expect(unreadIn(savedThread("p")!, cursor, HOST, "chat")).toBe(0);
  answer = { events: [reply, sent("m2")], cursor: 3, full: false };
  await vi.advanceTimersByTimeAsync(4000);

  expect(savedThread("p")!.map((e) => e.type)).toEqual(["sent", "reply", "sent"]);
  expect(unreadIn(savedThread("p")!, cursor, HOST, "chat")).toBe(1);
  // What's newly read after that leaves the reply read, the host's own line never counted.
  expect(unreadIn(savedThread("p")!, seenAll(savedThread("p")!), HOST, "chat")).toBe(0);
});
