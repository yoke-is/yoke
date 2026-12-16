// Drag to chat: press on empty space (the arrow cursor) and drag to draw a
// dotted box; on release, a chat popover opens about what the box covers. A
// press that moves no more than DRAG_PX is an ordinary click. A press on text
// (the I-beam) selects text, and one on something draggable (a board card, a
// pane edge: the grab hand) drags it. Text selection copies locally and offers
// an explicit Ask action. Esc or a click outside cancels.
import "./drag.css";
import { selectedProject, state } from "../app";
import { CONTEXT_ATTR, readContext, type YokeContext } from "../context";
import { h } from "../dom";
import { openPopover, type Popover } from "./popover";
import { installTextSelection } from "./textSelection";
import { guestHere, isGuestIn } from "../role";
import { contextBlock, intersects, isDrag, mayStartDrag, pick, pressOnText, rectOf, selectionFor, startsAsk, textUnder, type Point, type Rect } from "./selection";

/** In a mixed window, only panes showing the joined project can supply its context. */
function inAskScope(el: Element | null, project: string | null): boolean {
  return state.role !== "host" || !isGuestIn(project) || (state.mode.kind === "view" &&
    el?.closest<HTMLElement>("[data-ask-project]")?.dataset.askProject === project);
}

/** What the box covers, read from the stamped elements (clipped to what's scrolled into view). */
export function collect(sel: Rect): YokeContext[] {
  const candidates: { rect: Rect; ctx: YokeContext }[] = [];
  for (const el of document.querySelectorAll(`[${CONTEXT_ATTR}]`)) {
    if (el.closest(".yk-pop, .yk-copy") || !inAskScope(el, state.selected)) continue;
    const ctx = readContext(el);
    if (!ctx || (ctx.kind === "project" && ctx.id !== state.selected && guestHere())) continue;
    candidates.push({ rect: visibleRect(el), ctx });
  }
  return pick(candidates, sel);
}

/**
 * Visible text under the box, for a box that covers no described element. A text node
 * counts whole when any of its lines meets the box (the prompt is clipped to MAX_TEXT).
 */
function visibleText(sel: Rect): string {
  const runs: { text: string; rects: Rect[] }[] = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  // Each parent's visible box, or null when it is hidden or nowhere near the selection.
  const clips = new Map<Element, Rect | null>();
  const clipOf = (parent: Element): Rect | null => {
    if (clips.has(parent)) return clips.get(parent)!;
    const hidden = parent.closest(".yk-pop, .yk-copy, .yk-box, .rail, [hidden]") || getComputedStyle(parent).visibility === "hidden";
    const r = hidden ? null : visibleRect(parent);
    const c = r && intersects(r, sel) ? r : null;
    clips.set(parent, c);
    return c;
  };
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const parent = n.parentElement;
    if (!parent || !inAskScope(parent, state.selected) || !n.textContent?.trim()) continue;
    const c = clipOf(parent);
    if (!c) continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    const rects = [...range.getClientRects()].map((b) => ({ left: Math.max(b.left, c.left), top: Math.max(b.top, c.top), right: Math.min(b.right, c.right), bottom: Math.min(b.bottom, c.bottom) }));
    runs.push({ text: n.textContent, rects });
  }
  return textUnder(runs, sel);
}

/** Tell the user the box held nothing to ask about, where they drew it, then clear it. */
function nothingHere(box: HTMLElement) {
  box.classList.add("empty");
  box.removeAttribute("aria-hidden");
  const note = h("span", { class: "yk-box-note", role: "status" });
  box.append(note);
  // A live region is read out when its text changes, not when it arrives with it.
  setTimeout(() => (note.textContent = "Nothing here to ask about"), 0);
  setTimeout(() => box.remove(), 1600);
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
  let start: (Point & { project: string }) | null = null;
  let box: HTMLElement | null = null;
  let popover: Popover | null = null;
  /** Esc ended a drag with the button still down: its release mustn't click. */
  let cancelled = false;

  installTextSelection((text, rect, origin) => {
    const project = selectedProject();
    if (!project || !inAskScope(origin, project.id)) return null;
    const block = contextBlock([{ kind: "region", text }], where());
    return () => {
      if (selectedProject()?.id !== project.id || !inAskScope(origin, project.id)) return;
      dismiss();
      const pop = openPopover(project, rect, block, () => {
        if (popover === pop) popover = null;
      });
      popover = pop;
    };
  });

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
      const project = selectedProject();
      if (!mayStartDrag(e) || !target || !project || !inAskScope(target, project.id)) return;
      // xterm selects on its own surface, including cells with no DOM text node.
      if (target.closest(".term-host, .yk-copy") || pressOnText(target, e.clientX, e.clientY)) return;
      if (!startsAsk(target, e.altKey)) return;
      start = { x: e.clientX, y: e.clientY, project: project.id };
    },
    true,
  );

  window.addEventListener(
    "pointermove",
    (e) => {
      if (!start) return;
      const at = { x: e.clientX, y: e.clientY };
      if (!box) {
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
      const project = start.project;
      const kept = box;
      box = null;
      endDrag();
      swallowClick();
      const p = selectedProject();
      if (!p || p.id !== project) {
        kept.remove();
        return;
      }
      document.body.append(kept);
      const items = collect(sel);
      const picked = selectionFor(items, items.length ? "" : visibleText(sel));
      if (!picked.length) return nothingHere(kept);
      const pop = openPopover(p, sel, contextBlock(picked, where()), () => {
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
      // From the press on, before a box shows as well as after: the release then does nothing.
      if (start) {
        e.preventDefault();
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
