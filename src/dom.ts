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

/**
 * Run `f`, which may move the element holding focus elsewhere (moving it blurs it),
 * and give focus back to it, with a text field's caret, if it is still on the page
 * and nothing else took focus meanwhile. An element `f` replaced with a new one hands
 * focus to the one that carries the same `data-focus-key` (unique on the page: the first
 * match takes it).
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
  const to = el.isConnected ? el : drawnAgain(el);
  if (!to) return;
  // It had focus where it is now: don't scroll to it.
  to.focus({ preventScroll: true });
  if (to === el && field && caret) field.setSelectionRange(caret[0], caret[1]);
}

/** The element now on the page in place of `el`, matched by its `data-focus-key`. */
function drawnAgain(el: HTMLElement): HTMLElement | null {
  const key = el.dataset.focusKey;
  if (!key) return null;
  return [...document.querySelectorAll<HTMLElement>("[data-focus-key]")].find((x) => x.dataset.focusKey === key) ?? null;
}

export function img(src: string, cls: string, alt = ""): HTMLImageElement {
  return h("img", { src, class: cls, alt });
}
