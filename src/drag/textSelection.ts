// Native selections stay highlighted. Copying is local; asking is a separate, explicit action.
import { Check, Reply } from "lucide";
import { icon } from "../components/icons";
import { h } from "../dom";
import { isDrag, isResizeHandle, mayStartDrag, pressOnText, type Point, type Rect } from "./selection";

const sources = new WeakMap<Element, () => string>();

/** Canvas-backed text, such as xterm, supplies its own selection instead of a DOM Range. */
export function registerTextSelection(host: HTMLElement, read: () => string): void {
  host.dataset.textSelection = "";
  sources.set(host, read);
}

/** Resolve an endpoint again when a message or task panel is rebuilt with the same identity. */
function keepPoint(node: Node, offset: number): () => { node: Node; offset: number } | null {
  const element = node instanceof Element ? node : node.parentElement;
  const scope = element?.closest("[data-msg], .drawer");
  const message = scope?.getAttribute("data-msg");
  const task = scope?.matches(".drawer") ? scope.querySelector(".drawer-head .chip")?.textContent : null;
  const path: number[] = [];
  for (let child = node; scope && child !== scope; child = child.parentNode!) {
    if (!child.parentNode) break;
    path.unshift([...child.parentNode.childNodes].indexOf(child as ChildNode));
  }
  let current = node;
  return () => {
    if (current.isConnected) return { node: current, offset };
    const replacement = message !== null && message !== undefined ? document.querySelector(`[data-msg="${CSS.escape(message)}"]`)
      : task ? [...document.querySelectorAll(".drawer")].find((el) => el.querySelector(".drawer-head .chip")?.textContent === task) : null;
    let found: Node | null = replacement ?? null;
    for (const index of path) found = found?.childNodes[index] ?? null;
    if (!found) return null;
    current = found;
    return { node: current, offset };
  };
}

