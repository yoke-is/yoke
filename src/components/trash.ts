// A small trash can (or a word, `face`) shown on hover. It asks first: the
// question replaces it in place and survives re-renders until answered.

import { render } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";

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
  const b = withContext(button(face ?? trashIcon(), () => ((asking = key), render()), face ? "retire" : "trash"), controlContext(label));
  b.setAttribute("aria-label", label);
  b.setAttribute("title", label);
  return b;
}

function trashIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M7 7v4M9 7v4");
  for (const [k, v] of [["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "1.2"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"]]) path.setAttribute(k, v);
  svg.append(path);
  return svg;
}
