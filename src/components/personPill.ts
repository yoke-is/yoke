// A person's name as a pill, and their picture beside it: pressing either opens their side panel
// (personPanel.ts), and pressing it again closes it.

import { button, h } from "../dom";
import type { Project } from "../logic";
import { isGuestIn, joinedIn } from "../role";
import { isShared } from "../room";
import { dmLists } from "../dm";
import { mayWrite } from "../dmLogic";
import type { Author } from "../thread";
import { factsIn, personPanelOpen, togglePersonPanel } from "./personPanel";

/** Who each pill stands for: its own attributes hold no name, and not everyone has an id. */
const stands = new WeakMap<Element, { p: Project; who: Author }>();
/** The project and person a pill opens the panel of. */
export const personOf = (pill: Element) => stands.get(pill);

export function personPill(p: Project, who: Author): HTMLElement {
  const facts = factsIn(p, who);
  const pill = pressesPanel(button(h("b", {}, facts.name), () => togglePersonPanel(p, who), "person-pill"), p, who);
  // Not a `title`: its tooltip would show over their card (personCard.ts).
  pill.setAttribute("aria-description", `About ${facts.name}`);
  return pill;
}

/** `face`, the picture beside `who`'s name on a message, pressing as the name does. Screen readers and
 *  Tab still pass it by: the name next to it says who it is and does the same. */
export function personFace(p: Project, who: Author, face: HTMLElement): HTMLElement {
  face.classList.add("person-face");
  // What tells a press on a control from one on the message around it.
  face.setAttribute("role", "button");
  face.addEventListener("click", () => togglePersonPanel(p, who));
  return face;
}

/** Marks `pill` as opening `who`'s side panel: whether it is open now, and who it is for, so
 *  [`repaintPersonPills`] can say again on a kept message. */
export function pressesPanel(pill: HTMLElement, p: Project, who: Author): HTMLElement {
  stands.set(pill, { p, who });
  pill.dataset.personRole = who.role;
  if (who.id) pill.dataset.personId = who.id;
  pill.setAttribute("aria-pressed", String(personPanelOpen(p.id, who)));
  return pill;
}

/** Says again, on each person pill and @mention among `nodes`, whether that person's panel is open: a message
 *  kept from an earlier draw keeps the pill it was built with. */
export function repaintPersonPills(p: Project, nodes: readonly Node[]): void {
  for (const node of nodes) {
    if (!(node instanceof Element)) continue;
    for (const pill of node.querySelectorAll<HTMLElement>(":is(.person-pill, .person-mention)[data-person-role]")) {
      const who = { name: "", role: pill.dataset.personRole as Author["role"], ...(pill.dataset.personId ? { id: pill.dataset.personId } : {}) };
      pill.setAttribute("aria-pressed", String(personPanelOpen(p.id, who)));
    }
  }
}

/** Whom a direct message from their panel goes to: null for the viewer themselves, someone not let
 *  in, a project shared with no one, or a Viewer with no conversation to answer. */
export function messageTarget(p: Project, who: Author, note: string | null): string | null {
  const guest = isGuestIn(p.id);
  if (note || !(guest || isShared(p.id))) return null;
  const to = who.role === "host" ? (guest ? joinedIn(p.id)?.host_id ?? null : null) : who.id ?? null;
  if (!to || (guest && to === joinedIn(p.id)?.member)) return null;
  const viewer = guest && joinedIn(p.id)?.access === "viewer";
  return mayWrite(viewer, dmLists.get(p.id), to) ? to : null;
}
