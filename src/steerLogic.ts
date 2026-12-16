import type { Target } from "./thread";

/** Whether this window offers Cancel on its own unanswered message: always in a project this Mac
 *  runs; in a joined one, to an admitted Owner or Collaborator the project still lets in, in Yoke
 *  for Mac (the browser can't ask yet). The project owner's app checks the role and that the
 *  message is theirs again. */
export function mayCancel(role: "host" | "guest" | "fresh", room?: { access?: string; admitted: boolean; removed: boolean; deleted?: boolean; left_org?: boolean } | null, browser = false): boolean {
  if (role === "host") return true;
  return role === "guest" && !browser && !!room && room.admitted && !room.removed && !room.deleted && !room.left_org && (room.access === "owner" || room.access === "collaborator");
}

/** The longest line the swarm runtime types into an agent's session. */
export const STEER_MAX = 500;

/** Where a steer goes, or why it can't: only an Owner steers, the host or an invited one (the host's app
 *  checks the guest again), one cook at a time, with one line and no quote, since the words are
 *  typed into that cook's live session. `access`: a guest's role in the room. */
export function steerRefusal(role: "host" | "guest" | "fresh", t: Target, context?: string, access?: string): string | { project: string; cook: string; body: string } {
  if (role === "fresh" || (role === "guest" && access !== "owner")) return "Only an Owner can steer an agent. Press Enter to send it to the Concierge.";
  if (t.kind !== "cook") return "Steer goes to one agent: start the message with its @name.";
  const body = t.body.trim();
  if (!body) return `Say something after @${t.cook}.`;
  if (context?.trim()) return "A quote can't be steered. Remove it, or press Enter to queue the message.";
  if (/[\r\n]/.test(body) || [...body].length > STEER_MAX) return `Steer takes one line of at most ${STEER_MAX} characters. Press Enter to queue it instead.`;
  return { project: t.project, cook: t.cook, body };
}
