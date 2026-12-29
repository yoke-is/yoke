// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("./components/toast", () => ({ toast }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("./chat", () => ({ loadThreads: vi.fn(), ensureBeadIds: vi.fn() }));
vi.mock("./components/team", () => ({ noteLatest: vi.fn() }));
const { showNotice, state } = await import("./app");

afterEach(() => vi.restoreAllMocks());

it.each([
  // The chat and the Board draw the line themselves.
  ["view", "chat", false, [], []],
  ["view", "board", false, [], []],
  // Behind another pane in a narrow window it can't be read there.
  ["view", "chat", true, ["A line", { lines: false, plain: false }], ["A line", { lines: true, plain: true }]],
  ["view", "board", true, ["A line", { lines: false, plain: false }], ["A line", { lines: true, plain: true }]],
  // No other page has the line, and task news is told on every page.
  ["view", "library", false, [], ["A line", { lines: true, plain: true }]],
  ["settings", "chat", false, [], ["A line", { lines: true, plain: true }]],
] as const)("on %s/%s, covered: %s, a toast says what the page can't", (mode, view, inert, plain, news) => {
  vi.spyOn(document, "querySelector").mockReturnValue(Object.assign(document.createElement("main"), { inert }));
  Object.assign(state, { mode: { kind: mode }, view });
  for (const [lines, said] of [[false, plain], [true, news]] as const) {
    toast.mockClear();
    showNotice("A line", lines);
    expect(state.notice).toBe("A line");
    expect(toast.mock.calls).toEqual(said.length ? [said] : []);
  }
});
