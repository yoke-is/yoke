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
export const linkOn = (url: string, bead?: string, canvas?: string) =>
  bead ? `${url}&b=${encodeURIComponent(bead)}${canvas ? `&c=${encodeURIComponent(canvas)}` : ""}` : url;

/** "2 joined", or nothing when the relay couldn't count. */
export function joinedText(joined: number | null): string {
  if (joined === null) return "";
  return joined === 0 ? "No one yet" : `${joined} joined`;
}
