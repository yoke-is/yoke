import type { Target } from "./thread";

/** Whether this window offers Cancel on its own unanswered message: always in a project this Mac
 *  runs; in a joined one, to an admitted Owner or Collaborator the project still lets in. `browser`: for
 *  a message that already went, which only Yoke for Mac can ask to cancel; one still waiting is
 *  withdrawn from either. The project owner's app checks the role and that the
 *  message is theirs again. */
export function mayCancel(role: "host" | "guest" | "fresh", room?: { access?: string; admitted: boolean; removed: boolean; deleted?: boolean; left_org?: boolean } | null, browser = false): boolean {
  if (role === "host") return true;
  return role === "guest" && !browser && !!room && room.admitted && !room.removed && !room.deleted && !room.left_org && (room.access === "owner" || room.access === "lead" || room.access === "collaborator");
}

/** The longest line the swarm runtime types into an agent's session. */
export const STEER_MAX = 500;

/** Why an invited Owner's steer can't go: the host's app holds every request from invited people
 *  for the host's Approve, and a steer is typed into an agent at once. */
export const OWNER_STEER_HELD = "The owner approves each request to their agents first, so a steer can't go. Press Enter to send it as a message.";

/** Where a steer goes, or why it can't: only the host steers (an invited Owner's would skip the
 *  host's Approve), one cook at a time, with one line and no quote, since the words are typed into
 *  that cook's live session. `access`: a guest's role in the room. */
export function steerRefusal(role: "host" | "guest" | "fresh", t: Target, context?: string, access?: string): string | { project: string; cook: string; body: string } {
  if (role === "guest" && access === "owner") return OWNER_STEER_HELD;
  if (role !== "host") return "Only an Admin can steer an agent. Press Enter to send it to the Concierge.";
  if (t.kind !== "cook") return "Steer goes to one agent: start the message with its @name.";
  const body = t.body.trim();
  if (!body) return `Say something after @${t.cook}.`;
  if (context?.trim()) return "A quote can't be steered. Remove it, or press Enter to queue the message.";
  if (/[\r\n]/.test(body) || [...body].length > STEER_MAX) return `Steer takes one line of at most ${STEER_MAX} characters. Press Enter to queue it instead.`;
  return { project: t.project, cook: t.cook, body };
}
