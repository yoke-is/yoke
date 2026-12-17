// The agents panel's Remote group: other Macs' agents, shown in every project this Mac hosts.
// Opening one shows its chat, as selecting a project does.

import { call, loadProjects, removeProject, select, setMode, showNotice, state } from "../app";
import { agentTone, conciergeName, kindOf, stateWord } from "../agentLogic";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { isRemote, isRemoteAgent, isUnreachable, orderAgents, type AgentState, type Project, type UiError } from "../logic";
import { ensureBrief } from "../agents";
import { ensureBeadIds } from "../chat";
import { cachedForm } from "./forms";
import { kindIcon } from "./kindIcon";
import { markColor } from "./agentColor";
import { AGENT_CHAT_LOG_TITLE, agentChatLogButton } from "./agentChatLogPanel";
import { hasAgentTalk } from "./inboxView";
import { renameForm } from "./sidebar";
import { trashButton } from "./trash";
import { remoteProblem } from "../remoteStatus";
import { remoteProblemNote } from "./remoteProblem";
import { CircleAlert, Unplug } from "lucide";
import { icon } from "./icons";
import { menuItem, rowMenu } from "./rowMenu";
import { isGuestIn } from "../role";

/** Draws one of another Mac's agents: the Agents panel's row, passed in so this module needn't import it. */
export type AgentRowOf = (r: Project, a: AgentState) => HTMLElement;

/** Remote agents other than `here`, under a Remote heading; null when there are none, and in someone
 *  else's project, whose agents these aren't. */
export function remoteGroup(here: Project, agentRow: AgentRowOf): HTMLElement | null {
  if (isGuestIn(here.id)) return null;
  const remote = state.projects.filter((r) => r.id !== here.id && isRemoteAgent(r));
  if (!remote.length) return null;
  const ul = h("ul", { class: "agents remote" });
  for (const r of remote) ul.append(remoteRow(r), remoteCooks(r, agentRow));
  // Each keeps its own log, so each with one has a button, named for its Mac.
  const logs = remote.filter((r) => hasAgentTalk(r.id)).map((r) => agentChatLogButton(r, `${AGENT_CHAT_LOG_TITLE}: ${r.name}`));
  return h("section", { class: "remote-group" }, h("div", { class: "panel-head" }, h("h2", {}, "Remote"), ...logs), ul);
}

/** Status is already polled for every project; read task facts without opening its chat. */
function remoteCooks(r: Project, agentRow: AgentRowOf): HTMLElement {
  const st = state.status.get(r.id);
  const wrap = (...children: HTMLElement[]) => h("li", { class: "remote-cooks" }, ...children);
  if (!st || st === "loading") return wrap(h("p", { class: "note remote-cook-state" }, "Checking agents…"));
  if ("kind" in st) return wrap(h("p", { class: "note remote-cook-state" }, isUnreachable(st) ? `Can't reach ${r.kitchen.host}.` : `Couldn't read agents on ${r.kitchen.host}.`));
  if (state.role !== "guest") {
    ensureBrief(r.id, st.agents);
    ensureBeadIds(r.id);
  }
  const cooks = orderAgents(st.agents.filter((a) => a.role !== "sous"));
  if (!cooks.length) return wrap(h("p", { class: "note remote-cook-state" }, "No other agents"));
  return wrap(h("ul", { class: "agents remote-cook-list", "aria-label": `Agents on ${r.name}` }, ...cooks.map((a) => agentRow(r, a))));
}

function remoteRow(r: Project): HTMLElement {
  const st = state.status.get(r.id);
  const problem = remoteProblem(r, st);
  const checking = !st || st === "loading";
  const sous = !problem && st && typeof st === "object" && "agents" in st ? st.agents.find((a) => a.role === "sous") : undefined;
  const tone = sous ? agentTone(sous) : null;
  const status = sous && tone === "ok" ? h("span", { class: "agent-state" }, stateWord(sous)) : null;
  const kind = kindOf(sous?.backend);
  const mark = problem ? h("span", { class: "kind" }, icon(problem.connected ? CircleAlert : Unplug)) : kind ? kindIcon(kind) : h("span", { class: "kind" });
  mark.setAttribute("title", `${conciergeName(r)} on ${r.kitchen.host}${problem ? `, ${problem.label}` : sous ? `, ${stateWord(sous)}` : checking ? ", checking connection" : ", no Concierge in swarm"}`);
  const open = withContext(button(r.name, () => select(r.id), "name"), controlContext(`Open the chat with ${r.name}, an agent on ${r.kitchen.host}`));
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
  return h(
    "li",
    { class: `agent ${problem ? problem.connected ? "problem mark-amber" : "disconnected mark-red" : sous ? `${tone} mark-${markColor(r, sous).color}` : checking ? "checking mark-gray" : "idle mark-gray"}` },
    mark,
    renaming ? cachedForm(`rename:${r.id}:remote`, () => renameForm(r, false)) : h("span", { class: "who" }, open, status, h("span", { class: "badge" }, "remote")),
    more ? h("span", { class: "acts" }, more.button) : null,
    more?.menu,
    h("span", { class: "now" }, `${conciergeName(r)} · ${r.kitchen.host}`),
    problem ? remoteProblemNote(r, problem) : checking ? h("span", { class: "now" }, "Checking connection…") : !sous ? h("span", { class: "now" }, "No Concierge in swarm") : null,
    asking ? forget : null,
  );
}

const toProject = (r: Project) => withContext(button("Add to Projects list", () => void setRemoteAgent(r, false), "link"), controlContext(`List ${r.name} under Projects again`));

/** For a remote project: offer to show it under Remote instead. For a remote agent, which the
 *  sidebar doesn't list: offer the way back. Null otherwise. */
export function makeRemoteAgent(p: Project): HTMLElement | null {
  if (isGuestIn(p.id) || !isRemote(p.kitchen.host)) return null;
  if (isRemoteAgent(p)) return h("p", { class: "note remote-switch" }, "Listed under Remote, not in Projects. ", toProject(p));
  return h(
    "p",
    { class: "note remote-switch" },
    "Another Mac's agent rather than a repo? ",
    withContext(button("Show it under Remote", () => void setRemoteAgent(p, true), "link"), controlContext(`Show ${p.name} as a remote agent, not a project`, p)),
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
