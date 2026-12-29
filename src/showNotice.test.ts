// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { holdWhileSelecting, installPressHold } from "./pressHold";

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

/** The chat with a thread open, whose left edge is at `left`; the notice ends at 650. */
function chatUnderThread(left: number, inert = false) {
  document.body.innerHTML = '<div class="window"><main class="chat"></main><aside class="side-panel thread-panel"></aside></div>';
  const main = document.querySelector("main")!;
  main.inert = inert;
  main.append(chatNotice());
  onRender(() => void chatNotice());
  main.firstElementChild!.getBoundingClientRect = () => new DOMRect(100, 0, 550, 40);
  document.querySelector(".thread-panel")!.getBoundingClientRect = () => new DOMRect(left, 0, 400, 800);
}
/** The elements a screen reader is given `words` from. */
const readFrom = (words: string) => [...document.querySelectorAll('[role="status"]')].filter((e) => e.textContent === words && !e.closest('[inert], [aria-hidden="true"]')).map((e) => e.className);

it.each([
  ["under an open thread", false, "chat-notice-words"],
  ["behind another pane", true, "toast"],
])("a screen reader is given the words once with the chat %s", (_, inert, from) => {
  chatUnderThread(500, inert);
  showNotice("Said once");
  expect(document.querySelector(".toast")?.textContent).toBe("Said once");
  expect(readFrom("Said once")).toEqual([from]);
});

it.each([
  ["covered", 500, 1],
  ["not covered", 700, 0],
])("while text is being selected, a notice waits for its redraw: %s", async (_, left, toasts) => {
  state.notice = null;
  chatUnderThread(left);
  installPressHold(document);
  toast.mockClear();
  holdWhileSelecting();
  showNotice("After the press");
  expect(toast).not.toHaveBeenCalled();
  document.dispatchEvent(new Event("pointerup"));
  await vi.waitFor(() => expect(readFrom("After the press")).toEqual(["chat-notice-words"]));
  expect(toast).toHaveBeenCalledTimes(toasts);
});

it.each([["covered", 500], ["not covered", 700]])("task news is said at once while text is being selected, whatever notice follows it: %s", async (_, left) => {
  state.notice = null;
  chatUnderThread(left);
  installPressHold(document);
  holdWhileSelecting();
  showNotice("Done: a task", true);
  expect(readFrom("Done: a task")).toEqual(["toast toast-lines"]);
  showNotice("Retired finch.");
  expect(readFrom("Done: a task")).toEqual(["toast toast-lines"]);
  document.dispatchEvent(new Event("pointerup"));
  await vi.waitFor(() => expect(readFrom("Retired finch.")).toEqual(["chat-notice-words"]));
});

it("a notice held by a press isn't said over task news that came after it", async () => {
  state.notice = null;
  chatUnderThread(500);
  installPressHold(document);
  holdWhileSelecting();
  showNotice("Retired finch.");
  showNotice("Done: a task", true);
  document.dispatchEvent(new Event("pointerup"));
  await vi.waitFor(() => expect(document.querySelector(".chat-notice-words")?.textContent).toBe("Done: a task"));
  expect(document.querySelector(".toast")?.textContent).toBe("Done: a task");
});
