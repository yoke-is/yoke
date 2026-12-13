import { h } from "./dom";

const DEFAULT = 420;
function storageKey() {
  const label = (window as { __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } } }).__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "main";
  return `yoke.task-panel-width.${label}`;
}

const drags = new WeakMap<HTMLElement, () => void>();
export function stopTaskPanelResize(board: HTMLElement) { drags.get(board)?.(); }

/** Keep the preference in pixels; CSS constrains it to the available Board on small windows. */
export function taskPanelResize(board: HTMLElement): HTMLElement {
  let width = DEFAULT;
  try {
    const saved = Number(board.style.getPropertyValue("--task-panel-w").replace("px", "") || localStorage.getItem(storageKey()));
    if (Number.isFinite(saved) && saved >= 280) width = Math.min(900, saved);
  } catch { /* Storage can be unavailable in a private webview. */ }
  const apply = (px: number) => {
    const available = board.getBoundingClientRect().width;
    const max = Math.min(900, available > 0 ? available * .9 : 900);
    width = Math.round(Math.min(max, Math.max(Math.min(280, max), px)));
    board.style.setProperty("--task-panel-w", `${width}px`);
    for (const handle of board.querySelectorAll(".task-panel-resize")) {
      handle.setAttribute("aria-valuenow", String(width));
      handle.setAttribute("aria-valuemax", String(Math.round(max)));
    }
    edge.setAttribute("aria-valuenow", String(width));
  };
  const save = () => { try { localStorage.setItem(storageKey(), String(width)); } catch { /* Resizing still works without persistence. */ } };
  const edge = h("div", { class: "task-panel-resize", role: "separator", "aria-label": "Resize the task panel", "aria-orientation": "vertical", "data-resize-handle": "", "aria-valuemin": "280", "aria-valuemax": "900", tabindex: "0" });
  board.style.setProperty("--task-panel-w", `${width}px`);
  edge.setAttribute("aria-valuenow", String(width));
  edge.addEventListener("pointerdown", down => {
    if (down.button !== 0) return;
    stopTaskPanelResize(board);
    down.preventDefault(); down.stopPropagation();
    const start = down.clientX;
    const initial = Math.min(width, board.getBoundingClientRect().width * .9 || width);
    edge.setPointerCapture?.(down.pointerId);
    document.body.classList.add("resizing");
    const move = (event: PointerEvent) => apply(initial + start - event.clientX);
    const end = () => {
      window.removeEventListener("pointermove", move);
      for (const type of ["pointerup", "pointercancel", "blur"]) window.removeEventListener(type, end);
      document.body.classList.remove("resizing"); drags.delete(board); save();
    };
    drags.set(board, end);
    window.addEventListener("pointermove", move);
    for (const type of ["pointerup", "pointercancel", "blur"]) window.addEventListener(type, end);
  });
  edge.addEventListener("keydown", event => {
    const step = event.key === "ArrowLeft" ? 16 : event.key === "ArrowRight" ? -16 : 0;
    if (!step) return;
    const available = board.getBoundingClientRect().width;
    if (available > 0) width = Math.min(width, available * .9);
    event.preventDefault(); event.stopPropagation(); apply(width + step); save();
  });
  return edge;
}
