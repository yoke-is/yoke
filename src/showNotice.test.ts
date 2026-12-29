// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

vi.mock("./components/toast", async (actual) => {
  const real = await actual<typeof import("./components/toast")>();
  return { ...real, toast: vi.fn(real.toast) };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("./chat", () => ({ loadThreads: vi.fn(), ensureBeadIds: vi.fn() }));
vi.mock("./components/team", () => ({ noteLatest: vi.fn() }));
const { onRender, showNotice, state } = await import("./app");
const { chatNotice } = await import("./components/status");
const toast = vi.mocked((await import("./components/toast")).toast);

const news = ["A line", { silent: false, lines: true, plain: true }];
const plain = ["A line", { silent: false, lines: false, plain: false }];
// The chat's own status is read out even under a panel, so the toast is only seen.
const seenNews = ["A line", { silent: true, lines: true, plain: true }];
const seen = ["A line", { silent: true, lines: false, plain: false }];
it.each([
  ["the chat", '<main class="chat"><div class="notice"><div role="status"></div></div></main>', [], []],
  ["the Board", '<main class="board"><p class="notice"></p></main>', [], []],
  ["the chat beside the agents", '<main class="chat"><div class="notice"><div role="status"></div></div></main><aside class="panel" data-left="700"></aside>', [], []],
  ["the chat behind another pane", '<main class="chat" inert><div class="notice"><div role="status"></div></div></main>', plain, news],
  ["the chat under an open thread", '<main class="chat"><div class="notice"><div role="status"></div></div></main><aside class="side-panel thread-panel" data-left="500"></aside>', seen, seenNews],
  ["the chat under an open task", '<main class="chat"><div class="notice"><div role="status"></div></div></main><div class="task-panel" data-left="0"><aside class="drawer" data-left="500"></aside></div>', seen, seenNews],
  ["the chat beside a narrow task", '<main class="chat"><div class="notice"><div role="status"></div></div></main><div class="task-panel" data-left="0"><aside class="drawer" data-left="700"></aside></div>', [], []],
  ["the chat under a wide panel", '<main class="chat"><div class="notice"><div role="status"></div></div></main><aside class="side-panel" data-left="500"></aside>', seen, seenNews],
  ["the chat under a live view", '<main class="chat"><div class="notice"><div role="status"></div></div></main><section class="live-view" data-left="500"></section>', seen, seenNews],
  ["the Board under a wide panel", '<main class="board"><p class="notice"></p></main><aside class="side-panel" data-left="500"></aside>', plain, news],
  ["the chat beside a panel", '<main class="chat"><div class="notice"><div role="status"></div></div></main><aside class="side-panel" data-left="700"></aside>', [], []],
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

it.each([
  ["under an open thread", false, "chat-notice-words"],
  ["behind another pane", true, "toast"],
])("a screen reader is given the words once with the chat %s", (_, inert, from) => {
  document.body.innerHTML = '<div class="window"><main class="chat"></main><aside class="side-panel thread-panel"></aside></div>';
  const main = document.querySelector("main")!;
  main.inert = inert;
  main.append(chatNotice());
  onRender(() => void chatNotice());
  main.firstElementChild!.getBoundingClientRect = () => new DOMRect(100, 0, 550, 40);
  document.querySelector(".thread-panel")!.getBoundingClientRect = () => new DOMRect(500, 0, 400, 800);
  showNotice("Said once");
  expect(document.querySelector(".toast")?.textContent).toBe("Said once");
  const read = [...document.querySelectorAll('[role="status"]')].filter((e) => e.textContent === "Said once" && !e.closest('[inert], [aria-hidden="true"]'));
  expect(read.map((e) => e.className)).toEqual([from]);
});
