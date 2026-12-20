// A person's name as a pill: pressing it opens their side panel (personPanel.ts), and pressing it
// again closes it.

import { state } from "../app";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { isGuestIn } from "../role";
import { isShared } from "../room";
import { dmLists } from "../dm";
import { mayWrite } from "../dmLogic";
import type { Author } from "../thread";
import { factsIn, personPanelOpen, togglePersonPanel } from "./personPanel";

export function personPill(p: Project, who: Author): HTMLElement {
  const facts = factsIn(p, who);
  const pill = button(h("b", {}, facts.name), () => togglePersonPanel(p, who), "person-pill");
  pill.setAttribute("aria-pressed", String(personPanelOpen(p.id, who)));
  pill.setAttribute("title", `About ${facts.name}`);
  return pill;
}

/** Whom a direct message from their panel goes to: null for the viewer themselves, someone not let
 *  in, a project shared with no one, or a Viewer with no conversation to answer. */
export function messageTarget(p: Project, who: Author, note: string | null): string | null {
  const guest = isGuestIn(p.id);
  if (note || !(guest || isShared(p.id))) return null;
  const to = who.role === "host" ? (guest ? state.joined?.host_id ?? null : null) : who.id ?? null;
  if (!to || (guest && to === state.joined?.member)) return null;
  const viewer = guest && state.joined?.access === "viewer";
  return mayWrite(viewer, dmLists.get(p.id), to) ? to : null;
}
