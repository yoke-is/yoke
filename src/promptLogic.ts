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
  /** Whether the project's lead has it or the person does (`prompt_route.rs`); none when no lead can take it. */
  route?: { at: "lead" } | { at: "unanswered" } | { at: "escalated"; doing: string; why: string; recommendation: string };
}

/** Whether a prompt is the person's to answer now: not an optional tip, nor one the lead has. */
export const forPerson = (x: AgentPrompt): boolean => !x.optional && !withLead(x);
export const withLead = (x: AgentPrompt): boolean => x.route?.at === "lead";

/** What one read of agents' screens found (`agent_prompts`). */
export interface PromptRead {
  prompts: AgentPrompt[];
  /** The agents whose screens couldn't be read: whether they are at a prompt isn't known. */
  unread: string[];
}

/**
 * The line left after a press that found its prompt changed or gone, by its agent's shown name. It
 * quotes no line of the prompt: a real prompt's subject can start with the agent's earlier output.
 */
export function pressedTooLate(name: string): string {
  return `Nothing was pressed: ${name}'s question had changed or left its screen before the answer reached it.`;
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

/**
 * What a failed answer to `name`'s question says, by the error's kind; it never claims a press that
 * may not have happened.
 */
export function answerFailed(kind: string | undefined, detail: string, name: string): string {
  if (kind === "timeout") return `The answer may have gone through. Check ${name} before answering again.`;
  if (kind === "unreachable") return `Couldn't reach ${name}'s Mac, so nothing was pressed (${detail}). Try again when it's back.`;
  // The press checks the prompt's line is still showing: it changed or left after the read.
  if (kind === "failed" && /\bexpected\b/i.test(detail) && !/argument/i.test(detail)) return pressedTooLate(name);
  if (kind === "invalid") return detail;
  return `Couldn't answer ${name} (${detail}).`;
}
