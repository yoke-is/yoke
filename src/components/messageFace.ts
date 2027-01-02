// Who a chat message is from, as its first row shows it: a square picture with rounded corners at
// the left edge, then the name. The time sits under the name (styles.css, `.msg.spoken`).
import { focusKeyed, h, type Child } from "../dom";
import { initials } from "../memberAvatarsLogic";
import { memberAvatar } from "../photos";
import { ownRing } from "../ownRing";
import { ownPhoto } from "../profile";
import { signedInPerson } from "../signin";
import type { Author } from "../thread";
import type { Kind } from "../agentLogic";
import type { Project } from "../logic";
import { spelled } from "../spelledName";
import { kindIcon } from "./kindIcon";
import { personFace, personPill } from "./personPill";

/** `el` as a message's picture. */
export function asFace(el: HTMLElement): HTMLElement {
  el.classList.add("msg-face");
  return el;
}

/** The viewer's name as people read it, from their sign-in when there is one; empty when neither says. */
const ownName = (author: Author): string => spelled(signedInPerson()?.name.trim() || author.name);

/** The viewer's own picture and name, with "you" beside it so their messages can be told apart in words.
 *  With `p`, the message's project, both open the viewer's side panel there, as anyone else's do. `key`
 *  names the message, the same while it is sending and once sent, so its name keeps the keyboard. */
export function ownSpeaker(author: Author, p?: Project, key?: string): Child[] {
  const name = ownName(author);
  const shown = name || "You";
  const who = { ...author, name };
  const face = asFace(memberAvatar(initials(shown), shown, ownPhoto(), null, ownRing()));
  const pill = p && personPill(p, who);
  if (pill && key) focusKeyed(pill, key);
  if (pill && !name) {
    // Without a name the pill would call them by their role.
    pill.querySelector("b")!.textContent = shown;
    pill.setAttribute("aria-description", "About you");
  }
  return [
    p ? personFace(p, who, face) : face,
    pill ?? h("b", {}, shown),
    name ? h("span", { class: "who-you" }, "you") : null,
  ];
}

/** What `ownSpeaker` draws from, for a message kept between redraws: the photo loads after the first. */
export const ownSpeakerKey = (author: Author) => [ownName(author), ownPhoto(), ownRing()];

/** An agent's mark: what runs it, or a dot when that isn't known (it has left, or Yoke has no mark for it). */
export function agentFace(kind: Kind | null | undefined): HTMLElement {
  return asFace(kind ? kindIcon(kind) : h("span", { class: "kind", title: "Agent", role: "img", "aria-label": "Agent" }));
}
