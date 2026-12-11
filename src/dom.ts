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
 * Run `f`, which may replace the element holding focus with itself elsewhere,
 * and give focus and caret back to it if it is still on the page.
 */
export function keepingFocus(f: () => void) {
  const el = document.activeElement;
  const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
  const caret = field ? [field.selectionStart, field.selectionEnd] : null;
  f();
  if (field && caret && field.isConnected && field !== document.activeElement) {
    field.focus();
    field.setSelectionRange(caret[0], caret[1]);
  }
}

export function img(src: string, cls: string, alt = ""): HTMLImageElement {
  return h("img", { src, class: cls, alt });
}
