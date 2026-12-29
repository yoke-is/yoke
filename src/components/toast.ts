// A short note at the bottom of the window that goes away on its own.
import { Undo2 } from "lucide";
import { h } from "../dom";
import { withSettingsLinks } from "../settingsLink";
import { icon } from "./icons";

export const TOAST_MS = 4000;

let current: HTMLElement | null = null;

/** `silent` keeps the toast from screen readers, for text the caller announces another way; `lines`
 *  keeps its line breaks; `plain` links nothing, for words a person or agent wrote; `undo` adds an
 *  Undo button, and time to press it. */
export function toast(text: string, { silent = false, lines = false, plain = false, undo = undefined as (() => void) | undefined } = {}) {
  current?.remove();
  const cls = lines ? "toast toast-lines" : "toast";
  // A silent toast is hidden from screen readers, so it holds no link the keyboard could reach.
  const el = h("div", silent ? { class: cls, "aria-hidden": "true" } : { class: cls, role: "status" }, ...(silent || plain ? [text] : withSettingsLinks(text)));
  if (undo) {
    const button = h("button", { type: "button", class: "toast-undo" }, icon(Undo2, 14), "Undo");
    button.addEventListener("click", () => {
      el.remove();
      undo();
    });
    el.append(button);
  }
  current = el;
  document.body.append(el);
  setTimeout(() => {
    el.remove();
    if (current === el) current = null;
  }, undo ? 2 * TOAST_MS : TOAST_MS);
}
