// The agents panel's Remote group: other Macs' agents, shown in every project.
// Opening one shows its chat, as selecting a project does.

import { call, loadProjects, removeProject, select, setMode, showNotice, state } from "../app";
import { agentName, agentTone, conciergeName, heldDetails, heldLine, kindOf, stateWord, taskBead } from "../agentLogic";
import { agentContext, controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { isRemote, isRemoteAgent, isUnreachable, orderAgents, type AgentState, type Project, type UiError } from "../logic";
import { agents, ensureBrief } from "../agents";
import { chat, ensureBeadIds } from "../chat";
import { beadChip } from "./beadChip";
import { cachedForm } from "./forms";
import { kindIcon } from "./kindIcon";
import { markColor } from "./agentColor";
import { renameForm } from "./sidebar";
import { trashButton } from "./trash";
import { remoteProblem } from "../remoteStatus";
import { remoteProblemNote } from "./remoteProblem";
import { CircleAlert, Unplug } from "lucide";
import { icon } from "./icons";
import { menuItem, rowMenu } from "./rowMenu";

/** Remote agents other than `here`, under a Remote heading; null when there are none. */
export function remoteGroup(here: Project): HTMLElement | null {
  const remote = state.projects.filter((r) => r.id !== here.id && isRemoteAgent(r));
  if (!remote.length) return null;
  const ul = h("ul", { class: "agents remote" });
  for (const r of remote) ul.append(remoteRow(r), remoteCooks(r));
  return h("section", { class: "remote-group" }, h("h2", {}, "Remote"), ul);
}

/** Status is already polled for every project; read task facts without opening its chat. */
function remoteCooks(r: Project): HTMLElement {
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
  return wrap(h("ul", { class: "agents remote-cook-list", "aria-label": `Agents on ${r.name}` }, ...cooks.map((a) => remoteCook(r, a))));
}

function remoteCook(r: Project, a: AgentState): HTMLElement {
  const kind = kindOf(a.backend);
  const { color, why } = markColor(r, a);
  const mark = kind ? kindIcon(kind) : h("span", { class: "kind" });
  mark.setAttribute("title", `${kind ? `${kind.label}, ` : ""}${why}`);
  const name = agentName(r, a, agents.aliases[r.id]);
  const task = taskBead(a, agents.briefs.get(r.id)?.tickets, chat.beadIds.get(r.id) ?? new Set(), chat.beadClaims.get(r.id));
  const pill = task ? beadChip(task, r.id, { beforeOpen: () => select(r.id) }) : null;
  pill?.classList.add("task-pill");
  const line = heldLine(a) || [stateWord(a), (a.queued ?? 0) > 0 ? `${a.queued} queued` : ""].filter(Boolean).join(" · ");
  return withContext(h("li", { class: `agent remote-cook ${agentTone(a)} mark-${color}`, "data-cook": a.name }, mark,
    h("span", { class: "who" }, h("span", { class: "name", title: name === a.name ? name : `${name} · ${a.name}` }, name)),
    h("span", { class: "acts" }, pill), h("span", { class: "now", ...(heldDetails(a) ? { title: heldDetails(a) } : {}) }, line)), agentContext(r, a));
}

function remoteRow(r: Project): HTMLElement {
  const st = state.status.get(r.id);
  const problem = remoteProblem(r, st);
  const checking = !st || st === "loading";
  const sous = !problem && st && typeof st === "object" && "agents" in st ? st.agents.find((a) => a.role === "sous") : undefined;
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
            withContext(menuItem("Add to Projects list", () => void setRemoteAgent(r, false), "List it with your projects"), controlContext(`List ${r.name} under Projects again`)),
            forget && !asking
              ? withContext(menuItem("Forget", () => forget.click(), `Remove it from Yoke; ${r.kitchen.host} keeps it`), controlContext(`Remove ${r.name}`))
              : null,
          ],
        )
      : null;
  return h(
    "li",
    { class: `agent ${problem ? problem.connected ? "problem mark-amber" : "disconnected mark-red" : sous ? `${agentTone(sous)} mark-${markColor(r, sous).color}` : checking ? "checking mark-gray" : "idle mark-gray"}` },
    mark,
    renaming ? cachedForm(`rename:${r.id}:remote`, () => renameForm(r, false)) : h("span", { class: "who" }, open, h("span", { class: "badge" }, "remote")),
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
  if (state.role === "guest" || !isRemote(p.kitchen.host)) return null;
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
