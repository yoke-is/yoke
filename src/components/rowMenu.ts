// The ⋯ menu on a row of the agents panel (an agent, or a Remote agent): one open at a time,
// closed by a click elsewhere or Escape. A row's actions live here rather than on hover, so
// hovering never covers or replaces the row's name.

import { render } from "../app";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import type { Project } from "../logic";
import { Ellipsis } from "lucide";
import { icon } from "./icons";

/** The row whose menu is open, by its key. */
let openKey: string | null = null;

function close() {
  if (openKey === null) return;
  openKey = null;
  render();
}

document.addEventListener("click", (e) => {
  if (openKey !== null && !(e.target as Element).closest?.(".agent-menu, .more-btn")) close();
});
// Capture, so Escape closes the menu before anything under it sees the key.
document.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape" || openKey === null) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  },
  true,
);

/** A menu entry: closes the menu, then acts. A `hint` is a line under the label saying what it does. */
export function menuItem(label: string, act: () => void, hint?: string): HTMLElement {
  const i = button(hint ? [h("span", { class: "menu-label" }, label), h("span", { class: "menu-hint" }, hint)] : label, () => {
    openKey = null;
    act();
    render();
  });
  i.setAttribute("role", "menuitem");
  if (hint) {
    i.setAttribute("aria-label", label);
    i.setAttribute("aria-description", hint);
  }
  return i;
}

/** A line of facts in the menu, not an action. */
export function menuNote(...children: (Node | string)[]): HTMLElement {
  return h("span", { class: "menu-note", role: "none" }, ...children);
}

/** ⋯ for the row `key` naming `shown`, and its menu while open. */
export function rowMenu(key: string, shown: string, items: (HTMLElement | null)[], p?: Project): { button: HTMLElement; menu: HTMLElement | null } {
  const isOpen = openKey === key;
  const b = withContext(
    button(icon(Ellipsis, 15), () => {
      openKey = isOpen ? null : key;
      render();
      if (!isOpen) document.querySelector<HTMLElement>('.agent-menu [role="menuitem"]')?.focus();
    }, "more-btn"),
    controlContext(`More for ${shown}`, p),
  );
  b.setAttribute("aria-label", `More for ${shown}`);
  b.setAttribute("title", "More");
  b.setAttribute("aria-haspopup", "menu");
  b.setAttribute("aria-expanded", String(isOpen));
  // A redraw hands focus to the same item, or back to the button once the menu closes.
  const from = `row-menu:${key}`;
  focusKeyed(b, from);
  for (const i of items) if (i?.getAttribute("role") === "menuitem") focusKeyed(i, `${from}:${i.getAttribute("aria-label") ?? i.textContent}`, from);
  const menu = isOpen ? h("div", { class: "agent-menu", role: "menu", "aria-label": `More for ${shown}` }, ...items) : null;
  return { button: b, menu };
}
