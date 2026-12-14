import { call, render, setView, state } from "../app";
import { agents } from "../agents";
import { agentName, taskBead } from "../agentLogic";
import { chat, lightFactsChange, noteBeads, tellConcierge, threadTurns } from "../chat";
import { workersOf } from "../ownerLogic";
import { lightCounts, type Bead } from "../boardLogic";
import { boardView as beadsBoard } from "../board";
import { h } from "../dom";
import { taskStartReason } from "../taskStartLogic";
import type { Project } from "../logic";
import { beadMentions } from "../thread";
import { taskMedia } from "../taskMediaLogic";
import { showInChat } from "./chatView";
import { focusMemory, savedMemory, savedTrail } from "./memoryView";
import { referTo } from "./composer";
import { noticeLine, unreachableBanner, unreachableProblem } from "./status";

/** The board's own poll keeps the toolbar's blocked badge and the sidebar's status square current;
 *  nothing else outside the board needs redrawing. */
function onBeads(id: string, beads: Bead[]) {
  const changed = lightFactsChange(id, lightCounts(beads));
  noteBeads(id, beads);
  if (changed) render();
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

/** Mockup C's board (epic strip, four lanes, card drawer) under the shared toolbar. */
export function boardView(p: Project): HTMLElement {
  const problem = unreachableProblem(p);
  const omitted = state.role === "guest" ? (state.joined?.omitted_beads ?? 0) : 0;
  const note = omitted ? h("p", { class: "notice" }, `${omitted} more task${omitted === 1 ? "" : "s"} on the host's board didn't fit and aren't shown here.`) : null;
  return h("main", { class: "board" }, problem ? unreachableBanner(p, problem) : null, noticeLine(), note, beadsBoard(p, call, state.role === "guest", (text) => tellConcierge(p, text), (beads) => onBeads(p.id, beads), {
    mentions: (id) => beadMentions(threadTurns(p.id), id),
    media: (id, sources) => taskMedia(threadTurns(p.id), id, sources),
    show: (key) => showInChat(p.id, key),
    refer: (id) => referTo(p, id),
    memory: state.role === "guest" ? undefined : (key) => { focusMemory(key); setView("memory"); },
    memoryDetail: (key) => {
      const m = state.role === "guest" ? undefined : savedMemory(p.id, key);
      return { project: p.id, storageKey: m?.key, text: m?.text, trail: m && savedTrail(m) };
    },
  }, () => workers(p), () => taskStartReason(state.status.get(p.id))));
}
