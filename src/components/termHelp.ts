import { h } from "../dom";
import { HelpAskIcon } from "./helpAsk";
import { icon } from "./icons";

/** Which explanations are open, by key. Views redraw on every poll, so the elements are new each
 *  time; this keeps an opened explanation open until the person closes it. */
const opened = new Set<string>();
let ids = 0;

/** A ? button, drawn as the ? that asks about a control (`withHelpAsk`), that instead shows `text`
 *  in place, below what it explains, and hides it on a second press.
 *  `key` names the explanation across redraws; `term` is what the button's label asks about.
 *  Put `button` where the ? belongs and `text` where the explanation should open. */
export function termHelp(key: string, term: string, explanation: string): { button: HTMLButtonElement; text: HTMLElement } {
  const id = `term-help-${++ids}`;
  const text = h("p", { class: "term-help-text", id, role: "note" }, explanation);
  const button = h("button", { type: "button", class: "term-help", "aria-label": `What is ${term}?`, title: `What is ${term}?`, "aria-controls": id, "data-focus-key": `term-help ${key}` }, icon(HelpAskIcon));
  const show = (open: boolean) => {
    text.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  };
  show(opened.has(key));
  button.addEventListener("click", (e) => {
    // A ? sits inside rows and headings that act on a click of their own.
    e.stopPropagation();
    const open = !opened.has(key);
    if (open) opened.add(key);
    else opened.delete(key);
    show(open);
  });
  return { button, text };
}

/** Close every explanation, for tests. */
export function resetTermHelp() {
  opened.clear();
}
