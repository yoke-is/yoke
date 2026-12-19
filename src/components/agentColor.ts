// An agent's mark colour in the agents panel and its live view's header, from its kitchen
// state, its questions waiting in the thread, and its task bead (the one its ticket starts with, else the one claimed under its name).

import { agents } from "../agents";
import { agentColor, colorWhy, taskBead, type TaskFacts } from "../agentLogic";
import { chat, writableAgents } from "../chat";
import { askersWaiting, CONCIERGE } from "../thread";
import type { LightColor } from "../agentLogic";
import type { AgentState, Project } from "../logic";
import { viewerIn } from "../role";

/** The bead an agent works on, and what the board says of it. */
export function taskFacts(project: string, a: Pick<AgentState, "name" | "active">): { bead: string | null } & TaskFacts {
  const bead = taskBead(a, agents.briefs.get(project)?.tickets, chat.beadIds.get(project) ?? new Set(), chat.beadClaims.get(project));
  return bead ? beadFacts(project, bead) : { bead };
}

/** What the board says of `bead` in `project`. */
function beadFacts(project: string, bead: string): { bead: string } & TaskFacts {
  return { bead, column: chat.beadColumns.get(project)?.get(bead) ?? null, needsYou: chat.beadNeedsYou.get(project)?.has(bead) ?? false };
}

/** `borrowed`: the task a row shows from another project's board (a remote agent working the
 *  panel's tasks), whose state colours the mark as the agent's own task would. */
export function markColor(p: Project, a: AgentState, borrowed?: { bead: string; project: string }): { color: LightColor; why: string } {
  const askers = askersWaiting(chat.threads.get(p.id) ?? [], viewerIn(p.id), writableAgents(p));
  const facts = borrowed ? beadFacts(borrowed.project, borrowed.bead) : taskFacts(p.id, a);
  const task = { ...facts, asked: askers.has(a.role === "sous" ? CONCIERGE : a.name) };
  return { color: agentColor(a, task), why: colorWhy(a, task) };
}

/** A drawn agent row whose mark asks for someone: red (held, asking, or its task needs you) or
 *  amber (its task is blocked). A folded tree level still lists these. */
export function owesPerson(row: HTMLElement): boolean {
  return row.classList.contains("mark-red") || row.classList.contains("mark-amber");
}
