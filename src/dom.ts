import { appModals } from "./components/modal";
// Tiny DOM helpers: the UI is plain functions that return elements.

export type Child = Node | string | null | false | undefined;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) if (c) el.append(c);
  return el;
}

export function button(label: Child | Child[], onClick: (e: MouseEvent) => void, cls = ""): HTMLButtonElement {
  const b = h("button", { type: "button", class: cls }, ...(Array.isArray(label) ? label : [label]));
  b.addEventListener("click", onClick);
  return b;
}

/** A held Enter presses one of the buttons in `el` once, and never the one that focus moves on to. */
export function pressOnce<T extends HTMLElement>(el: T): T {
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.repeat) e.preventDefault();
  });
  return el;
}

/** A mouse press on `el` moves no focus. For a control in a pop-up that closes when focus leaves it:
 *  WebKit focuses the nearest parent that takes focus (a thread's list, a dialog) instead of the pressed
 *  button, so the pop-up would close before the click lands. */
export function pressKeepsFocus(el: HTMLElement) {
  el.addEventListener("mousedown", (e) => e.preventDefault());
}

/** Make `nodes` the children of `parent`, in order, leaving each one already in its place where it
 *  is. Taking an element out of the page, even to put it straight back, resets the scroll of every
 *  box inside it and stops a scroll under way, so a redraw that keeps an element keeps it mounted.
 *  What is new goes in before the rest comes out: Chromium lays the page out as the element with
 *  focus is removed, and a box short of its new content then would have its scroll cut back. */
export function mount(parent: Element, nodes: Child[]) {
  const want = nodes.filter((n): n is Node | string => !!n).map((n) => (typeof n === "string" ? document.createTextNode(n) : n));
  const keep = new Set(want);
  const old = [...parent.childNodes].filter((n) => !keep.has(n));
  let at = parent.firstChild;
  for (const node of want) {
    while (at && !keep.has(at)) at = at.nextSibling;
    if (at === node) at = at.nextSibling;
    else parent.insertBefore(node, at);
  }
  for (const child of old) child.remove();
}

/**
 * Run `f`, which may move the element holding focus elsewhere (moving it blurs it),
 * and give focus back to it, with a text field's caret or selection, if it is still on the page
 * and nothing else took focus meanwhile. An element `f` replaced with a new one hands
 * focus to the one that carries the same `data-focus-key` (unique on the page: the first
 * match takes it), or, when that one is gone or can't take focus (disabled), to the one
 * keyed by its `data-focus-fallback`. When neither takes it because the keyed one is disabled,
 * as a button is while its own press runs, that one gets focus in the first redraw that finds
 * it enabled, unless something else took focus or a press landed anywhere meanwhile, a modal
 * opened over it, or the window went to show something else: `moved` says this redraw does that.
 * When a redraw comes without it, the first of its fallbacks on the page takes its place; with none
 * there, the wait ends.
 */
export function keepingFocus(f: () => void, moved = false) {
  const el = document.activeElement;
  const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
  // Checkboxes and the like have no caret, and setting one throws.
  const caret = field && field.selectionStart !== null ? { start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection ?? undefined } : null;
  if (moved) awaited = null;
  f();
  // Focus that `f` moved on purpose stays where it went; only focus that was lost comes back.
  const now = document.activeElement;
  if (now && now !== document.body) return;
  if (!(el instanceof HTMLElement) || el === document.body) return focusAwaited();
  const back = focusAgain(el);
  // In a new field the caret goes back only over the same words.
  const same = back === field || ((back instanceof HTMLInputElement || back instanceof HTMLTextAreaElement) && back.value === field?.value);
  if (same && caret) (back as HTMLInputElement | HTMLTextAreaElement).setSelectionRange(caret.start, caret.end, caret.direction);
  if (!back && !moved) awaitEnabled(el.dataset.focusKey);
}

/** The key of the disabled control that gets focus once a redraw finds it enabled. */
let awaited: string | null = null;
/** The keys to try when a redraw has taken that control away instead. */
let instead: string[] = [];
const stopWaiting = () => {
  awaited = null;
};

function awaitEnabled(key: string | undefined) {
  const to = keyed(key);
  if (!key || !to?.matches(":disabled") || behindModal(to)) return;
  awaited = key;
  instead = to.dataset.focusFallback?.split("\n") ?? [];
  document.addEventListener("focusin", stopWaiting, { once: true });
  // Clicking plain text, or a button in WebKit, moves no focus.
  document.addEventListener("pointerdown", stopWaiting, { once: true, capture: true });
}

function focusAwaited() {
  if (!awaited) return;
  const to = [awaited, ...instead].map(keyed).find((el) => el);
  // A modal can open without taking focus. It ends the wait even while the control is disabled,
  // so closing it before then doesn't bring focus back.
  const behind = !!to && behindModal(to);
  if (to?.matches(":disabled") && !behind) return;
  awaited = null;
  if (!behind) to?.focus({ preventScroll: true });
}

/** Whether a modal is open that `el` isn't in. */
const behindModal = (el: HTMLElement) =>
  appModals('[aria-modal="true"], dialog[open]:not([aria-modal="false"])').some((m) => !m.contains(el));

/** Focus `el`, or, once a redraw replaced it, the element keyed as it was (see focusKeyed).
 *  The element that took focus, if one did. */
export function focusAgain(el: HTMLElement): HTMLElement | null {
  const tries = el.isConnected ? [el] : [el.dataset.focusKey, ...(el.dataset.focusFallback?.split("\n") ?? [])].map(keyed);
  for (const to of tries) {
    if (!to) continue;
    // It had focus where it is now: don't scroll to it. WebKit forgets preventScroll for a field not yet
    // laid out where the redraw put it, and scrolls to it in the next frame, so lay it out first.
    to.getBoundingClientRect();
    to.focus({ preventScroll: true });
    if (document.activeElement === to) return to;
  }
  return null;
}

/** Mark `el` for keepingFocus: a redraw that replaces it hands focus to the new element keyed
 *  `key`, or to the first of those keyed `fallbacks` when that one is gone or can't take focus. */
export function focusKeyed<T extends HTMLElement>(el: T, key: string, ...fallbacks: string[]): T {
  el.dataset.focusKey = key;
  if (fallbacks.length) el.dataset.focusFallback = fallbacks.join("\n");
  else delete el.dataset.focusFallback;
  return el;
}

/** Run `left` when the person leaves `field`, which has a key of its own (focusKeyed). Chromium also blurs a
 *  field that a redraw takes off the page. By the end of the redraw the field being typed in has the focus
 *  again, itself or the one drawn in its place: only a real leave counts. */
export function onLeave(field: HTMLElement, left: () => void) {
  field.addEventListener("blur", () => queueMicrotask(() => {
    const at = document.activeElement;
    if (!document.hasFocus() || !(at instanceof HTMLElement) || at.dataset.focusKey !== field.dataset.focusKey) left();
  }));
}

/** The element on the page now carrying `data-focus-key` `key`. */
function keyed(key: string | undefined): HTMLElement | null {
  if (!key) return null;
  return [...document.querySelectorAll<HTMLElement>("[data-focus-key]")].find((x) => x.dataset.focusKey === key) ?? null;
}

/** Whether `el` is on the page, or a redraw put another element with its key there (see focusKeyed). */
export function stillShown(el: HTMLElement): boolean {
  return el.isConnected || keyed(el.dataset.focusKey) !== null;
}

export function img(src: string, cls: string, alt = ""): HTMLImageElement {
  return h("img", { src, class: cls, alt });
}
