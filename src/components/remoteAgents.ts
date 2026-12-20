// The agents panel's other Macs: each of the host's other Macs, with its lead and its agents,
// shown in every project this Mac hosts. Opening one shows its chat, as selecting a project does.

import { call, loadProjects, removeProject, select, setMode, showNotice, state } from "../app";
import { conciergeName, heldLine } from "../agentLogic";
import { owesPerson } from "./agentColor";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { isRemote, isRemoteAgent, isUnreachable, orderAgents, type AgentState, type Project, type UiError } from "../logic";
import { ensureBrief } from "../agents";
import { ensureBeadIds } from "../chat";
import { cachedForm } from "./forms";
import { AGENT_CHAT_LOG_TITLE, agentChatLogButton } from "./agentChatLogPanel";
import { hasAgentTalk } from "./inboxView";
import { renameForm } from "./sidebar";
import { trashButton } from "./trash";
import { remoteProblem } from "../remoteStatus";
import { remoteProblemNote } from "./remoteProblem";
import { CircleAlert, Monitor, Unplug } from "lucide";
import { icon } from "./icons";
import { menuItem, rowMenu } from "./rowMenu";
import { isGuestIn } from "../role";
import { isFolded } from "../agentOpen";
import { atDepth, macLevel, treeCaret } from "./treeFold";

/** Draws one of another Mac's agents: the Agents panel's row, passed in so this module needn't import it. */
export type AgentRowOf = (r: Project, a: AgentState) => HTMLElement;

/** The Mac the person opened from a project's panel, and that project, for the Mac's way back. */
let openedFrom: { from: string; to: string } | null = null;

/** The host's other Macs, other than `here`; none in someone else's project, whose agents these aren't. */
export function otherMacs(here: Project): Project[] {
  if (isGuestIn(here.id)) return [];
  return state.projects.filter((r) => r.id !== here.id && isRemoteAgent(r));
}

/** Each other Mac's row, with `counts` of its agents (how many are working and idle), then its lead
 *  with its agents nested under it. A folded Mac, or every Mac when the person's agents are folded
 *  (`personFolded`), lists only what a person must act on: the agents held on something, and a Mac
 *  whose connection or agents can't be read, with its row. */
export function macRows(here: Project, agentRow: AgentRowOf, counts?: (r: Project) => HTMLElement | null, personFolded = false): HTMLElement[] {
  return otherMacs(here).flatMap((r) => {
    const folded = personFolded || isFolded(macLevel(r.id));
    const st = state.status.get(r.id);
    const trouble = !!remoteProblem(r, st) || (!!st && st !== "loading" && "kind" in st);
    const head = personFolded && !trouble ? null : remoteRow(r, here);
    const badge = head ? counts?.(r) : null;
    if (head && badge) head.querySelector(":scope > .who")?.append(badge);
    return [head, remoteCooks(r, agentRow, folded)].filter((x): x is HTMLElement => !!x);
  });
}

/** The heading over this Mac's own agents, when the person has other Macs too. */
export function thisMacHead(p: Project): HTMLElement {
  const where = isRemote(p.kitchen.host) ? p.kitchen.host : "This Mac";
  return atDepth(h("li", { class: "mac-head" }, treeCaret(macLevel(p.id), `Agents on ${where}`, h("span", { class: "kind" }, icon(Monitor)), h("span", { class: "name" }, where))), 1);
}

/** Status is already polled for every project; read task facts without opening its chat. Folded,
 *  only its held agents and those marked red or amber, or why its agents can't be read, are listed, and nothing
 *  otherwise. */
function remoteCooks(r: Project, agentRow: AgentRowOf, folded = false): HTMLElement | null {
  const st = state.status.get(r.id);
  const wrap = (...children: HTMLElement[]) => atDepth(h("li", { class: "remote-cooks" }, ...children), 2);
  if (!st || st === "loading") return folded ? null : wrap(h("p", { class: "note remote-cook-state" }, "Checking agents…"));
  if ("kind" in st) return wrap(h("p", { class: "note remote-cook-state" }, isUnreachable(st) ? `Can't reach ${r.kitchen.host}.` : `Couldn't read agents on ${r.kitchen.host}.`));
  if (state.role !== "guest") {
    ensureBrief(r.id, st.agents);
    ensureBeadIds(r.id);
  }
  // The Mac's lead is drawn as this Mac's is, with its agents nested under it.
  const all = orderAgents(st.agents);
  const lead = all.some((a) => a.role === "sous");
  const rows = all.flatMap((a) => {
    const row = agentRow(r, a);
    if (folded && !heldLine(a) && !owesPerson(row)) return [];
    const child = lead && a.role !== "sous";
    if (child) row.classList.add("agent-child");
    return [atDepth(row, child ? 1 : 0)];
  });
  if (!rows.length) return null;
  return wrap(h("ul", { class: "agents remote-cook-list", "aria-label": `Agents on ${r.name}` }, ...rows));
}

