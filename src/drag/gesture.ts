// Drag to chat: press and drag anywhere in the window to draw a dotted box;
// on release, a chat popover opens about what the box covers. A press that
// moves no more than DRAG_PX is an ordinary click. Text fields and the
// composer keep their own text selection, and so does anything with ⌥ held
// (to copy a reply). Esc or a click outside cancels.
import "./drag.css";
import { selectedProject, state } from "../app";
import { CONTEXT_ATTR, readContext, type YokeContext } from "../context";
import { h } from "../dom";
import { openPopover, type Popover } from "./popover";
import { contextBlock, isDrag, mayStartDrag, pick, rectOf, type Point, type Rect } from "./selection";

/** Presses here are left alone: typing and selecting text, and the popover itself. */
const OWN_GESTURES = "input, textarea, select, [contenteditable=''], [contenteditable='true'], .vc, .yk-pop, .pane-handle";

/** What the box covers, read from the stamped elements (clipped to what's scrolled into view). */
export function collect(sel: Rect): YokeContext[] {
  const candidates: { rect: Rect; ctx: YokeContext }[] = [];
  for (const el of document.querySelectorAll(`[${CONTEXT_ATTR}]`)) {
    if (el.closest(".yk-pop")) continue;
    const ctx = readContext(el);
    if (ctx) candidates.push({ rect: visibleRect(el), ctx });
  }
  return pick(candidates, sel);
}

function visibleRect(el: Element): Rect {
  const b = el.getBoundingClientRect();
  const r: Rect = { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
  for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
    const s = getComputedStyle(a);
    if (s.overflowX === "visible" && s.overflowY === "visible") continue;
    const c = a.getBoundingClientRect();
    r.left = Math.max(r.left, c.left);
    r.top = Math.max(r.top, c.top);
    r.right = Math.min(r.right, c.right);
    r.bottom = Math.min(r.bottom, c.bottom);
  }
  return r;
}

function where(): string {
  const p = selectedProject();
  const screen = state.mode.kind === "settings" ? "Settings" : state.mode.kind === "add" ? "the Add project form" : `${state.view} view`;
  return p ? `Project “${p.name}”, ${screen}` : screen;
}

export function installDragToChat(): void {
  let start: Point | null = null;
  let box: HTMLElement | null = null;
  let popover: Popover | null = null;
  /** Esc ended a drag with the button still down: its release mustn't click. */
  let cancelled = false;

  const drawn = (r: Rect) => {
    box!.style.left = `${r.left}px`;
    box!.style.top = `${r.top}px`;
    box!.style.width = `${r.right - r.left}px`;
    box!.style.height = `${r.bottom - r.top}px`;
  };

  function endDrag() {
    start = null;
    document.documentElement.classList.remove("yk-dragging");
    box?.remove();
    box = null;
  }

  function dismiss() {
    void popover?.close();
  }

  // The click a drag ends in would land on whatever is under the pointer: swallow it.
  function swallowClick() {
    const stop = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("click", stop, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", stop, true), 0);
  }

  window.addEventListener(
    "pointerdown",
    (e) => {
      const target = e.target instanceof Element ? e.target : null;
      // A new press: an Esc-cancelled drag's release, if it never came here, is gone.
      cancelled = false;
      if (popover && !target?.closest(".yk-pop")) dismiss();
      if (!mayStartDrag(e) || !target || target.closest(OWN_GESTURES) || !selectedProject()) return;
      start = { x: e.clientX, y: e.clientY };
    },
    true,
  );

  window.addEventListener(
    "pointermove",
    (e) => {
      if (!start) return;
      const at = { x: e.clientX, y: e.clientY };
      if (!box) {
        // ⌥ pressed after the button, before the box shows: still a text selection.
        if (e.altKey) {
          start = null;
          return;
        }
        if (!isDrag(start, at)) return;
        box = h("div", { class: "yk-box", "aria-hidden": "true" });
        document.body.append(box);
        document.documentElement.classList.add("yk-dragging");
      }
      window.getSelection()?.removeAllRanges();
      drawn(rectOf(start, at));
    },
    true,
  );

  window.addEventListener(
    "pointerup",
    (e) => {
      if (cancelled) {
        cancelled = false;
        swallowClick();
        return;
      }
      if (!start) return;
      if (!box) {
        start = null;
        return;
      }
      const sel = rectOf(start, { x: e.clientX, y: e.clientY });
      const kept = box;
      box = null;
      endDrag();
      swallowClick();
      const p = selectedProject();
      if (!p) {
        kept.remove();
        return;
      }
      kept.classList.add("held");
      document.body.append(kept);
      const pop = openPopover(p, sel, contextBlock(collect(sel), where()), () => {
        kept.remove();
        if (popover === pop) popover = null;
      });
      popover = pop;
    },
    true,
  );

  window.addEventListener(
    "pointercancel",
    () => {
      cancelled = false;
      endDrag();
    },
    true,
  );
  // A pressed image or link would start the browser's own drag instead.
  window.addEventListener("dragstart", (e) => {
    if (start) e.preventDefault();
  }, true);
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape") return;
      if (box) {
        endDrag();
        cancelled = true;
      } else if (popover) {
        e.preventDefault();
        dismiss();
      }
    },
    true,
  );
}
