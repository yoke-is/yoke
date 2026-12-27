// Who a chat message is from, as its first row shows it: a square picture with rounded corners at
// the left edge, then the name. The time sits under the name (styles.css, `.msg.spoken`).
import { h, type Child } from "../dom";
import { initials } from "../memberAvatarsLogic";
import { memberAvatar } from "../photos";
import { ownPhoto } from "../profile";
import { signedInPerson } from "../signin";
import type { Author } from "../thread";
import type { Kind } from "../agentLogic";
import type { Project } from "../logic";
import { kindIcon } from "./kindIcon";
import { personFace, personPill } from "./personPill";

/** `el` as a message's picture. */
export function asFace(el: HTMLElement): HTMLElement {
  el.classList.add("msg-face");
  return el;
}

/** The viewer's name as the project knows it, from their sign-in when there is one; empty when neither says. */
const ownName = (author: Author): string => signedInPerson()?.name.trim() || author.name.trim();

/** The viewer's own picture and name, with "you" beside it so their messages can be told apart in words.
 *  Both open the viewer's side panel in `p`, as anyone else's do. */
export function ownSpeaker(p: Project, author: Author): Child[] {
  const name = ownName(author);
  const who = { ...author, name };
  const pill = personPill(p, who);
  // Without a name the project would call them by their role.
  if (!name) pill.querySelector("b")!.textContent = "You";
  return [
    personFace(p, who, asFace(memberAvatar(initials(name || "You"), name || "You", ownPhoto(), null))),
    pill,
    name ? h("span", { class: "who-you" }, "you") : null,
  ];
}

/** What `ownSpeaker` draws from, for a message kept between redraws: the photo loads after the first. */
export const ownSpeakerKey = (author: Author) => [ownName(author), ownPhoto()];

/** An agent's mark: what runs it, or a dot when that isn't known (it has left, or Yoke has no mark for it). */
export function agentFace(kind: Kind | null | undefined): HTMLElement {
  return asFace(kind ? kindIcon(kind) : h("span", { class: "kind", title: "Agent", role: "img", "aria-label": "Agent" }));
}
