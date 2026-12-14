// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { openBead, stopBoard } from "./board";
import { hostBoard, hostDrawer, hostTask } from "./boardTestFixtures";
import { closeSidePanel } from "./components/sidePanel";

afterEach(() => {
  stopBoard();
  document.body.replaceChildren();
});

// The app's one Escape handler (shortcuts.ts) closes the newest side panel through closeSidePanel,
// wherever focus is; task details must be one of those panels.
it("closes task details through the app's Escape handler, with focus anywhere", async () => {
  const board = hostBoard();
  document.body.append(board.el);
  await vi.waitFor(() => expect(board.el.querySelector(".card")).not.toBeNull());
  await openBead(hostTask.id);
  expect(hostDrawer(board.el)).not.toBeNull();
  (document.activeElement as HTMLElement | null)?.blur();
  expect(closeSidePanel()).toBe(true);
  await vi.waitFor(() => expect(hostDrawer(board.el)).toBeNull());
  expect(closeSidePanel()).toBe(false);
});

const escape = (at: EventTarget) => {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  at.dispatchEvent(event);
  return event;
};

// A handled Escape is marked, so the app's handler leaves task details open behind it.
it("claims the Escape that closes a priority menu or cancels a blocked-reason prompt", async () => {
  const board = hostBoard();
  const { el } = board;
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead(hostTask.id);
  el.querySelector<HTMLElement>(".card .prio")!.click();
  const menu = el.querySelector<HTMLElement>(".prio-menu")!;
  expect(menu).not.toBeNull();
  expect(escape(menu).defaultPrevented).toBe(true);
  expect(el.querySelector(".prio-menu")).toBeNull();

  const ptr = (type: string, x: number) => new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 10 });
  el.querySelector<HTMLElement>(`[data-bead="${hostTask.id}"]`)!.dispatchEvent(ptr("pointerdown", 0));
  const lane = el.querySelector<HTMLElement>('[data-column="blocked"]')!;
  lane.dispatchEvent(ptr("pointermove", 40));
  lane.dispatchEvent(ptr("pointerup", 40));
  const prompt = el.querySelector<HTMLFormElement>(".board-prompt")!;
  expect(prompt).not.toBeNull();
  expect(escape(prompt.querySelector("input")!).defaultPrevented).toBe(true);
  expect(el.querySelector(".board-prompt")).toBeNull();
  expect(hostDrawer(el)).not.toBeNull();
  expect(board.writes).toEqual([]);
});
