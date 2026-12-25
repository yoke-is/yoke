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

export function button(label: Child | Child[], onClick: () => void, cls = ""): HTMLButtonElement {
  const b = h("button", { type: "button", class: cls }, ...(Array.isArray(label) ? label : [label]));
  b.addEventListener("click", onClick);
  return b;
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
 * and give focus back to it, with a text field's caret, if it is still on the page
 * and nothing else took focus meanwhile. An element `f` replaced with a new one hands
 * focus to the one that carries the same `data-focus-key` (unique on the page: the first
 * match takes it), or, when that one is gone or can't take focus (disabled), to the one
 * keyed by its `data-focus-fallback`.
 */
export function keepingFocus(f: () => void) {
  const el = document.activeElement;
  const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
  // Checkboxes and the like have no caret, and setting one throws.
  const caret = field && field.selectionStart !== null ? [field.selectionStart, field.selectionEnd] : null;
  f();
  // Focus that `f` moved on purpose stays where it went; only focus that was lost comes back.
  const now = document.activeElement;
  if (!(el instanceof HTMLElement) || el === document.body || (now && now !== document.body)) return;
  if (focusAgain(el) === el && field && caret) field.setSelectionRange(caret[0], caret[1]);
}

/** Focus `el`, or, once a redraw replaced it, the element keyed as it was (see focusKeyed).
 *  The element that took focus, if one did. */
export function focusAgain(el: HTMLElement): HTMLElement | null {
  const tries = el.isConnected ? [el] : [el.dataset.focusKey, ...(el.dataset.focusFallback?.split("\n") ?? [])].map(keyed);
  for (const to of tries) {
    if (!to) continue;
    // It had focus where it is now: don't scroll to it.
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

/** The element on the page now carrying `data-focus-key` `key`. */
function keyed(key: string | undefined): HTMLElement | null {
  if (!key) return null;
  return [...document.querySelectorAll<HTMLElement>("[data-focus-key]")].find((x) => x.dataset.focusKey === key) ?? null;
}

export function img(src: string, cls: string, alt = ""): HTMLImageElement {
  return h("img", { src, class: cls, alt });
}
