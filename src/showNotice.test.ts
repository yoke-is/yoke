// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("./components/toast", () => ({ toast }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("./chat", () => ({ loadThreads: vi.fn(), ensureBeadIds: vi.fn() }));
vi.mock("./components/team", () => ({ noteLatest: vi.fn() }));
const { showNotice, state } = await import("./app");

const news = ["A line", { lines: true, plain: true }];
const plain = ["A line", { lines: false, plain: false }];
it.each([
  ["the chat", '<main class="chat"><div class="notice"></div></main>', [], []],
  ["the Board", '<main class="board"><p class="notice"></p></main>', [], []],
  ["the chat beside the agents", '<main class="chat"><div class="notice"></div></main><aside class="panel" data-left="700"></aside>', [], []],
  ["the chat behind another pane", '<main class="chat" inert><div class="notice"></div></main>', plain, news],
  ["the chat under an open thread", '<main class="chat"><div class="notice"></div></main><aside class="side-panel thread-panel" data-left="500"></aside>', plain, news],
  ["the chat under an open task", '<main class="chat"><div class="notice"></div></main><div class="task-panel" data-left="0"><aside class="drawer" data-left="500"></aside></div>', plain, news],
  ["the chat beside a narrow task", '<main class="chat"><div class="notice"></div></main><div class="task-panel" data-left="0"><aside class="drawer" data-left="700"></aside></div>', [], []],
  ["the chat under a wide panel", '<main class="chat"><div class="notice"></div></main><aside class="side-panel" data-left="500"></aside>', plain, news],
  ["the chat under a live view", '<main class="chat"><div class="notice"></div></main><section class="live-view" data-left="500"></section>', plain, news],
  ["the chat beside a panel", '<main class="chat"><div class="notice"></div></main><aside class="side-panel" data-left="700"></aside>', [], []],
  // Nothing but task news is said on a page with no line for it.
  ["a page with no line", '<main class="empty web-later"></main>', [], news],
] as const)("on %s, a toast says what the page doesn't show", (_, page, said, saidNews) => {
  document.body.innerHTML = `<div class="window">${page}</div>`;
  document.querySelector("main")!.inert = page.includes(" inert>");
  for (const line of document.querySelectorAll(".notice")) line.getBoundingClientRect = () => new DOMRect(100, 0, 550, 40);
  for (const over of document.querySelectorAll<HTMLElement>("[data-left]")) over.getBoundingClientRect = () => new DOMRect(Number(over.dataset.left), 0, 400, 800);
  for (const [lines, toasted] of [[false, said], [true, saidNews]] as const) {
    toast.mockClear();
    showNotice("A line", lines);
    expect(state.notice).toBe("A line");
    expect(toast.mock.calls).toEqual(toasted.length ? [toasted] : []);
  }
});
