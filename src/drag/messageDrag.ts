// Dragging a chat message by its grip onto a Board column, which makes it a task there. The chat and
// the Board are never on screen together, so holding the message over the Build tab opens the Board.
import { setView, state } from "../app";
import { dropMessageTask } from "../board";
import type { Column } from "../boardLogic";
import { h } from "../dom";
import { icon } from "../components/icons";
import type { MessageTask } from "../messageTask";
import { GripVertical } from "lucide";
import { isDrag } from "./selection";
import "./messageDrag.css";

/** How long a message is held over the Build tab before the Board opens. */
export const OPEN_BOARD_MS = 500;

/** The handle a message is dragged by. The keyboard's way is "Make a task" in the message's menu. */
export function messageGrip(project: string, task: () => MessageTask): HTMLElement {
  // `data-drag` keeps drag-to-ask off it.
  const grip = h("span", { class: "message-grip", "data-drag": "", "aria-hidden": "true", title: "Drag onto the Board to make a task" }, icon(GripVertical, 14));
  grip.addEventListener("pointerdown", (e) => press(e, project, task));
  // A press that starts a text selection would drag that instead.
  grip.addEventListener("mousedown", (e) => e.preventDefault());
  return grip;
}

function press(down: PointerEvent, project: string, read: () => MessageTask) {
  if (down.button !== 0 || down.altKey || down.metaKey || down.ctrlKey) return;
  const start = { x: down.clientX, y: down.clientY };
  const page = document.documentElement;
  let ghost: HTMLElement | null = null;
  let task: MessageTask | null = null;
  let opening: number | undefined;
  const under = (e: PointerEvent, what: string) => (e.target instanceof Element ? e.target.closest<HTMLElement>(what) : null);
  const move = (e: PointerEvent) => {
    if (!ghost) {
      if (!isDrag(start, { x: e.clientX, y: e.clientY })) return;
      task = read();
      ghost = h("div", { class: "card card-ghost message-ghost" }, h("p", { class: "t" }, task.title));
      document.body.append(ghost);
      page.classList.add("yk-card-drag", "yk-message-drag");
    }
    ghost.style.transform = `translate(${e.clientX + 4}px, ${e.clientY + 4}px)`;
    if (!under(e, "[data-opens-board]")) {
      window.clearTimeout(opening);
      opening = undefined;
    } else if (opening === undefined && state.view !== "board") opening = window.setTimeout(() => setView("board"), OPEN_BOARD_MS);
  };
  const end = () => {
    window.clearTimeout(opening);
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", end, true);
    window.removeEventListener("blur", end);
    window.removeEventListener("keydown", key, true);
    ghost?.remove();
    page.classList.remove("yk-card-drag", "yk-message-drag");
  };
  const up = (e: PointerEvent) => {
    end();
    if (!task) return;
    // The click this drag ends in would open what is under it.
    const stop = (c: Event) => c.stopPropagation();
    window.addEventListener("click", stop, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", stop, true), 0);
    const to = under(e, ".board-view .lane")?.dataset.column as Column | undefined;
    if (to && state.selected === project) dropMessageTask(project, task, to);
  };
  const key = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !ghost) return;
    e.preventDefault();
    e.stopPropagation();
    end();
  };
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", end, true);
  window.addEventListener("blur", end);
  window.addEventListener("keydown", key, true);
}
