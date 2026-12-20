// What the Share this Project dialog shows for each role's secret link.
import type { RoomRole } from "./room";

/** A secret link as `room_link` and `room_invites` return it. `url` carries the room key. */
export interface LinkView {
  id: string;
  role: RoomRole;
  url: string;
  created: number;
  /** How many people are in the room through it; null when the relay couldn't say. */
  joined: number | null;
}

/** The role cards, most access first. */
export const ROLE_CARDS: readonly { role: RoomRole; label: string; can: string }[] = [
  { role: "owner", label: "Owner", can: "Full access" },
  { role: "lead", label: "Team lead", can: "Can add and delete, not what an Owner made" },
  { role: "collaborator", label: "Collaborator", can: "Can add, can't delete" },
  { role: "viewer", label: "Viewer", can: "Can only view" },
];

export const linkFor = (links: readonly LinkView[] | undefined, role: RoomRole) => links?.find((l) => l.role === role);

/** The link to copy: opened from a card's canvas, it opens on that card. */
export const linkOn = (url: string, bead?: string, canvas?: string) =>
  bead ? `${url}&b=${encodeURIComponent(bead)}${canvas ? `&c=${encodeURIComponent(canvas)}` : ""}` : url;

/** "2 joined", or nothing when the relay couldn't count. */
export function joinedText(joined: number | null): string {
  if (joined === null) return "";
  return joined === 0 ? "No one yet" : `${joined} joined`;
}

/** How many secret links and single-use invites Revoke all links closed. */
export interface RevokedAll {
  links: number;
  invites: number;
}

/** What Revoke all links says once it closed `n`. */
export function revokedAllNote(n: RevokedAll): string {
  const count = (k: number, one: string) => (k === 1 ? `1 ${one}` : `${k} ${one}s`);
  const parts = [n.links ? `${count(n.links, "secret link")} revoked` : "", n.invites ? `${count(n.invites, "invite")} withdrawn` : ""].filter(Boolean);
  if (!parts.length) return "Nothing was open, so nothing was revoked.";
  const them = n.links + n.invites === 1 ? "it" : "them";
  return `${parts.join(" and ")}. No one else can join with ${them}. People already in the project stay until you remove them.`;
}

/** One invite in the Share dialog's history, as `room_invites` lists it. Never the link. */
export interface InviteView {
  id: string;
  role: RoomRole;
  /** A reusable secret link; false for a single-use invite. */
  reusable: boolean;
  created: number | null;
  expires: number | null;
  status: "active" | "used" | "expired" | "revoked";
  revoked: number | null;
  /** Who made it; null when unknown. */
  by: Maker | null;
  /** Who revoked it; null when unknown or it isn't revoked. */
  revoked_by: Maker | null;
  /** Member ids of the people in the room who last joined through it. */
  people: string[];
}
/** The host, or an Owner guest by member id. */
export type Maker = "host" | { owner: string };
/** A member's name in the room as it is now; undefined once they have left. */
export type NameOf = (member: string) => string | undefined;
const whoText = (w: Maker, nameOf: NameOf) => (w === "host" ? "you" : nameOf(w.owner) ?? "a former Owner");

const ROLE_NAMES: Record<RoomRole, string> = { owner: "Owner", lead: "Team lead", collaborator: "Collaborator", viewer: "Viewer" };
const day = (ms: number) => new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });

/** "Owner secret link" or "Viewer single-use invite". */
export function inviteTitle(v: InviteView): string {
  return `${ROLE_NAMES[v.role] ?? "Collaborator"} ${v.reusable ? "secret link" : "single-use invite"}`;
}

/** Who made it and when: "Made by you · Dec 14", or "Made Dec 14" when who is unknown. */
export function inviteMade(v: InviteView, nameOf: NameOf): string {
  const when = v.created ? day(v.created) : "";
  if (!v.by) return when && `Made ${when}`;
  return `Made by ${whoText(v.by, nameOf)}${when && ` · ${when}`}`;
}

/** Where it stands: open (and until when), used, expired or revoked (and by whom). */
export function inviteState(v: InviteView, nameOf: NameOf): string {
  switch (v.status) {
    case "used":
      return "Used";
    case "expired":
      return v.expires ? `Expired ${day(v.expires)}` : "Expired";
    case "revoked":
      return `Revoked${v.revoked ? ` ${day(v.revoked)}` : ""}${v.revoked_by ? ` by ${whoText(v.revoked_by, nameOf)}` : ""}`;
    default:
      return v.reusable || !v.expires ? "Open · never expires" : `Open · expires ${day(v.expires)}`;
  }
}

/** Someone the host let in before who asked for the room key again: they left and were invited
 *  again, or joined from another Mac. A relay holding an emailed link's token could also ask in
 *  their name, so Admit is the place to check with them first. */
export const ASKED_AGAIN = "Asked to join again";
export const ASKED_AGAIN_CHECK = "They were in before. Check with them that it's them before you admit them.";

/** What became of someone who joined through it. */
export const personOutcome = (p: { admitted: boolean; asked_again?: boolean }) =>
  p.admitted ? "In the project" : p.asked_again ? ASKED_AGAIN : "Waiting for Admit";

/** The heading of the card for someone waiting to join. */
export const waitingTitle = (m: { name: string; asked_again?: boolean }) =>
  m.asked_again ? `${m.name} asked to join again` : `${m.name} is waiting to join`;
