// An agent's mark colour in the agents panel and its live view's header, from its kitchen
// state, its questions waiting in the thread, an optional tip it alone is held at, a prompt the lead has, and its task bead (the one its ticket starts with, else the one claimed under its name).

import { agents } from "../agents";
import { state } from "../app";
import { atTip, leadAgents } from "../agentPrompts";
import { agentColor, colorWhy, taskBead, type TaskFacts } from "../agentLogic";
import { chat, writableAgents } from "../chat";
import { asksByAsker, CONCIERGE, type AgentAsk } from "../thread";
import type { LightColor } from "../agentLogic";
import { isRemote, type AgentState, type Project } from "../logic";
import { viewerIn } from "../role";

/** Each project's agents as last read, for while its Mac can't be reached. */
const lastAgents = new Map<string, readonly Pick<AgentState, "name">[]>();
function agentsLastRead(id: string): readonly Pick<AgentState, "name">[] {
  const st = state.status.get(id);
  if (st && typeof st === "object" && "agents" in st) lastAgents.set(id, st.agents);
  return lastAgents.get(id) ?? [];
}

/** The bead an agent works on, from its own project's list. `unsure`: another Mac's agent whose only
 *  sign of one is a claim under its bare name, which an agent of that name in another swarm listing
 *  the same task may have made. A swarm that can't be read counts by its agents as last read: were
 *  any name possible there, one Mac asleep would hide the tasks of every other Mac's agents. */
export function ownTask(project: string, a: Pick<AgentState, "name" | "active" | "task">): { bead: string | null; unsure: boolean } {
  const claims = chat.beadClaims.get(project);
  const told = taskBead(a, agents.briefs.get(project)?.tickets, chat.beadIds.get(project) ?? new Set(), undefined);
  const claimed = told ? undefined : claims?.get(a.name);
  if (!claimed) return { bead: told, unsure: false };
  const mac = state.projects.find((x) => x.id === project)?.kitchen;
  const unsure = !!mac && isRemote(mac.host) && state.projects.filter((x) => {
    const named = agentsLastRead(x.id).some((other) => other.name === a.name);
    const sameSwarm = x.kitchen.host === mac.host && x.kitchen.name === mac.name;
    return named && !sameSwarm && !!chat.beadIds.get(x.id)?.has(claimed);
  }).length > 0;
  return { bead: unsure ? null : claimed, unsure };
}

/** The bead an agent works on, and what the board says of it. */
export function taskFacts(project: string, a: Pick<AgentState, "name" | "active">): { bead: string | null } & TaskFacts {
  const { bead } = ownTask(project, a);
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
