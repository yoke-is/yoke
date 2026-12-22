// Pure logic for an agent stopped at a numbered choice on its screen (a
// permission prompt): which agents to read, and the words for who waits.
// No DOM, no Tauri.

import { notTakingTickets } from "./agentLogic";
import type { AgentState } from "./logic";

/** A prompt found on an agent's screen (`agent_prompts`); option `i` is answered with `i + 1`. */
export interface AgentPrompt {
  id: string;
  project: string;
  agent: string;
  question: string;
  /** The lines above the options, plain: what the question is about. */
  subject?: string;
  excerpt?: string;
  /** None when the prompt's first lines may be off the agent's screen: it can't be answered from here. */
  options?: string[];
  /** A question that takes several answers (its options are boxes to tick): no options either. */
  multi_select?: boolean;
  /** An optional offer or tip of the agent's tool ("Not now", "Don't show again"): nothing waits on it. */
  optional?: boolean;
}

/** What one read of agents' screens found (`agent_prompts`). */
export interface PromptRead {
  prompts: AgentPrompt[];
  /** The agents whose screens couldn't be read: whether they are at a prompt isn't known. */
  unread: string[];
}

/** The first line a prompt's card shows: the first line above its options, else its question. */
export function askTitle(ask: Pick<AgentPrompt, "subject" | "question">): string {
  return (ask.subject ?? "").split("\n").find((l) => l.trim())?.trim() || ask.question.trim();
}

/** The line left after a press that found its prompt no longer on the agent's screen. */
export function pressedTooLate(name: string, ask: Pick<AgentPrompt, "subject" | "question">): string {
  return `Nothing was pressed: ${name}'s question \u201c${askTitle(ask)}\u201d was no longer on its screen.`;
}

/** The line left where real prompts were when they closed on their own, by the shown names of their agents. */
export function closedOnItsOwn(names: string[]): string {
  if (names.length < 2) return `${names[0] ?? ""}'s question closed without an answer from here: it was answered in its terminal, or is no longer needed.`;
  const list = `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${list}'s questions closed without an answer from here: they were answered in their terminals, or are no longer needed.`;
}

/**
 * Whose screens to read: agents kitchen holds (it says "blocked, needs approval"),
 * and the Concierge while it works, since a prompt stops it mid-ticket.
 */
export function promptCandidates(agents: Pick<AgentState, "name" | "role" | "state" | "blocked">[]): string[] {
  return agents.filter((a) => (a.blocked && !notTakingTickets(a)) || (a.role === "sous" && a.state === "busy")).map((a) => a.name);
}

/** "Concierge is waiting on you", "Concierge and Bea are waiting on you". */
export function waitingWhy(names: string[]): string {
  const list = names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${list} ${names.length === 1 ? "is" : "are"} waiting on you`;
}

/** What a failed answer says, by the error's kind; it never claims a press that may not have happened. */
export function answerFailed(kind: string | undefined, detail: string): string {
  if (kind === "timeout") return "The answer may have gone through. Check the agent before answering again.";
  if (kind === "unreachable") return `Couldn't reach the agent's Mac, so nothing was pressed (${detail}). Try again when it's back.`;
  if (kind === "failed" && /\bexpected\b/i.test(detail) && !/argument/i.test(detail)) return "Nothing was pressed: the question left the screen just before the answer.";
  if (kind === "invalid") return detail;
  return `Couldn't answer (${detail}).`;
}
