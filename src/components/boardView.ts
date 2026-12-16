import { call, render, setView, state } from "../app";
import { agents } from "../agents";
import { agentName, taskBead } from "../agentLogic";
import { chat, lightFactsChange, messageAuthor, noteBeads, tellConcierge, threadTurns } from "../chat";
import { workersOf } from "../ownerLogic";
import { lightCounts, type Bead } from "../boardLogic";
import { boardView as beadsBoard, type DetailPresentation } from "../board";
import { h } from "../dom";
import { taskStartReason } from "../taskStartLogic";
import type { Project } from "../logic";
import { beadMentions } from "../thread";
import { taskMedia } from "../taskMediaLogic";
import { showInChat } from "./chatView";
import { focusMemory } from "./memoryView";
import { referTo } from "./composer";
import { noticeLine, unreachableBanner, unreachableProblem } from "./status";
import { pageDeployAccess } from "./pageDeploy";

/** The board's own poll keeps the toolbar's blocked badge and the sidebar's status square current,
 *  and Chat's pills and work lines when Chat is showing beside a task (a change made in its
 *  drawer, such as an assignment, is read here first). */
export function onBeads(id: string, beads: Bead[]) {
  const changed = lightFactsChange(id, lightCounts(beads));
  const news = noteBeads(id, beads);
  if (changed || (news && state.view === "chat")) render();
}

/** Bead id → the agents on it, as the agents panel's task pills map them. */
function workers(p: Project) {
  const st = state.status.get(p.id);
  const list = st && typeof st === "object" && "agents" in st ? st.agents : [];
  const tickets = agents.briefs.get(p.id)?.tickets;
  const known = chat.beadIds.get(p.id) ?? new Set<string>();
  const claims = chat.beadClaims.get(p.id);
  return workersOf(list, (a) => agentName(p, a, agents.aliases[p.id]), (a) => taskBead(a, tickets, known, claims));
}

/** The project's agents by the names the agents panel shows. */
function roster(p: Project) {
  const st = state.status.get(p.id);
  return st && typeof st === "object" && "agents" in st ? st.agents : [];
}

export function taskDetailsView(p: Project, close: () => void, showLabel: (label: string) => void): HTMLElement {
  return content(p, {close, showLabel});
}

function content(p: Project, presentation?: DetailPresentation) {
  return beadsBoard(p, call, state.role === "guest", (text) => tellConcierge(p, text), (beads) => onBeads(p.id, beads), {
    pageAccess: () => pageDeployAccess(p.id, state.role !== "host"),
    mentions: (id) => beadMentions(threadTurns(p.id), id),
    messageAuthor: (id) => messageAuthor(p.id, id),
    media: (id, sources) => taskMedia(threadTurns(p.id), id, sources),
    show: (key) => showInChat(p.id, key),
    refer: (id) => referTo(p, id),
    memory: state.role === "guest" ? undefined : (key) => { focusMemory(key); setView("memory"); },
  }, () => workers(p), () => taskStartReason(state.status.get(p.id)), presentation, () => roster(p).map((a) => agentName(p, a, agents.aliases[p.id])), () => {
    const cooks = roster(p).filter((a) => a.role !== "sous");
    return new Map(cooks.map((a) => [agentName(p, a, agents.aliases[p.id]), a.name]));
  });
}

/** Mockup C's board (epic strip, four lanes, card drawer) under the shared toolbar. */
export function boardView(p: Project): HTMLElement {
  const problem = unreachableProblem(p);
  const omitted = state.role === "guest" ? (state.joined?.omitted_beads ?? 0) : 0;
  const note = omitted ? h("p", { class: "notice" }, `${omitted} more task${omitted === 1 ? "" : "s"} on the host's board didn't fit and aren't shown here.`) : null;
  return h("main", { class: "board" }, problem ? unreachableBanner(p, problem) : null, noticeLine(), note, content(p));
}
