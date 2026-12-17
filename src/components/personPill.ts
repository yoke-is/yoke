// A person's name as a pill: pressing it opens a small card with their photo, name and role in
// the project. One card is open at a time; a click elsewhere or Escape closes it.

import { render, state } from "../app";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { initials } from "../memberAvatarsLogic";
import { personFacts } from "../personLogic";
import { memberAvatar, photoAt } from "../photos";
import { isGuestIn } from "../role";
import { isShared, roomMembers } from "../room";
import { dmLists, openDm } from "../dm";
import { mayWrite } from "../dmLogic";
import type { Author } from "../thread";

/** The pill whose card is open, by its key. */
let openKey: string | null = null;

function close() {
  if (openKey === null) return;
  openKey = null;
  render();
}

document.addEventListener("click", (e) => {
  if (openKey !== null && !(e.target as Element).closest?.(".person-pill-wrap")) close();
});
// Capture, so Escape closes the card before anything under it sees the key.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || openKey === null) return;
  e.preventDefault();
  e.stopPropagation();
  close();
}, true);

/** `key` tells this pill from others naming the same person, such as one per message. */
export function personPill(p: Project, who: Author, key: string): HTMLElement {
  const guest = isGuestIn(p.id);
  const facts = personFacts(who, guest ? null : roomMembers(p), guest ? state.joined?.host ?? null : null);
  const open = openKey === key;
  const pill = button(h("b", {}, facts.name), () => {
    openKey = open ? null : key;
    render();
  }, "person-pill");
  pill.setAttribute("aria-expanded", String(open));
  pill.setAttribute("aria-haspopup", "dialog");
  pill.setAttribute("title", `About ${facts.name}`);
  const card = open
    ? h("div", { class: "person-card", role: "dialog", "aria-label": facts.name },
      memberAvatar(initials(facts.name), facts.name, photoAt(facts.photo), null),
      h("div", {},
        h("strong", {}, facts.name),
        h("span", { class: "muted" }, facts.role),
        facts.note ? h("span", { class: "muted" }, facts.note) : null,
        messageButton(p, who, facts.note)))
    : null;
  return h("span", { class: "person-pill-wrap" }, pill, card);
}

/** Whom a direct message from this card goes to: null for the viewer themselves, someone not let
 *  in, a project shared with no one, or a Viewer with no conversation to answer. */
export function messageTarget(p: Project, who: Author, note: string | null): string | null {
  const guest = isGuestIn(p.id);
  if (note || !(guest || isShared(p.id))) return null;
  const to = who.role === "host" ? (guest ? state.joined?.host_id ?? null : null) : who.id ?? null;
  if (!to || (guest && to === state.joined?.member)) return null;
  const viewer = guest && state.joined?.access === "viewer";
  return mayWrite(viewer, dmLists.get(p.id), to) ? to : null;
}

function messageButton(p: Project, who: Author, note: string | null): HTMLElement | null {
  const to = messageTarget(p, who, note);
  if (!to) return null;
  return button("Message", () => {
    openKey = null;
    openDm(p.id, to);
  }, "btn person-message");
}
