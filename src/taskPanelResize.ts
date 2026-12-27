import { h } from "./dom";

const FALLBACK = 420;
function storageKey() {
  const label = (window as { __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } } }).__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "main";
  return `yoke.task-panel-width.${label}`;
}

const drags = new WeakMap<HTMLElement, () => void>();
export function stopTaskPanelResize(board: HTMLElement) { drags.get(board)?.(); }

/** Keep the preference in pixels; CSS caps it at the same 90% of the Board that drags allow.
 *  Until someone resizes, the panel keeps the stylesheet's half-window default. */
export function taskPanelResize(board: HTMLElement): HTMLElement {
  let width: number | null = null;
  try {
    const saved = Number(board.style.getPropertyValue("--task-panel-w").replace("px", "") || localStorage.getItem(storageKey()));
    if (Number.isFinite(saved) && saved >= 280) width = saved;
  } catch { /* Storage can be unavailable in a private webview. */ }
  const current = () => width ?? (edge.parentElement?.getBoundingClientRect().width || FALLBACK);
  const setWidth = (px: number | null) => {
    if (px === null) { board.style.removeProperty("--task-panel-w"); board.style.removeProperty("--task-panel-cap"); return; }
    board.style.setProperty("--task-panel-w", `${px}px`);
    board.style.setProperty("--task-panel-cap", "90%");
  };
  const maxWidth = () => { const available = board.getBoundingClientRect().width; return available > 0 ? available * .9 : window.innerWidth; };
  const apply = (px: number) => {
    const max = maxWidth();
    width = Math.round(Math.min(max, Math.max(Math.min(280, max), px)));
    setWidth(width);
    for (const handle of board.querySelectorAll(".task-panel-resize")) {
      handle.setAttribute("aria-valuenow", String(width));
      handle.setAttribute("aria-valuemax", String(Math.round(max)));
    }
    edge.setAttribute("aria-valuenow", String(width));
  };
  const save = () => { if (width !== null) try { localStorage.setItem(storageKey(), String(width)); } catch { /* Resizing still works without persistence. */ } };
  const edge = h("div", { class: "task-panel-resize", role: "separator", "aria-label": "Resize the task panel", "aria-orientation": "vertical", "data-resize-handle": "", "aria-valuemin": "280", "aria-valuemax": String(window.innerWidth), tabindex: "0" });
  setWidth(width);
  // Before the edge is in the drawer, current() can only guess; read the real widths on focus.
  // A window resize while the edge keeps focus isn't re-announced until the next focus or resize.
  const announce = () => {
    const shown = Math.round(edge.parentElement?.getBoundingClientRect().width || current());
    edge.setAttribute("aria-valuenow", String(shown));
    // The untouched default can be wider than a drag may reach on a narrow Board; keep the range valid.
    edge.setAttribute("aria-valuemax", String(Math.max(280, shown, Math.round(maxWidth()))));
  };
  announce();
  edge.addEventListener("focus", announce);
  edge.addEventListener("pointerdown", down => {
    if (down.button !== 0) return;
    stopTaskPanelResize(board);
    down.preventDefault(); down.stopPropagation();
    const start = down.clientX;
    const initial = Math.min(current(), board.getBoundingClientRect().width * .9 || current());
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
    const from = available > 0 ? Math.min(current(), available * .9) : current();
    event.preventDefault(); event.stopPropagation(); apply(from + step); save();
  });
  return edge;
}
