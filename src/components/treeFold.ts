// The agents tree's levels: a person, each of their Macs, each Mac's lead, and the lead's agents.
// A person or a Mac folds from its row's arrow, and each level sits one even step in from the one above.

import { ChevronRight } from "lucide";
import { render } from "../app";
import { button } from "../dom";
import { isFolded, setFolded } from "../agentOpen";
import { icon } from "./icons";

export const personLevel = (key: string) => `person:${key}`;
export const macLevel = (project: string) => `mac:${project}`;

/** The arrow that folds or opens one level; the choice is kept. `mark` comes before the arrow and
 *  `name` after it, as on an agent's row. */
export function treeCaret(level: string, label: string, mark: Node | null, name?: Node): HTMLButtonElement {
  const open = !isFolded(level);
  const b = button([mark, icon(ChevronRight, 14), name ?? null], () => {
    setFolded(level, open);
    render();
  }, "tree-caret");
  b.setAttribute("aria-expanded", String(open));
  b.setAttribute("aria-label", label);
  return b;
}

/** Sets how many steps in a row of the tree sits. Every row says its own, so a nested list's rows
 *  don't take their parent row's. */
export function atDepth<T extends HTMLElement>(li: T, depth: number): T {
  li.style.setProperty("--depth", String(depth));
  return li;
}
