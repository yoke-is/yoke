// The sidebar and the agents panel resize by dragging their inner edge (or with the arrow keys
// on it). Widths live in CSS variables on the root, so they outlast every render, and are saved
// for this window.
import { h } from "../dom";

export type Pane = "side" | "panel";
export const LIMITS: Record<Pane, [number, number]> = { side: [180, 420], panel: [200, 520] };
const DEFAULTS: Record<Pane, number> = { side: 232, panel: 264 };

function windowLabel(): string {
  const w = window as { __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } } };
  return w.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "main";
}
const key = () => `yoke.panes.${windowLabel()}`;

export function clampWidth(pane: Pane, px: number): number {
  const [lo, hi] = LIMITS[pane];
  return Math.round(Math.min(hi, Math.max(lo, px)));
}

const widths: Record<Pane, number> = { ...DEFAULTS };

/** Read this window's saved widths and apply them. */
export function loadPanes() {
  let saved: Partial<Record<Pane, number>> = {};
  try {
    saved = JSON.parse(localStorage.getItem(key()) ?? "{}");
  } catch {
    // A damaged entry: the defaults.
  }
  for (const p of ["side", "panel"] as Pane[]) setWidth(p, Number(saved[p]) || DEFAULTS[p]);
}

function setWidth(pane: Pane, px: number) {
  widths[pane] = clampWidth(pane, px);
  document.documentElement.style.setProperty(`--${pane}-w`, `${widths[pane]}px`);
}

const save = () => localStorage.setItem(key(), JSON.stringify(widths));

/** The drag handle on a pane's inner edge. The sidebar grows to the right, the panel to the left. */
export function paneHandle(pane: Pane): HTMLElement {
  const label = pane === "side" ? "Resize the sidebar" : "Resize the agents panel";
  const el = h("div", { class: `pane-handle for-${pane}`, role: "separator", "aria-orientation": "vertical", "aria-label": label, title: label, tabindex: "0" });
  const dir = pane === "side" ? 1 : -1;
  // A narrow window shows a pane narrower than its saved width; resizing starts from what is shown.
  const shown = () => Math.round(el.parentElement?.querySelector(`:scope > .${pane}`)?.getBoundingClientRect().width || widths[pane]);
  el.addEventListener("pointerdown", (down) => {
    if (down.button !== 0) return;
    down.preventDefault();
    const [x0, w0] = [down.clientX, shown()];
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
    setWidth(pane, shown() + dir * step);
    save();
  });
  return el;
}
