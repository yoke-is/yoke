// An agent's mark colour in the agents panel and its live view's header, from its kitchen
// state, its questions waiting in the thread, a prompt that waits on the person, an optional tip it alone is held at, a prompt the lead has, and its task bead (the one its ticket starts with, else the one claimed under its name).

import { state } from "../app";
import { agents } from "../agents";
import { atTip, leadAgents, waitingAgents } from "../agentPrompts";
import { agentColor, colorWhy, macClaim, rowTask, taskBead, type OtherAgents, type TaskFacts } from "../agentLogic";
import { chat, isBlockedBead, writableAgents } from "../chat";
import { stillAsked } from "../taskAsks";
import { asksByAsker, CONCIERGE, type AgentAsk } from "../thread";
import type { LightColor } from "../agentLogic";
import { isRemote, type AgentState, type Project } from "../logic";
import { otherMacs, viewerIn } from "../role";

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

/** The tickets an agent's row reads, the first of them, and the task it shows. `panel` as for `row`. */
export function rowTaskOf(p: Project, a: AgentState, remote = false, panel: string | null = null) {
  const tickets = agents.briefs.get(p.id)?.tickets;
  const first = a.active ? tickets?.[a.active] : undefined;
  const own = taskBead(a, tickets, chat.beadIds.get(p.id) ?? new Set(), chat.beadClaims.get(p.id));
  // A blocked task the agent only claimed gives way to one it works on from the panel's board.
  const stuck = !!own && isBlockedBead(p.id, own) && !taskBead(a, tickets, chat.beadIds.get(p.id) ?? new Set(), undefined);
  const sure = stuck ? null : own;
  const board = remote ? panel : null;
  // `remote` also covers this Mac's agents in a project that isn't open: only another Mac's sign after their Mac.
  const claim = board && board !== p.id && !sure && isRemote(p.kitchen.host) ? claimOn(board, p, a) : null;
  const claimed = stuck && board && claim?.bead && isBlockedBead(board, claim.bead) ? null : claim?.bead;
  const task = rowTask(sure, first, p.id, board, chat.beadIds.get(board ?? "") ?? new Set(), claimed) ?? rowTask(own, first, p.id, null, new Set());
  return { tickets, first, task, unsure: !task && !!claim?.unsure };
}

/** The task `a`, on another Mac `r`, claimed on `panel`'s board. */
function claimOn(panel: string, r: Project, a: AgentState): ReturnType<typeof macClaim> {
  return macClaim(a.name, macOf(r), chat.beadClaims.get(panel), otherAgents(panel, r, a), (bead) => isBlockedBead(panel, bead));
}

const macOf = (p: Project) => ({ host: p.kitchen.host, name: p.name });

const agentNames = (p: Project): string[] | null => {
  const st = state.status.get(p.id);
  return st && typeof st === "object" && "agents" in st ? st.agents.map((x) => x.name) : null;
};

/** The agents `panel`'s panel lists beside `a` on another Mac `r`, by Mac, and those beside it in `r`
 *  when the panel doesn't list `r` (its agents open in the side panel all the same).
 *  A project that shares `r`'s swarm lists `a` itself again. */
function otherAgents(panel: string, r: Project, a: AgentState): OtherAgents {
  const here = state.projects.find((x) => x.id === panel);
  if (!here) return [{ mac: null, agents: null }];
  const names = (x: Project) => {
    const same = x.kitchen.host === r.kitchen.host && x.kitchen.name === r.kitchen.name;
    return same ? (agentNames(x) ?? []).filter((n) => n !== a.name) : agentNames(x);
  };
  return [...new Set([here, ...otherMacs(here), r])].map((x) => ({ mac: x.id === panel && !isRemote(x.kitchen.host) ? null : macOf(x), agents: names(x) }));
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
