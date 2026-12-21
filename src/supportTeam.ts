// Yoke's customer success group, as yoke.is lists it for the signed-in person: each member by an
// opaque handle and the name they go by, never an account id. The composer's @ menu offers them in
// every project once a piece says what picking one does (provideSupportMention); a pick opens that
// piece's side panel and puts nothing in the project's chat.
import { call } from "./app";
import { browserGuest } from "./platform";
import type { Project } from "./logic";
import { connectionsRunning } from "./stopSignal";
import { mentionKey } from "./thread";

export interface SupportMember {
  handle: string;
  name: string;
}

/** How long a read of the group stands before the menu reads it again. */
export const TEAM_MS = 5 * 60_000;

let kept: { user: string; at: number; members: SupportMember[] } | null = null;
let reading: Promise<SupportMember[]> | null = null;
let readFor: string | null = null;

/** The group for `user` (the signed-in person's id; null when signed out), read again when older
 *  than {@link TEAM_MS} or read for someone else. Signed out, or a read that fails, gives none. */
export function supportTeam(user: string | null, now = Date.now()): Promise<SupportMember[]> {
  if (!user || browserGuest) {
    kept = null;
    return Promise.resolve([]);
  }
  if (kept?.user === user && now - kept.at < TEAM_MS) return Promise.resolve(kept.members);
  if (reading && readFor === user) return reading;
  readFor = user;
  const read: Promise<SupportMember[]> = call<SupportMember[]>("support_team")
    .then((members) => (Array.isArray(members) ? members : []))
    .catch(() => [] as SupportMember[])
    .then((members) => {
      // A read that finished after a sign-out or a switch of account is dropped.
      if (readFor === user) kept = { user, at: Date.now(), members };
      return members;
    })
    .finally(() => {
      if (reading === read) reading = null;
    });
  reading = read;
  return read;
}

/** The group as last read for `user`, starting a read when that is stale and nothing is stopped;
 *  `then` runs once it ends. */
export function supportTeamNow(user: string | null, then: () => void, now = Date.now()): SupportMember[] {
  if (!user) {
    kept = null;
    return [];
  }
  const fresh = kept?.user === user && now - kept.at < TEAM_MS;
  if (!fresh && connectionsRunning()) void supportTeam(user, now).then(then);
  return kept?.user === user ? kept.members : [];
}

/** Forgets the group, as at a sign-out. */
export function forgetSupportTeam() {
  kept = null;
  readFor = null;
  reading = null;
}

/** What picking a member in the @ menu does, in project `p`. */
export type SupportMentionAction = (p: Project, member: SupportMember) => void;
let action: SupportMentionAction | null = null;
let fallback: SupportMentionAction | null = null;

/** Called by the piece that opens a conversation with a member; null takes it back. The @ menu offers
 *  the group only while one is set. A `fallback` (a support ticket) is used only while no piece
 *  that talks to the member themself is set. */
export function provideSupportMention(open: SupportMentionAction | null, o: { fallback?: boolean } = {}) {
  if (o.fallback) fallback = open;
  else action = open;
}

export const supportMentionAction = () => action ?? fallback;

/** The members whose name or handle starts with `query`, by name, or none while nothing would open. */
export function supportChoices(members: readonly SupportMember[], query: string): SupportMember[] {
  if (!supportMentionAction()) return [];
  const q = mentionKey(query);
  return members
    .filter((m) => mentionKey(m.name).startsWith(q) || m.name.toLowerCase().split(/\s+/).some((w) => mentionKey(w).startsWith(q)))
    .sort((a, b) => a.name.localeCompare(b.name));
}
