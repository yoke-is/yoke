// What the Share this Project dialog shows for secret links and the invite history.
import type { RoomRole } from "./room";
import { spelled } from "./spelledName";
import { ROLE_NAMES } from "./roleNames";

/** A secret link as `room_link` and `room_invites` return it. `url` carries the room key. */
export interface LinkView {
  id: string;
  role: RoomRole;
  url: string;
  created: number;
  /** How many people are in the room through it; null when the relay couldn't say. */
  joined: number | null;
  /** When it stops letting anyone in; null (or absent, from an older host) until it is revoked. */
  expires?: number | null;
}

/** How long a new secret link lasts, as the relay takes it (milliseconds); null keeps it until it
 *  is revoked. */
export const LINK_LASTS: readonly { label: string; ms: number | null }[] = [
  { label: "1 minute", ms: 60_000 },
  { label: "1 hour", ms: 3_600_000 },
  { label: "1 day", ms: 86_400_000 },
  { label: "1 week", ms: 604_800_000 },
  { label: "1 month", ms: 2_592_000_000 },
  { label: "1 year", ms: 31_536_000_000 },
  { label: "Never", ms: null },
];

/** A length as a select's option value: "never" for null. */
export const lastsValue = (ms: number | null) => (ms === null ? "never" : String(ms));
/** A select's option value back as a length; null for Never or anything not offered. */
export const lastsFrom = (value: string): number | null => LINK_LASTS.find((l) => lastsValue(l.ms) === value)?.ms ?? null;

/** A time a link stops: the hour and minute on `now`'s day, the day and the hour within a day of
 *  `now`, else the day. */
export function stopsAt(ms: number, now = Date.now()): string {
  const time = new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (new Date(ms).toDateString() === new Date(now).toDateString()) return time;
  return Math.abs(ms - now) < 86_400_000 ? `${day(ms)}, ${time}` : day(ms);
}

/** The secret links still live at `now`: one that ran out since it was read is never offered. */
export const liveLinks = (links: readonly LinkView[] | undefined, now = Date.now()) => links?.filter((l) => !l.expires || l.expires > now);

/** How long a live link still lasts, in an Owner guest's list: "Never expires" or "Expires 3:04 PM". */
export const linkExpiry = (l: Pick<LinkView, "expires">, now = Date.now()) => (l.expires ? `Expires ${stopsAt(l.expires, now)}` : "Never expires");

/** Whether the history offers to change how long it lasts: a secret link still listed, open or run out. */
export const lastsChangeable = (v: InviteView) => v.reusable && (v.status === "active" || v.status === "expired");

/** The roles a secret link can give and what each can do, most access first. */
export const ROLE_CARDS: readonly { role: RoomRole; label: string; can: string }[] = [
  { role: "owner", label: ROLE_NAMES.owner, can: "Full access" },
  { role: "lead", label: ROLE_NAMES.lead, can: "Can add, like a Collaborator for now" },
  { role: "collaborator", label: ROLE_NAMES.collaborator, can: "Can add, can't delete" },
  { role: "viewer", label: ROLE_NAMES.viewer, can: "Can only view" },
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

/** What a history row says about who joined beside the `named` people it lists. Nothing when they
 *  are everyone, no one included. `link` is its live link, whose count can know of people the
 *  list doesn't name; `failed` says the list couldn't be read. */
export function joinedNote(link: Pick<LinkView, "joined"> | undefined, named: number, failed: boolean): string {
  if (!link) return "";
  if (failed || link.joined === null) return "Couldn't check who joined.";
  const more = link.joined - named;
  return more > 0 ? `${more} ${named ? "more " : ""}joined` : "";
}

/** What to do with a link just copied, and what it lets its reader do. */
export const copiedNext = (l: Pick<LinkView, "role" | "expires">, now = Date.now()) =>
  `${ROLE_NAMES[l.role]} link copied. Paste it in a message to whoever you're inviting: anyone who opens it joins as ${ROLE_NAMES[l.role]}. It ${l.expires ? `stops working ${stopsAt(l.expires, now)}` : "works until you revoke it"}.`;

/** How long new links last, as the end of a sentence about them. */
export const lastsWords = (ms: number | null) => (ms === null ? "never expire" : `last ${LINK_LASTS.find((l) => l.ms === ms)?.label ?? "a while"}`);

/** What Copy secret link says when `label`'s role already had a live link: a role has one, so that
 *  one is copied, and any other length picked for it wasn't used. */
export const alreadyMade = (label: string, l: Pick<LinkView, "expires">, now = Date.now()) =>
  `${label} already had a secret link, so no new one was made. It ${l.expires ? `expires ${stopsAt(l.expires, now)}` : "never expires"}. You can change that in Invite history.`;

/** The invite history as Share draws it at `now`, newest first: the invites last read, with a
 *  secret link that ran out since shown as expired, and each live link missing from them (just
 *  made, or the invites couldn't be read). */
export function inviteRows(history: readonly InviteView[], links: readonly LinkView[], now = Date.now()): InviteView[] {
  const missing = links.filter((l) => !history.some((v) => v.id === l.id));
  return [
    ...missing.map((l): InviteView => ({ id: l.id, role: l.role, reusable: true, created: l.created, expires: l.expires ?? null, status: "active", revoked: null, by: null, revoked_by: null, people: [] })),
    ...history.map((v) => (v.reusable && v.status === "active" && v.expires && v.expires <= now ? { ...v, status: "expired" as const } : v)),
  ].sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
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
const whoText = (w: Maker, nameOf: NameOf) => (w === "host" ? "you" : nameOf(w.owner) ?? "a former Admin");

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
export function inviteState(v: InviteView, nameOf: NameOf, now = Date.now()): string {
  switch (v.status) {
    case "used":
      return "Used";
    case "expired":
      return v.expires ? `Expired ${stopsAt(v.expires, now)}` : "Expired";
    case "revoked":
      return `Revoked${v.revoked ? ` ${day(v.revoked)}` : ""}${v.revoked_by ? ` by ${whoText(v.revoked_by, nameOf)}` : ""}`;
    default:
      return v.expires ? `Open · expires ${stopsAt(v.expires, now)}` : "Open · never expires";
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
  m.asked_again ? `${spelled(m.name)} asked to join again` : `${spelled(m.name)} is waiting to join`;
