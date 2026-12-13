// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { openBead, stopBoard } from "./board";
import { hostBoard, hostDrawer, hostTask } from "./boardTestFixtures";

afterEach(() => { stopBoard(); document.body.replaceChildren(); });
const escape = (at: EventTarget, options: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...options });
  at.dispatchEvent(event);
  return event;
};
async function open() {
  const board = hostBoard();
  await vi.waitFor(() => expect(board.el.querySelector(".card")).not.toBeNull());
  await openBead(hostTask.id);
  expect(hostDrawer(board.el)).not.toBeNull();
  return board;
}
it.each(["page", "comment", "outside field"])("closes task details with Escape from the %s", async (where) => {
  const { el } = await open();
  const outside = document.createElement("textarea");
  document.body.append(outside);
  const target = where === "comment" ? el.querySelector<HTMLTextAreaElement>('[name="comment"]')! : where === "outside field" ? outside : document.body;
  if (target === document.body) (document.activeElement as HTMLElement)?.blur();
  else target.focus();
  expect(document.activeElement).toBe(target);
  escape(target);
  await vi.waitFor(() => expect(hostDrawer(el)).toBeNull());
});
it("lets a priority menu and a title edit handle Escape before closing the task", async () => {
  const { el, writes } = await open();
  el.querySelector<HTMLElement>(".drawer .prio")!.click();
  expect(el.querySelector(".prio-menu")).not.toBeNull();
  escape(document.body);
  expect(el.querySelector(".prio-menu")).toBeNull();
  expect(hostDrawer(el)).not.toBeNull();
  const title = el.querySelector<HTMLTextAreaElement>('[name="title"]')!;
  title.focus(); title.value = "Uncommitted edit";
  escape(title);
  expect(title.value).toBe(hostTask.title);
  expect(hostDrawer(el)).not.toBeNull();
  expect(writes).toEqual([]);
  escape(document.body);
  await vi.waitFor(() => expect(hostDrawer(el)).toBeNull());
});
it("ignores handled, repeated and composing Escape, and removes its listener on stop", async () => {
  const { el } = await open();
  const field = el.querySelector<HTMLTextAreaElement>('[name="comment"]')!;
  const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  handled.preventDefault(); field.dispatchEvent(handled);
  escape(field, { repeat: true });
  escape(field, { isComposing: true });
  escape(field, { keyCode: 229 });
  await new Promise((r) => setTimeout(r, 0));
  expect(hostDrawer(el)).not.toBeNull();
  const modal = document.createElement("div");
  modal.setAttribute("aria-modal", "true"); document.body.append(modal);
  escape(field); await new Promise((r) => setTimeout(r, 0));
  expect(hostDrawer(el)).not.toBeNull();
  modal.remove();
  stopBoard();
  expect(escape(document.body).defaultPrevented).toBe(false);
  expect(hostDrawer(el)).not.toBeNull();
});
it.each(["prompt", "page"])("cancels a blocked-reason prompt from the %s before closing task details", async (where) => {
  const { el, writes } = await open();
  const ptr = (type: string, x: number) => new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 10 });
  el.querySelector<HTMLElement>(`[data-bead="${hostTask.id}"]`)!.dispatchEvent(ptr("pointerdown", 0));
  const lane = el.querySelector<HTMLElement>('[data-column="blocked"]')!;
  lane.dispatchEvent(ptr("pointermove", 40)); lane.dispatchEvent(ptr("pointerup", 40));
  const prompt = el.querySelector<HTMLFormElement>(".board-prompt")!;
  expect(prompt).not.toBeNull();
  escape(where === "prompt" ? prompt.querySelector("input")! : document.body);
  await new Promise((r) => setTimeout(r, 0));
  expect(el.querySelector(".board-prompt")).toBeNull();
  expect(hostDrawer(el)).not.toBeNull();
  expect(writes).toEqual([]);
});
