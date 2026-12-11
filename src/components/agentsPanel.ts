import { state } from "../app";
import { agentContext, withContext } from "../context";
import { h } from "../dom";
import { agentRow, isUnreachable, orderAgents, type Project } from "../logic";

/** Right panel in the chat view: the project's agents, from `kitchen status`. */
export function agentsPanel(p: Project): HTMLElement {
  const st = state.status.get(p.id);
  let body: Node;
  if (st === undefined || st === "loading") body = h("p", { class: "note" }, "Checking…");
  else if ("kind" in st) body = h("p", { class: "note" }, isUnreachable(st) ? `Can't reach ${p.kitchen.host}.` : st.message);
  else {
    const ul = h("ul", { class: "agents" });
    for (const a of orderAgents(st.agents)) {
      const r = agentRow(a);
      ul.append(
        withContext(
          h(
            "li",
            { class: `agent${r.busy ? " busy" : " idle"}` },
            r.busy ? h("span", { class: "dot busy" }) : h("span", {}),
            h("span", { class: "who" }, h("b", {}, r.name), h("span", { class: "role" }, r.role)),
            r.line ? h("span", { class: "now" }, r.line) : null,
          ),
          agentContext(p, a),
        ),
      );
    }
    body = ul;
  }
  return h("aside", { class: "panel" }, h("h2", {}, `Agents in ${p.name}`), body);
}
