// The sidebar and the agents panel resize by dragging their inner edge (or with the arrow keys
// on it). Widths live in CSS variables on the root, so they outlast every render, and are saved
// for this window.
import { h } from "../dom";

export type Pane = "side" | "panel";
export const LIMITS: Record<Pane, [number, number]> = { side: [180, 420], panel: [200, 520] };
const DEFAULTS: Record<Pane, number> = { side: 232, panel: 264 };
/** Room the chat keeps between the panes when the window is too small for both at full width. */
const READABLE_MAIN = 360;
/** The narrowest a pane gets in a small window. */
const PANE_FLOOR = 160;

function windowLabel(): string {
  const w = window as { __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } } };
  return w.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "main";
}
const key = () => `yoke.panes.${windowLabel()}`;

export function clampWidth(pane: Pane, px: number): number {
  const [lo, hi] = LIMITS[pane];
  return Math.round(Math.min(hi, Math.max(lo, px)));
}

/** The widths the person chose; a small window shows them narrower without changing them. */
const widths: Record<Pane, number> = { ...DEFAULTS };
const shown: Record<Pane, number> = { ...DEFAULTS };

/** The sidebar gives up width first (its rows are short), then the agents panel, until the chat between them has READABLE_MAIN. */
function fit() {
  const spare = window.innerWidth - READABLE_MAIN;
  shown.side = Math.max(Math.min(widths.side, PANE_FLOOR), Math.min(widths.side, spare - widths.panel));
  shown.panel = Math.max(Math.min(widths.panel, PANE_FLOOR), Math.min(widths.panel, spare - shown.side));
  for (const p of ["side", "panel"] as Pane[]) document.documentElement.style.setProperty(`--${p}-w`, `${shown[p]}px`);
}
let fitting = false;

/** Read this window's saved widths and apply them. */
export function loadPanes() {
  let saved: Partial<Record<Pane, number>> = {};
  try {
    saved = JSON.parse(localStorage.getItem(key()) ?? "{}");
  } catch {
    // A damaged entry: the defaults.
  }
  for (const p of ["side", "panel"] as Pane[]) widths[p] = clampWidth(p, Number(saved[p]) || DEFAULTS[p]);
  fit();
  if (!fitting) window.addEventListener("resize", fit);
  fitting = true;
}

function setWidth(pane: Pane, px: number) {
  widths[pane] = clampWidth(pane, px);
  fit();
}

const save = () => localStorage.setItem(key(), JSON.stringify(widths));

/** The drag handle on a pane's inner edge. The sidebar grows to the right, the panel to the left. */
export function paneHandle(pane: Pane): HTMLElement {
  const label = pane === "side" ? "Resize the sidebar" : "Resize the agents panel";
  const el = h("div", { class: `pane-handle for-${pane}`, role: "separator", "aria-orientation": "vertical", "aria-label": label, title: label, tabindex: "0" });
  const dir = pane === "side" ? 1 : -1;
  el.addEventListener("pointerdown", (down) => {
    if (down.button !== 0) return;
    down.preventDefault();
    const [x0, w0] = [down.clientX, shown[pane]];
    document.body.classList.add("resizing");
    // Captured, so a release outside the window still arrives. Listened for on the window, not
    // the handle: a render mid-drag replaces the handle.
    el.setPointerCapture?.(down.pointerId);
    const move = (e: PointerEvent) => setWidth(pane, w0 + dir * (e.clientX - x0));
    const ends = ["pointerup", "pointercancel", "blur"] as const;
    const up = () => {
      window.removeEventListener("pointermove", move);
      for (const t of ends) window.removeEventListener(t, up);
      document.body.classList.remove("resizing");
      save();
    };
    window.addEventListener("pointermove", move);
    for (const t of ends) window.addEventListener(t, up);
  });
  el.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 16 : e.key === "ArrowLeft" ? -16 : 0;
    if (!step) return;
    e.preventDefault();
    setWidth(pane, shown[pane] + dir * step);
    save();
  });
  return el;
}
