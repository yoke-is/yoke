// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { Project } from "./logic";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(), state: { role: "host", mode: { kind: "view" }, view: "chat", selected: "p", projects: [] as unknown[], status: new Map() } }));
vi.mock("./app", () => app);

const p = { id: "p", name: "Garden", folder: "/g", kitchen: { host: "local", name: "g" } } as unknown as Project;
let said: string;
let ideas: () => Promise<unknown>;
const reads = () => app.call.mock.calls.filter(([cmd]) => cmd === "ideas_list").length;
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  vi.resetModules();
  app.state.projects = [p];
  ideas = async () => [{ id: "g-i1", title: "Grow figs" }];
  app.call.mockReset().mockImplementation(async (cmd: string) =>
    cmd === "chat_history" ? [{ type: "sent", id: "m1", at: 1, text: said, to: "p", label: "Concierge" }] : cmd === "ideas_list" ? ideas() : cmd === "beads_list" ? [] : null);
});

it("reads the project's ideas once its chat names one, and keeps them apart from its tasks", async () => {
  said = "re: idea-i1 in pots?";
  const { chat, loadThreads, namedIds } = await import("./chat");
  await loadThreads([p]);
  await settle();
  expect([...chat.ideas.get("p")!]).toEqual([["g-i1", "Grow figs"]]);
  expect(namedIds("p")).toEqual(new Set(["g-i1"]));
  expect(chat.beadIds.get("p")).toEqual(new Set());
  chat.threads.delete("p");
  await loadThreads([p]);
  await settle();
  expect(reads()).toBe(1);
});

it("reads nothing for a chat that names none, and once for words that only look like one", async () => {
  said = "re: task-7k2 done yet?";
  const { chat, loadThreads } = await import("./chat");
  await loadThreads([p]);
  await settle();
  expect(reads()).toBe(0);
  said = "our idea-list is long";
  for (let n = 0; n < 2; n++) {
    chat.threads.delete("p");
    await loadThreads([p]);
    await settle();
  }
  expect(reads()).toBe(1);
});

it("tries again, while the chat is on screen, after a read that failed", async () => {
  said = "re: idea-i1 in pots?";
  vi.useFakeTimers();
  try {
    const { chat, loadThreads, startPolling } = await import("./chat");
    ideas = async () => { throw { kind: "refused", message: "bd is busy" }; };
    await loadThreads([p]);
    startPolling();
    expect([reads(), chat.ideas.has("p")]).toEqual([1, false]);
    ideas = async () => [{ id: "g-i1", title: "Grow figs" }];
    await vi.advanceTimersByTimeAsync(20_000);
    expect(chat.ideas.get("p")?.size).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});
