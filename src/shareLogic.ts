// What the Share this Project dialog shows for each role's secret link.
import type { RoomRole } from "./room";

/** A secret link as `room_link` and `room_links` return it. `url` carries the room key. */
export interface LinkView {
  id: string;
  role: RoomRole;
  url: string;
  created: number;
  /** How many people are in the room through it; null when the relay couldn't say. */
  joined: number | null;
}

/** The three role cards, most access first. */
export const ROLE_CARDS: readonly { role: RoomRole; label: string; can: string }[] = [
  { role: "owner", label: "Owner", can: "Full access" },
  { role: "collaborator", label: "Collaborator", can: "Can add, can't delete" },
  { role: "viewer", label: "Viewer", can: "Can only view" },
];

export const linkFor = (links: readonly LinkView[] | undefined, role: RoomRole) => links?.find((l) => l.role === role);

/** The link to copy: opened from a card's canvas, it opens on that card. */
export const linkOn = (url: string, bead?: string) => (bead ? `${url}&b=${encodeURIComponent(bead)}` : url);

/** "2 joined", or nothing when the relay couldn't count. */
export function joinedText(joined: number | null): string {
  if (joined === null) return "";
  return joined === 0 ? "No one yet" : `${joined} joined`;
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
  /** Who made it; null when the host did. */
  by: string | null;
  /** Who revoked it; null when the host did or it isn't revoked. */
  revoked_by: string | null;
  people: { name: string; admitted: boolean }[];
}

const ROLE_NAMES: Record<RoomRole, string> = { owner: "Owner", collaborator: "Collaborator", viewer: "Viewer" };
const day = (ms: number) => new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });

/** "Owner secret link" or "Viewer single-use invite". */
export function inviteTitle(v: InviteView): string {
  return `${ROLE_NAMES[v.role] ?? "Collaborator"} ${v.reusable ? "secret link" : "single-use invite"}`;
}

/** Who made it and when: "Made by you · Dec 14". */
export function inviteMade(v: InviteView): string {
  return `Made by ${v.by ?? "you"}${v.created ? ` · ${day(v.created)}` : ""}`;
}

/** Where it stands: open (and until when), used, expired or revoked (and by whom). */
export function inviteState(v: InviteView): string {
  switch (v.status) {
    case "used":
      return "Used";
    case "expired":
      return v.expires ? `Expired ${day(v.expires)}` : "Expired";
    case "revoked":
      return `Revoked${v.revoked ? ` ${day(v.revoked)}` : ""}${v.revoked_by ? ` by ${v.revoked_by}` : ""}`;
    default:
      return v.reusable || !v.expires ? "Open · never expires" : `Open · expires ${day(v.expires)}`;
  }
}

/** What became of someone who joined through it. */
export const personOutcome = (p: { admitted: boolean }) => (p.admitted ? "In the project" : "Waiting for Admit");