/** The Mac's own row: its name opens its chat; how it is connected shows here, and its lead's
 *  state on the lead's row under it. */
function remoteRow(r: Project, here: Project): HTMLElement {
  const st = state.status.get(r.id);
  const problem = remoteProblem(r, st);
  const checking = !st || st === "loading";
  const sous = !problem && st && typeof st === "object" && "agents" in st ? st.agents.find((a) => a.role === "sous") : undefined;
  const mark = h("span", { class: "kind" }, icon(problem ? problem.connected ? CircleAlert : Unplug : Monitor));
  mark.setAttribute("title", `${r.kitchen.host}${problem ? `, ${problem.label}` : checking ? ", checking connection" : sous ? `, ${conciergeName(r)} leads it` : ", no Concierge in swarm"}`);
  const open = withContext(button(r.name, () => { openedFrom = { from: here.id, to: r.id }; select(r.id); }, "name"), controlContext(`Open the chat with ${r.name}, an agent on ${r.kitchen.host}`));
  open.setAttribute("title", `Message ${conciergeName(r)} on ${r.kitchen.host}`);
  const host = state.role !== "guest";
  // Renamed here because the sidebar, where projects are renamed, doesn't list it.
  const renaming = host && state.mode.kind === "rename" && state.mode.id === r.id;
  // The sidebar doesn't list it, so forgetting it is here; its question takes a line of its own.
  const forget = host ? trashButton(`remove:${r.id}`, `Remove ${r.name}`, `Forget ${r.name}?`, "Forget", () => removeProject(r)) : null;
  const asking = !!forget?.classList.contains("ask-del");
  // Its name opens the chat, so Rename is in the ⋯ menu, which leaves the name as it is on hover.
  const more =
    host && !renaming
      ? rowMenu(
          `remote:${r.id}`,
          r.name,
          [
            withContext(menuItem("Rename", () => setMode({ kind: "rename", id: r.id }), "Change its name in Yoke"), controlContext(`Rename ${r.name}`)),
            forget && !asking
              ? withContext(menuItem("Forget", () => forget.click(), `Remove it from Yoke; ${r.kitchen.host} keeps it`), controlContext(`Remove ${r.name}`))
              : null,
          ],
        )
      : null;
  // It keeps its own agent-to-agent log, so it has its own button.
  const log = hasAgentTalk(r.id) ? agentChatLogButton(r, `${AGENT_CHAT_LOG_TITLE}: ${r.name}`) : null;
  return atDepth(h(
    "li",
    { class: `agent mac-head remote-mac ${problem ? problem.connected ? "problem mark-amber" : "disconnected mark-red" : checking ? "checking mark-gray" : "idle mark-gray"}` },
    renaming ? cachedForm(`rename:${r.id}:remote`, () => renameForm(r, false)) : h("span", { class: "who" }, treeCaret(macLevel(r.id), `Agents on ${r.name}`, mark), open),
    more || log ? h("span", { class: "acts" }, log, more?.button) : null,
    more?.menu,
    problem ? remoteProblemNote(r, problem) : checking ? h("span", { class: "now" }, "Checking connection…") : !sous ? h("span", { class: "now" }, "No Concierge in swarm") : null,
    asking ? forget : null,
  ), 1);
}

const toProject = (r: Project) => withContext(button("Add to Projects list", () => void setRemoteAgent(r, false), "link"), controlContext(`List ${r.name} under Projects again`));

/** For a remote project: offer to show it as one of the person's Macs instead. For one of those
 *  Macs, which the sidebar doesn't list: the way back to the project it was opened from, and the
 *  way to list it under Projects. Null otherwise. */
export function makeRemoteAgent(p: Project): HTMLElement | null {
  // The way back lasts while that Mac stays selected; reached another way later, it has none.
  if (openedFrom && state.selected !== openedFrom.to) openedFrom = null;
  if (isGuestIn(p.id) || !isRemote(p.kitchen.host)) return null;
  if (isRemoteAgent(p)) {
    const from = openedFrom?.to === p.id ? state.projects.find((x) => x.id === openedFrom!.from) : undefined;
    const back = from ? withContext(button(`Back to ${from.name}`, () => select(from.id), "link back"), controlContext(`Go back to ${from.name}`, from)) : null;
    return h("p", { class: "note remote-switch" }, back, back ? h("br") : null, "Shown with your Macs, not in Projects. ", toProject(p));
  }
  return h(
    "p",
    { class: "note remote-switch" },
    "Another Mac's agent rather than a repo? ",
    withContext(button("Show it with your Macs", () => void setRemoteAgent(p, true), "link"), controlContext(`Show ${p.name} as one of your Macs, not a project`, p)),
  );
}

async function setRemoteAgent(p: Project, agent: boolean) {
  try {
    await call("set_remote_agent", { id: p.id, agent });
  } catch (e) {
    showNotice(`Couldn't change ${p.name}: ${(e as UiError).message}`);
  }
  await loadProjects();
}
