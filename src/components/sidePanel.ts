// A closable side panel on the right of a view: a title, an X at the top right, Escape to
// close, and an inner edge that resizes it by dragging (or with the arrow keys on it). The
// width the person picks is kept per panel name and window, and outlasts every render.
import { X } from "lucide";
import { button, h } from "../dom";
import { icon, type Icon } from "./icons";

export const PANEL_MIN = 280;
/** How much of the view a panel dragged as wide as it goes leaves showing, as the terminal panel
 *  leaves of the chat; styles.css and memory.css cap the panel with the same number, so a saved
 *  width can't cover more in a smaller window either. */
export const VIEW_MIN = 64;

export interface SidePanelOptions {
  /** Names the remembered width, e.g. "memory". */
  name: string;
  /** What a screen reader calls the panel and its resize edge. */
  label: string;
  kicker?: string;
  /** Drawn before the title. */
  icon?: Icon;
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
    if (Number.isFinite(saved) && saved >= PANEL_MIN) width = saved;
  } catch { /* Storage can be unavailable in a private webview. */ }
  widths.set(name, width);
  return width;
}

/** A width of at least PANEL_MIN, leaving `VIEW_MIN` of `available`, the width the panel shares
 *  with the view beside it; in a space too narrow for both, they split it. */
export function clampPanelWidth(px: number, available: number): number {
  const max = available > 0 ? Math.max(available - VIEW_MIN, available / 2) : window.innerWidth;
  return Math.round(Math.min(max, Math.max(Math.min(PANEL_MIN, max), px)));
}

const closers = new WeakMap<HTMLElement, () => void>();

/** Lets the app's Escape handler close `panel`, a right-hand panel not built by `sidePanel`. */
export function closesOnEscape(panel: HTMLElement, onClose: () => void): void {
  panel.setAttribute("data-closes-on-escape", "");
  closers.set(panel, onClose);
}

/** Close the newest open side panel; false when none is open. The app's one Escape handler
 *  (shortcuts.ts) calls this after dialogs, menus and fields have had the key. */
export function closeSidePanel(): boolean {
  const panel = [...document.querySelectorAll<HTMLElement>("[data-closes-on-escape]")].filter((el) => !el.closest("[inert]") && closers.has(el)).at(-1);
  if (!panel) return false;
  closers.get(panel)!();
  return true;
}

/** The panel named `name` on screen now: a render can replace it while its edge is dragged. */
const live = (name: string, fallback: HTMLElement) =>
  document.querySelector<HTMLElement>(`.side-panel[data-panel="${CSS.escape(name)}"]`) ?? fallback;

export function sidePanel(o: SidePanelOptions, ...content: (Node | null)[]): HTMLElement {
  const close = button(icon(X, 16), o.onClose, "side-panel-close");
  close.setAttribute("aria-label", `Close ${o.label}`);
  close.title = "Close (Esc)";
  const edge = h("div", { class: "side-panel-resize", role: "separator", "aria-label": `Resize ${o.label}`, "aria-orientation": "vertical", "data-resize-handle": "", "aria-valuemin": String(PANEL_MIN), "aria-valuemax": String(window.innerWidth), tabindex: "0" });
  const panel = h("aside", { class: "side-panel", "aria-label": o.label, "data-panel": o.name },
    edge,
    h("header", { class: "side-panel-head" },
      o.icon ? icon(o.icon, 18) : null,
      h("div", { class: "side-panel-titles" }, o.kicker ? h("span", { class: "side-panel-kicker" }, o.kicker) : null, h("h3", {}, o.title)),
      close),
    h("div", { class: "side-panel-body" }, ...content));
  closesOnEscape(panel, o.onClose);
  const show = (width: number | null, el = panel) => {
    if (width === null) el.style.removeProperty("--side-panel-w");
    else el.style.setProperty("--side-panel-w", `${width}px`);
    el.querySelector(".side-panel-resize")?.setAttribute("aria-valuenow", String(Math.round(width ?? el.getBoundingClientRect().width)));
    range(el);
  };
  // The space the panel shares with the view to its left (the main view, or Memory's map): not
  // its parent, which for the chat log is the whole window, sidebar included. Measured from edge to
  // edge, since a wide panel lies over part of the view.
  const available = () => {
    const el = live(o.name, panel);
    const view = el.parentElement?.querySelector(":scope > main") ?? el.previousElementSibling;
    if (!view) return el.parentElement?.getBoundingClientRect().width ?? 0;
    return el.getBoundingClientRect().right - view.getBoundingClientRect().left;
  };
  // The edge's range is what the cap allows beside this view, which only a panel on screen can
  // measure: set it whenever the panel is resized or its edge is focused, and once it's shown.
  const range = (el: HTMLElement) => {
    if (!el.isConnected) return;
    const max = clampPanelWidth(Number.POSITIVE_INFINITY, available());
    const sep = el.querySelector(".side-panel-resize");
    sep?.setAttribute("aria-valuemax", String(max));
    sep?.setAttribute("aria-valuemin", String(Math.min(PANEL_MIN, max)));
    // A saved width the stylesheet caps renders narrower than it says; report what's on screen.
    sep?.setAttribute("aria-valuenow", String(Math.round(el.getBoundingClientRect().width)));
  };
  show(savedWidth(o.name));
  requestAnimationFrame(() => range(live(o.name, panel)));
  edge.addEventListener("focus", () => range(live(o.name, panel)));
  // The width on screen: a picked one can be wider than this window draws.
  const current = () => live(o.name, panel).getBoundingClientRect().width;
  const apply = (px: number) => { const w = clampPanelWidth(px, available()); widths.set(o.name, w); show(w, live(o.name, panel)); };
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
