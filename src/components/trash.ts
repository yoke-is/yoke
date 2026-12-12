// A small trash can (or a word, `face`) shown on hover. It asks first: the
// question replaces it in place and survives re-renders until answered.

import { render } from "../app";
import { controlContext, withContext } from "../context";
import { Trash2 } from "lucide";
import { button, h } from "../dom";
import { icon } from "./icons";

let asking: string | null = null;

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
