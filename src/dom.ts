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
 * and nothing else took focus meanwhile.
 */
export function keepingFocus(f: () => void) {
  const el = document.activeElement;
  const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
  // Checkboxes and the like have no caret, and setting one throws.
  const caret = field && field.selectionStart !== null ? [field.selectionStart, field.selectionEnd] : null;
  f();
  // Focus that `f` moved on purpose stays where it went; only focus that was lost comes back.
  const now = document.activeElement;
  if (!(el instanceof HTMLElement) || el === document.body || !el.isConnected || (now && now !== document.body)) return;
  // It had focus where it is now: don't scroll to it.
  el.focus({ preventScroll: true });
  if (field && caret) field.setSelectionRange(caret[0], caret[1]);
}

export function img(src: string, cls: string, alt = ""): HTMLImageElement {
  return h("img", { src, class: cls, alt });
}
