// An agent's mark colour in the agents panel and its live view's header, from its kitchen
// state, its questions waiting in the thread, a prompt that waits on the person, an optional tip it alone is held at, a prompt the lead has, and its task bead (the one its ticket starts with, else the one claimed under its name).

import { agents } from "../agents";
import { atTip, leadAgents, waitingAgents } from "../agentPrompts";
import { agentColor, colorWhy, taskBead, type TaskFacts } from "../agentLogic";
import { chat, writableAgents } from "../chat";
import { stillAsked } from "../taskAsks";
import { asksByAsker, CONCIERGE, type AgentAsk } from "../thread";
import type { LightColor } from "../agentLogic";
import type { AgentState, Project } from "../logic";
import { viewerIn } from "../role";
import { answeredIn } from "../answeredAsks";

/** The bead an agent works on, and what the board says of it. */
export function taskFacts(project: string, a: Pick<AgentState, "name" | "active">): { bead: string | null } & TaskFacts {
  const bead = taskBead(a, agents.briefs.get(project)?.tickets, chat.beadIds.get(project) ?? new Set(), chat.beadClaims.get(project));
  return bead ? beadFacts(project, bead) : { bead };
}

/** What the board says of `bead` in `project`. */
function beadFacts(project: string, bead: string): { bead: string } & TaskFacts {
  return { bead, column: chat.beadColumns.get(project)?.get(bead) ?? null, needsYou: chat.beadNeedsYou.get(project)?.has(bead) ?? false };
}

/** The questions `a` asked in `p`'s chat that wait on the viewer's answer, oldest first: the
 *  Concierge's for the project's sous, else those in answer to messages sent to `a`. */
export function questionsOf(p: Project, a: Pick<AgentState, "name" | "role">): readonly AgentAsk[] {
  const by = asksByAsker(chat.threads.get(p.id) ?? [], viewerIn(p.id), writableAgents(p), answeredIn(viewerIn(p.id), p.id));
  // Every agent's, since another may have asked the same again.
  const still = new Set(stillAsked(p.id, [...by.values()].flat()));
  return (by.get(a.role === "sous" ? CONCIERGE : a.name) ?? []).filter((e) => still.has(e));
}

/** `borrowed`: the task a row shows from another project's board (a remote agent working the
 *  panel's tasks), whose state colours the mark as the agent's own task would. */
export function markColor(p: Project, a: AgentState, borrowed?: { bead: string; project: string }): { color: LightColor; why: string } {
  const facts = borrowed ? beadFacts(borrowed.project, borrowed.bead) : taskFacts(p.id, a);
  const task = { ...facts, asked: questionsOf(p, a).length > 0 || waitingAgents(p).includes(a.name), tip: atTip(p, a.name), lead: leadAgents(p).includes(a.name) };
  return { color: agentColor(a, task), why: colorWhy(a, task) };
}
