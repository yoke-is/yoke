// A short note at the bottom of the window that goes away on its own.
import { h } from "../dom";

export const TOAST_MS = 4000;

let current: HTMLElement | null = null;

/** `silent` keeps the toast from screen readers, for text the caller announces another way. */
export function toast(text: string, { silent = false } = {}) {
  current?.remove();
  const el = h("div", silent ? { class: "toast", "aria-hidden": "true" } : { class: "toast", role: "status" }, text);
  current = el;
  document.body.append(el);
  setTimeout(() => {
    el.remove();
    if (current === el) current = null;
  }, TOAST_MS);
}
