// A closable side panel on the right of a view: a title, an X at the top right, Escape to
// close, and an inner edge that resizes it by dragging (or with the arrow keys on it). The
// width the person picks is kept per panel name and window, and outlasts every render.
import { X } from "lucide";
import { button, h } from "../dom";
import { icon } from "./icons";

export const PANEL_MIN = 280;
export const PANEL_MAX = 900;

export interface SidePanelOptions {
  /** Names the remembered width, e.g. "memory". */
  name: string;
  /** What a screen reader calls the panel and its resize edge. */
  label: string;
  kicker?: string;
  title: string;
  onClose: () => void;
}

function windowLabel(): string {
  const w = window as { __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } } };
  return w.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "main";
}
const storageKey = (name: string) => `yoke.side-panel.${name}.${windowLabel()}`;

/** Widths picked this session, by panel name; null keeps the stylesheet's default. */
const widths = new Map<string, number | null>();

function savedWidth(name: string): number | null {
  if (widths.has(name)) return widths.get(name)!;
  let width: number | null = null;
  try {
    const saved = Number(localStorage.getItem(storageKey(name)));
    if (Number.isFinite(saved) && saved >= PANEL_MIN) width = Math.min(PANEL_MAX, saved);
  } catch { /* Storage can be unavailable in a private webview. */ }
  widths.set(name, width);
  return width;
}

/** A width within the panel's limits, leaving the view beside it at least a tenth of `available`. */
export function clampPanelWidth(px: number, available: number): number {
  const max = Math.min(PANEL_MAX, available > 0 ? available * 0.9 : PANEL_MAX);
  return Math.round(Math.min(max, Math.max(Math.min(PANEL_MIN, max), px)));
}

const closers = new WeakMap<HTMLElement, () => void>();
let listening = false;

/** Escape closes the newest open panel, unless something else already used the key or it was
 *  typed into a field outside the panel. */
function onKey(e: KeyboardEvent) {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  const panels = [...document.querySelectorAll<HTMLElement>(".side-panel")].filter((el) => closers.has(el));
  const panel = panels.at(-1);
  if (!panel) return;
  const t = e.target as HTMLElement | null;
  if (t?.closest?.("input, textarea, select, [contenteditable='true'], dialog") && !panel.contains(t)) return;
  e.preventDefault();
  closers.get(panel)!();
}

export function sidePanel(o: SidePanelOptions, ...content: (Node | null)[]): HTMLElement {
  if (!listening) document.addEventListener("keydown", onKey);
  listening = true;
  const close = button(icon(X, 16), o.onClose, "side-panel-close");
  close.setAttribute("aria-label", `Close ${o.label}`);
  close.title = "Close (Esc)";
  const edge = h("div", { class: "side-panel-resize", role: "separator", "aria-label": `Resize ${o.label}`, "aria-orientation": "vertical", "data-resize-handle": "", "aria-valuemin": String(PANEL_MIN), "aria-valuemax": String(PANEL_MAX), tabindex: "0" });
  const panel = h("aside", { class: "side-panel", "aria-label": o.label, "data-panel": o.name },
    edge,
    h("header", { class: "side-panel-head" },
      h("div", { class: "side-panel-titles" }, o.kicker ? h("span", { class: "side-panel-kicker" }, o.kicker) : null, h("h3", {}, o.title)),
      close),
    h("div", { class: "side-panel-body" }, ...content));
  closers.set(panel, o.onClose);
  const show = (width: number | null) => {
    if (width === null) panel.style.removeProperty("--side-panel-w");
    else panel.style.setProperty("--side-panel-w", `${width}px`);
    edge.setAttribute("aria-valuenow", String(Math.round(width ?? panel.getBoundingClientRect().width)));
  };
  show(savedWidth(o.name));
  const available = () => panel.parentElement?.getBoundingClientRect().width ?? 0;
  const current = () => widths.get(o.name) ?? panel.getBoundingClientRect().width;
  const apply = (px: number) => { const w = clampPanelWidth(px, available()); widths.set(o.name, w); show(w); };
  const save = () => { const w = widths.get(o.name); if (w != null) try { localStorage.setItem(storageKey(o.name), String(w)); } catch { /* Resizing still works without persistence. */ } };
  edge.addEventListener("pointerdown", (down) => {
    if (down.button !== 0) return;
    down.preventDefault(); down.stopPropagation();
    const start = down.clientX, initial = current();
    edge.setPointerCapture?.(down.pointerId);
    document.body.classList.add("resizing");
    const move = (e: PointerEvent) => apply(initial + start - e.clientX);
    const end = () => {
      window.removeEventListener("pointermove", move);
      for (const type of ["pointerup", "pointercancel", "blur"]) window.removeEventListener(type, end);
      document.body.classList.remove("resizing");
      save();
    };
    window.addEventListener("pointermove", move);
    for (const type of ["pointerup", "pointercancel", "blur"]) window.addEventListener(type, end);
  });
  edge.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowLeft" ? 16 : e.key === "ArrowRight" ? -16 : 0;
    if (!step) return;
    e.preventDefault(); e.stopPropagation();
    apply(current() + step); save();
  });
  return panel;
}

/** For tests. */
export function resetSidePanels() { widths.clear(); }
