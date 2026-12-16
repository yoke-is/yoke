// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(),
  state: { projects: [{ id: "p" }, { id: "q" }], loaded: true, setup: false, role: "host", mode: { kind: "view" }, view: "chat", notice: "" },
}));
vi.mock("./app", () => app);
vi.mock("./components/composer", () => ({ hasComposerDrafts: () => false }));
vi.mock("./components/memoryView", () => ({ memoryBlocksRestart: () => false }));
vi.mock("./voice/composer", () => ({ voiceBlocksRestart: () => false }));
vi.mock("./components/attachments", () => ({ messageFor: () => ({ sent: [] }) }));

beforeEach(() => { vi.resetModules(); vi.useFakeTimers(); app.call.mockReset(); app.render.mockClear(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it("allows update restart after a thread-level activity read recovers, including an empty delta", async () => {
  const { chat, startPolling } = await import("./chat");
  const { updateSafety } = await import("./updateSafety");
  const history = [
    { type: "sent" as const, id: "m", at: Date.now(), text: "work", to: "p", label: "AD" },
    { type: "reply" as const, id: "m", at: Date.now(), text: "done", file: "answer", seq: null, is_final: true },
  ];
  chat.threads.set("p", [history[0]]); chat.threads.set("q", []);
  let recovering = false, first = true;
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "chat_outbox") return { events: [], errors: [], cursor: 1, full: false };
    const answer = { events: first ? history : [], errors: recovering ? [] : [["p", "Reading local agent activity: offline"], ["m", "offline"]], agent_requests: [], cursor: 1, full: first };
    first = false; return answer;
  });
  startPolling();
  await vi.advanceTimersByTimeAsync(4000);
  expect(chat.pollError.has("p")).toBe(true);
  expect(chat.pollError.has("m")).toBe(true);
  expect(updateSafety().replying).toBe(true);
  // An outbox success cannot establish whether activity and replies are readable.
  await vi.advanceTimersByTimeAsync(11000);
  expect(chat.pollError.has("p")).toBe(true);
  recovering = true; app.render.mockClear();
  await vi.advanceTimersByTimeAsync(1000);
  expect(chat.pollError.size).toBe(0);
  expect(updateSafety().replying).toBe(false);
  expect(app.render).toHaveBeenCalledOnce();
  app.render.mockClear();
  await vi.advanceTimersByTimeAsync(4000);
  expect(app.render).not.toHaveBeenCalled();
});

it("clears only the checked project's thread-level error", async () => {
  const { chat, startPolling } = await import("./chat");
  chat.threads.set("p", []); chat.threads.set("q", []);
  chat.pollError.set("p", "activity read failed");
  chat.pollError.set("q", "other project still unreadable");
  app.call.mockImplementation(async (_cmd: string, args: { id: string }) => args.id === "q"
    ? new Promise(() => {})
    : { events: [], errors: [], agent_requests: [], cursor: 1, full: true });
  startPolling();
  await vi.advanceTimersByTimeAsync(4000);
  expect([...chat.pollError]).toEqual([["q", "other project still unreadable"]]);
});
