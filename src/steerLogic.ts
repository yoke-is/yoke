import type { Target } from "./thread";

/** The longest line the swarm runtime types into an agent's session. */
export const STEER_MAX = 500;

/** Where a steer goes, or why it can't: only an Owner or Collaborator steers, the host or an invited one (the host's app
 *  checks the guest again), one cook at a time, with one line and no quote, since the words are
 *  typed into that cook's live session. `access`: a guest's role in the room. */
export function steerRefusal(role: "host" | "guest" | "fresh", t: Target, context?: string, access?: string): string | { project: string; cook: string; body: string } {
  if (role === "fresh" || (role === "guest" && access !== "owner" && access !== "collaborator")) return "Only an Owner or Collaborator can steer an agent. Press Enter to send it to the Concierge.";
  if (t.kind !== "cook") return "Steer goes to one agent: start the message with its @name.";
  const body = t.body.trim();
  if (!body) return `Say something after @${t.cook}.`;
  if (context?.trim()) return "A quote can't be steered. Remove it, or press Enter to queue the message.";
  if (/[\r\n]/.test(body) || [...body].length > STEER_MAX) return `Steer takes one line of at most ${STEER_MAX} characters. Press Enter to queue it instead.`;
  return { project: t.project, cook: t.cook, body };
}
