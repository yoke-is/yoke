// Owners' own agents in a shared project, near the foot of the agents panel: each under its
// person, as the host approved them. They run on their person's Mac, so none of the host's own
// controls (live view, ⋯ menu) apply, and their state isn't known yet.
import { showNotice, state } from "../app";
import { kindOf } from "../agentLogic";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { ownerAgentGroups, ownerAgentLine, type SharedOwnerAgent } from "../ownerAgentsLogic";
import { avatar } from "../photos";
import { isGuestIn } from "../role";
import { hostOwnerAgents, removeOwnerAgent } from "../room";
import { kindIcon } from "./kindIcon";

/** The list: the host's own from the room, an invited person's from what the host shared. */
function listed(p: Project): SharedOwnerAgent[] {
  if (!isGuestIn(p.id)) return hostOwnerAgents(p);
  const st = state.status.get(p.id);
  return st && typeof st === "object" && "agents" in st ? (st.owner_agents ?? []) : [];
}

/** Null when no Owner has an agent here. */
export function ownerAgentsGroup(p: Project): HTMLElement | null {
  const groups = ownerAgentGroups(listed(p));
  if (!groups.length) return null;
  const host = !isGuestIn(p.id);
  return h(
    "section",
    { class: "owner-agents-group" },
    h("h2", {}, "Admins' agents"),
    h(
      "ul",
      { class: "owner-agents" },
      ...groups.flatMap((g) => [
        h("li", { class: "owner-agents-head", title: `${g.name}'s own agents, on their Mac` }, avatar(g.name, null), h("span", { class: "owner-name" }, g.name)),
        ...g.agents.map((a) => row(p, a, host)),
      ]),
    ),
  );
}

function row(p: Project, a: SharedOwnerAgent, host: boolean): HTMLElement {
  const kind = kindOf(a.runtime);
  const remove = host && !a.waiting
    ? withContext(
        button("Remove", () => void removeOwnerAgent(p, a).then((why) => why && showNotice(`Couldn't remove ${a.name}: ${why}`)), "btn danger owner-agent-remove"),
        controlContext(`Remove ${a.name}, ${a.owner || "an Admin"}'s agent, from ${p.name}`, p),
      )
    : null;
  return h(
    "li",
    { class: `owner-agent${a.waiting ? " waiting" : ""}` },
    h("span", { class: "owner-agent-who" }, kind ? kindIcon(kind) : null, h("span", { class: "name" }, a.name), remove),
    h("span", { class: "note" }, ownerAgentLine(a)),
  );
}