/** Capture the ask action when the selection is made, not after a project change or clipboard await. */
/** `makeReply`, when it gives an action, puts a reply icon at the selection's right end. */
export function installTextSelection(
  makeAsk: (text: string, rect: Rect, origin: Element | null) => (() => void) | null,
  makeReply: (text: string, origin: Element | null) => (() => void) | null = () => null,
): () => void {
  let press: { at: Point; origin: Element; read?: () => string } | null = null;
  let shown: { el: HTMLElement; reply: HTMLElement | null; origin: Element; text: string; native: boolean } | null = null;
  let observer: MutationObserver | null = null;
  let restoreHighlight = () => {};
  const editable = (target: EventTarget | null) => target instanceof Element && target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])");
  const fields = "input, textarea, select, [contenteditable], .vc, .yk-pop, .image-scrim, .canvas-host, button, a, [role='button']";

  const dismiss = () => {
    observer?.disconnect();
    observer = null;
    restoreHighlight = () => {};
    shown?.el.remove();
    shown?.reply?.remove();
    shown = null;
  };
  function down(e: MouseEvent) {
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest(".yk-copy, .yk-quote-reply")) return;
    dismiss();
    press = null;
    if (!target || !mayStartDrag(e) || isResizeHandle(target)) return;
    const source = target.closest("[data-text-selection]");
    const read = source ? sources.get(source) : undefined;
    if (!read && (target.closest(fields) || !pressOnText(target, e.clientX, e.clientY))) return;
    press = { at: { x: e.clientX, y: e.clientY }, origin: source ?? target, read };
  }
  function up(e: MouseEvent) {
    const started = press;
    press = null;
    if (!started || !started.origin.isConnected || !isDrag(started.at, { x: e.clientX, y: e.clientY })) return;
    const selection = window.getSelection();
    const text = started.read ? started.read() : selection?.toString() ?? "";
    if (!text.trim()) return;
    const range = !started.read && selection?.rangeCount ? selection.getRangeAt(0) : null;
    const anchors = range && selection?.anchorNode && selection.focusNode ? {
      start: keepPoint(range.startContainer, range.startOffset), end: keepPoint(range.endContainer, range.endOffset),
      anchor: keepPoint(selection.anchorNode, selection.anchorOffset), focus: keepPoint(selection.focusNode, selection.focusOffset),
    } : null;
    const r = range?.getBoundingClientRect();
    const rect: Rect = r && (r.width || r.height) ? r : { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY };
    const origin = range?.commonAncestorContainer ?? started.origin;
    const ask = makeAsk(text, rect, origin instanceof Element ? origin : origin.parentElement);
    const answer = range ? makeReply(text, origin instanceof Element ? origin : origin.parentElement) : null;
    const status = h("span", { class: "yk-copy-status", role: "status", "aria-live": "polite" }, "Copying…");
    const retry = h("button", { type: "button", class: "yk-copy-retry", hidden: "" }, "Copy");
    const button = h("button", { type: "button", class: "yk-copy-ask" }, "Ask about this");
    button.disabled = !ask;
    const el = h("div", { class: "yk-copy", role: "group", "aria-label": "Selected text" }, status, retry, button);
    // Clicking the action must not collapse the highlight before the person sees what it applies to.
    el.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => { if (shown !== mine) return; dismiss(); ask?.(); });
    document.body.append(el);
    const reply = answer ? h("button", { type: "button", class: "yk-quote-reply", "aria-label": "Reply quoting this", title: "Reply quoting this" }, icon(Reply, 14)) : null;
    if (reply) {
      reply.addEventListener("mousedown", (event) => event.preventDefault());
      reply.addEventListener("click", () => { if (shown !== mine) return; dismiss(); answer?.(); });
      document.body.append(reply);
      // Beside the end of the selection's last line.
      const lines = range!.getClientRects();
      const end = lines.length ? lines[lines.length - 1]! : rect;
      const size = reply.getBoundingClientRect();
      reply.style.left = `${Math.max(8, Math.min(end.right + 4, window.innerWidth - size.width - 8))}px`;
      reply.style.top = `${Math.max(8, end.top + (end.bottom - end.top - size.height) / 2)}px`;
    }
    const mine = { el, reply, origin: started.origin, text, native: Boolean(started.read) };
    shown = mine;
    if (anchors) {
      // Poll redraws move or rebuild message nodes. Keep endpoint identities and offsets,
      // then restore only if those endpoints still describe exactly the same selected text.
      restoreHighlight = () => {
        if (shown !== mine) return;
        if (editable(document.activeElement)) return dismiss();
        const start = anchors.start(), end = anchors.end(), anchor = anchors.anchor(), focus = anchors.focus();
        if (!start || !end || !anchor || !focus) return dismiss();
        if (!mine.origin.isConnected) mine.origin = start.node instanceof Element ? start.node : start.node.parentElement!;
        const current = window.getSelection();
        if (!current || current.toString() === text) return;
        if (!current.isCollapsed) return dismiss();
        try {
          const kept = document.createRange();
          kept.setStart(start.node, start.offset);
          kept.setEnd(end.node, end.offset);
          if (kept.toString() !== text) return dismiss();
          current.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
        } catch { dismiss(); }
      };
    }
    observer = new MutationObserver(() => {
      if (shown !== mine) return;
      if (anchors) restoreHighlight();
      else if (!mine.origin.isConnected) dismiss();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const gap = 8;
    const b = el.getBoundingClientRect();
    el.style.left = `${Math.max(gap, Math.min(rect.left, window.innerWidth - b.width - gap))}px`;
    el.style.top = `${Math.max(gap, rect.bottom + b.height + 2 * gap <= window.innerHeight ? rect.bottom + gap : rect.top - b.height - gap)}px`;
    async function copy() {
      retry.hidden = true;
      status.replaceChildren("Copying…");
      try {
        // Call during the mouse gesture, before any await: WebKit requires user activation.
        await navigator.clipboard.writeText(text);
        if (shown !== mine) return;
        restoreHighlight();
        if (shown !== mine) return;
        if (!mine.origin.isConnected) return dismiss();
        status.replaceChildren(icon(Check, 14), "Copied");
      } catch {
        if (shown !== mine) return;
        if (!mine.origin.isConnected) return dismiss();
        status.replaceChildren("Copy failed");
        retry.hidden = false;
      }
    }
    retry.addEventListener("click", () => void copy());
    void copy();
  }
  const cancel = () => { press = null; dismiss(); };
  // Poll restoration must yield when keyboard focus moves into a field. Xterm's
  // own helper textarea retains its terminal selection and has no DOM anchors.
  const focused = (e: FocusEvent) => {
    if (!shown || !editable(e.target)) return;
    if (shown.native && e.target instanceof Node && shown.origin.contains(e.target)) return;
    cancel();
  };
  // Native selection autoscroll and redraw scroll restoration must not cancel a drag.
  const wheel = () => { if (!press) dismiss(); };
  const key = (e: KeyboardEvent) => { if (["Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(e.key)) cancel(); };
  const changed = () => {
    if (shown && !shown.native) restoreHighlight();
  };
  // Mouseup runs after xterm's selection handler, while still inside the trusted mouse gesture.
  window.addEventListener("mousedown", down, true);
  window.addEventListener("mouseup", up);
  window.addEventListener("pointercancel", cancel);
  window.addEventListener("keydown", key);
  window.addEventListener("blur", cancel);
  window.addEventListener("resize", cancel);
  window.addEventListener("wheel", wheel, { capture: true, passive: true });
  document.addEventListener("selectionchange", changed);
  document.addEventListener("focusin", focused);
  return () => {
    cancel();
    window.removeEventListener("mousedown", down, true);
    window.removeEventListener("mouseup", up);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("keydown", key);
    window.removeEventListener("blur", cancel);
    window.removeEventListener("resize", cancel);
    window.removeEventListener("wheel", wheel, true);
    document.removeEventListener("selectionchange", changed);
    document.removeEventListener("focusin", focused);
  };
}
