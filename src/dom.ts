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
 *  box inside it and stops a scroll under way, so a redraw that keeps an element keeps it mounted. */
export function mount(parent: Element, nodes: Child[]) {
  const want = nodes.filter((n): n is Node | string => !!n).map((n) => (typeof n === "string" ? document.createTextNode(n) : n));
  const keep = new Set(want);
  for (const child of [...parent.childNodes]) if (!keep.has(child)) child.remove();
  want.forEach((node, i) => {
    const at = parent.childNodes[i] ?? null;
    if (at !== node) parent.insertBefore(node, at);
  });
}

/**
 * Run `f`, which may move the element holding focus elsewhere (moving it blurs it),
 * and give focus back to it, with a text field's caret or selection, if it is still on the page
 * and nothing else took focus meanwhile. An element `f` replaced with a new one hands
 * focus to the one that carries the same `data-focus-key` (unique on the page: the first
 * match takes it), or, when that one is gone or can't take focus (disabled), to the one
 * keyed by its `data-focus-fallback`.
 */
export function keepingFocus(f: () => void) {
  const el = document.activeElement;
  const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
  // Checkboxes and the like have no caret, and setting one throws.
  const caret = field && field.selectionStart !== null ? { start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection ?? undefined } : null;
  f();
  // Focus that `f` moved on purpose stays where it went; only focus that was lost comes back.
  const now = document.activeElement;
  if (!(el instanceof HTMLElement) || el === document.body || (now && now !== document.body)) return;
  const to = focusAgain(el);
  // In a new field the caret goes back only over the same words.
  const same = to === field || ((to instanceof HTMLInputElement || to instanceof HTMLTextAreaElement) && to.value === field?.value);
  if (same && caret) (to as HTMLInputElement | HTMLTextAreaElement).setSelectionRange(caret.start, caret.end, caret.direction);
}

/** Focus `el`, or, once a redraw replaced it, the element keyed as it was (see focusKeyed).
 *  The element that took focus, if one did. */
export function focusAgain(el: HTMLElement): HTMLElement | null {
  const tries = el.isConnected ? [el] : [keyed(el.dataset.focusKey), keyed(el.dataset.focusFallback)];
  for (const to of tries) {
    if (!to) continue;
    // It had focus where it is now: don't scroll to it.
    to.focus({ preventScroll: true });
    if (document.activeElement === to) return to;
  }
  return null;
}

/** Mark `el` for keepingFocus: a redraw that replaces it hands focus to the new element keyed
 *  `key`, or to the one keyed `fallback` when that one is gone or can't take focus. */
export function focusKeyed<T extends HTMLElement>(el: T, key: string, fallback?: string): T {
  el.dataset.focusKey = key;
  if (fallback) el.dataset.focusFallback = fallback;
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
