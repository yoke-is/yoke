// An agent's mark colour in the agents panel and its live view's header, from its kitchen
// state, its questions waiting in the thread, an optional tip it alone is held at, a prompt the lead has, and its task bead (the one its ticket starts with, else the one claimed under its name).

import { state } from "../app";
import { agents } from "../agents";
import { atTip, leadAgents } from "../agentPrompts";
import { agentColor, colorWhy, rowTask, taskBead, type TaskFacts } from "../agentLogic";
import { chat, writableAgents } from "../chat";
import { asksByAsker, CONCIERGE, type AgentAsk } from "../thread";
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

/** The questions `a` asked in `p`'s chat that wait on the viewer's answer, oldest first: the
 *  Concierge's for the project's sous, else those in answer to messages sent to `a`. */
export function questionsOf(p: Project, a: Pick<AgentState, "name" | "role">): readonly AgentAsk[] {
  const by = asksByAsker(chat.threads.get(p.id) ?? [], viewerIn(p.id), writableAgents(p));
  return by.get(a.role === "sous" ? CONCIERGE : a.name) ?? [];
}

/** `borrowed`: the task a row shows from another project's board (a remote agent working the
 *  panel's tasks), whose state colours the mark as the agent's own task would. */
export function markColor(p: Project, a: AgentState, borrowed?: { bead: string; project: string }): { color: LightColor; why: string } {
  const facts = borrowed ? beadFacts(borrowed.project, borrowed.bead) : taskFacts(p.id, a);
  const task = { ...facts, asked: questionsOf(p, a).length > 0, tip: atTip(p, a.name), lead: leadAgents(p).includes(a.name) };
  return { color: agentColor(a, task), why: colorWhy(a, task) };
}

/** The tickets an agent's row reads, the first of them, and the task it shows. `panel` as for `row`. */
export function rowTaskOf(p: Project, a: AgentState, remote = false, panel: string | null = null) {
  const tickets = agents.briefs.get(p.id)?.tickets;
  const first = a.active ? tickets?.[a.active] : undefined;
  const own = taskBead(a, tickets, chat.beadIds.get(p.id) ?? new Set(), chat.beadClaims.get(p.id));
  const task = rowTask(own, first, p.id, remote ? panel : null, chat.beadIds.get(panel ?? "") ?? new Set());
  return { tickets, first, task };
}

/** The colour an agent's square is drawn in, and why, given the task its row shows: its row's mark
 *  and the counts over it both read it here, so they agree whichever rows a folded tree leaves out.
 *  A borrowed task's state comes from the panel's board, so another Mac's square can stay a calmer colour. */
export function agentMark(p: Project, a: AgentState, task: ReturnType<typeof rowTaskOf>["task"]): { color: LightColor; why: string } {
  return markColor(p, a, task && task.project !== p.id ? task : undefined);
}

/** The mark `a`'s row has in the panel on screen, for wherever else it is drawn: its live view's
 *  header and its pills in chat. */
export function shownMark(p: Project, a: AgentState): { color: LightColor; why: string } {
  return agentMark(p, a, rowTaskOf(p, a, true, state.selected).task);
}
