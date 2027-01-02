// A small trash can (or a word, `face`) shown on hover. It asks first: the
// question replaces it in place and survives re-renders until answered, or, for
// trashDialogButton, comes up in a centered modal.

import { render } from "../app";
import { controlContext, withContext } from "../context";
import { Trash2 } from "lucide";
import { button, focusKeyed, h } from "../dom";
import { confirmDialog } from "./confirmDialog";
import { icon } from "./icons";

let asking: string | null = null;

export const isAsking = (key: string) => asking === key;
/** Asks `key`'s question without a press on its button; null takes the open one away. */
export function ask(key: string | null) {
  asking = key;
  render();
}

/** `key` identifies the target (unique across projects); `label` names it ("Retire app"). */
export function trashButton(key: string, label: string, question: string, yes: string, act: () => void | Promise<void>, face?: string): HTMLElement {
  const answer = (go: boolean) => {
    asking = null;
    render();
    if (go) void act();
  };
  if (asking === key) {
    return h(
      "span",
      { class: "ask-del", role: "group", "aria-label": question },
      h("span", {}, question),
      withContext(button(yes, () => answer(true), "danger"), controlContext(`Confirm: ${label}`)),
      button("Cancel", () => answer(false)),
    );
  }
  const b = withContext(button(face ?? icon(Trash2, 14), () => ((asking = key), render()), face ? "retire" : "trash"), controlContext(label));
  b.setAttribute("aria-label", label);
  b.setAttribute("title", label);
  return b;
}

/** A trash can whose question opens in a centered modal; the row it sits in stays as it is. */
export function trashDialogButton(key: string, label: string, title: string, detail: string, yes: string, act: () => void | Promise<void>): HTMLElement {
  const b = withContext(
    focusKeyed(
      button(icon(Trash2, 14), () => confirmDialog({ title, detail, yes, from: b, act: () => void act() }), "trash"),
      `trash:${key}`,
    ),
    controlContext(label),
  );
  b.setAttribute("aria-label", label);
  b.setAttribute("title", label);
  b.setAttribute("aria-haspopup", "dialog");
  return b;
}
