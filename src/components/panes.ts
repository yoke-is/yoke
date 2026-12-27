// The sidebar and the agents panel resize by dragging their inner edge (or with the arrow keys
// on it). Widths live in CSS variables on the root, so they outlast every render, and are saved
// for this window.
import { h } from "../dom";
import { PANEL_MIN } from "./sidePanel";

export type Pane = "side" | "panel";
export const LIMITS: Record<Pane, [number, number]> = { side: [180, 420], panel: [200, 520] };
const DEFAULTS: Record<Pane, number> = { side: 232, panel: 264 };
/** Room the chat keeps between the panes when the window is too small for both at full width. */
const READABLE_MAIN = 360;
/** Room the view keeps beside a side panel nobody widened (`--panel-room` in styles.css). */
const BESIDE_PANEL = 320;
/** The narrowest a pane gets in a small window. */
const PANE_FLOOR = 160;

function windowLabel(): string {
  const w = window as { __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } } };
  return w.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "main";
}
const key = () => `yoke.panes.${windowLabel()}`;

/** A pane width within its limits; `lo` drops to PANE_FLOOR for widths a small window allowed. */
export function clampWidth(pane: Pane, px: number, lo = LIMITS[pane][0]): number {
  return Math.round(Math.min(LIMITS[pane][1], Math.max(lo, px)));
}

/** The widths the person chose; a small window shows them narrower without changing them. */
const widths: Record<Pane, number> = { ...DEFAULTS };
const shown: Record<Pane, number> = { ...DEFAULTS };

/** The width of the sidebar folded to its icons. */
export const RAIL = 56;
/** Whether the person folded the sidebar to its icons; it keeps its width for when it opens. */
let collapsed = false;

/** Whether the person folded the agents panel away; the chat's bar then has a button to open it. */
let panelCollapsed = false;

/** Whether the agents panel is on screen; without it the sidebar has the spare width to itself. */
let panelShown = true;
/** Whether a side panel (an agent, a person, …) is in its place. */
let sideOpen = false;
/** The pane the person resized last keeps its width; the other gives way first. Until then the sidebar gives way. */
let lead: Pane = "panel";

/** Narrow the panes, each no further than PANE_FLOOR, until the chat between them has READABLE_MAIN. */
function fit() {
  const spare = window.innerWidth - (sideOpen ? BESIDE_PANEL + PANEL_MIN : READABLE_MAIN);
  const floor = (p: Pane) => Math.min(widths[p], PANE_FLOOR);
  if (collapsed) {
    shown.panel = panelShown ? Math.max(floor("panel"), Math.min(widths.panel, spare - RAIL)) : widths.panel;
  } else if (!panelShown) {
    shown.side = Math.max(floor("side"), Math.min(widths.side, spare));
    shown.panel = widths.panel;
  } else {
    const other: Pane = lead === "side" ? "panel" : "side";
    shown[lead] = Math.max(floor(lead), Math.min(widths[lead], spare - floor(other)));
    shown[other] = Math.max(floor(other), Math.min(widths[other], spare - shown[lead]));
  }
  for (const p of ["side", "panel"] as Pane[]) document.documentElement.style.setProperty(`--${p}-w`, `${p === "side" && collapsed ? RAIL : shown[p]}px`);
}

/** Whether the sidebar shows only its icons. */
export const sideCollapsed = () => collapsed;

/** Fold the sidebar to its icons or open it again, and remember that for this window. */
export function setSideCollapsed(on: boolean) {
  collapsed = on;
  save();
  fit();
}

/** Whether the agents panel is folded away. */
export const agentsPanelCollapsed = () => panelCollapsed;

/** Fold the agents panel away or open it again, and remember that for this window. */
export function setAgentsPanelCollapsed(on: boolean) {
  panelCollapsed = on;
  save();
}

/** Tell the panes whether this render shows the agents panel, or a side panel in its place. */
export function showPanel(on: boolean, side = false) {
  if (on === panelShown && side === sideOpen) return;
  panelShown = on;
  sideOpen = side;
  fit();
}
let listening = false;

/** Read this window's saved widths and apply them. */
export function loadPanes() {
  let saved: Partial<Record<Pane, number>> & { collapsed?: boolean; panelCollapsed?: boolean } = {};
  try {
    saved = JSON.parse(localStorage.getItem(key()) ?? "{}");
  } catch {
    // A damaged entry: the defaults.
  }
  // A width saved in a small window may be below the usual minimum, down to PANE_FLOOR.
  for (const p of ["side", "panel"] as Pane[]) widths[p] = clampWidth(p, Number(saved[p]) || DEFAULTS[p], PANE_FLOOR);
  collapsed = saved.collapsed === true;
  panelCollapsed = saved.panelCollapsed === true;
  lead = "panel";
  fit();
  if (!listening) window.addEventListener("resize", fit);
  listening = true;
}

/** A resize starts from the width on screen, so in a small window what the person sees is what is saved. */
function setWidth(pane: Pane, px: number) {
  // A pane a small window already shows below its usual minimum can go down to PANE_FLOOR, so making it smaller never widens it.
  const want = clampWidth(pane, px, shown[pane] < LIMITS[pane][0] ? PANE_FLOOR : LIMITS[pane][0]);
  // Nothing would change on screen: keep the saved width.
  if (want === shown[pane]) return;
  const was = { width: widths[pane], shown: shown[pane], lead };
  widths[pane] = want;
  lead = pane;
  fit();
  if (sideOpen && shown[pane] === was.shown) {
    // No room for it beside the side panel: the width chosen without one stays.
    widths[pane] = was.width;
    lead = was.lead;
    fit();
  } else widths[pane] = shown[pane];
}

const save = () => localStorage.setItem(key(), JSON.stringify({ ...widths, ...(collapsed ? { collapsed } : {}), ...(panelCollapsed ? { panelCollapsed } : {}) }));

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
