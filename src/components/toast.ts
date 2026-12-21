// A short note at the bottom of the window that goes away on its own.
import { h } from "../dom";
import { withSettingsLinks } from "../settingsLink";

export const TOAST_MS = 4000;

let current: HTMLElement | null = null;

/** `silent` keeps the toast from screen readers, for text the caller announces another way; `lines`
 *  keeps its line breaks; `plain` links nothing, for words a person or agent wrote. */
export function toast(text: string, { silent = false, lines = false, plain = false } = {}) {
  current?.remove();
  const cls = lines ? "toast toast-lines" : "toast";
  // A silent toast is hidden from screen readers, so it holds no link the keyboard could reach.
  const el = h("div", silent ? { class: cls, "aria-hidden": "true" } : { class: cls, role: "status" }, ...(silent || plain ? [text] : withSettingsLinks(text)));
  current = el;
  document.body.append(el);
  setTimeout(() => {
    el.remove();
    if (current === el) current = null;
  }, TOAST_MS);
}
