import "./agentReference.css";
import { agentName, kindOf, type Kind } from "../agentLogic";
import { button, h } from "../dom";
import type { AgentState, Project } from "../logic";
import { markColor } from "./agentColor";
import { kindIcon } from "./kindIcon";

/** Resolve prose names against this project's current roster, never a global alias list. */
export function agentReferences(
  p: Project,
  text: string,
  roster: AgentState[],
  aliases: Record<string, string> | undefined,
  open: (project: Project, cook: string) => void,
): (Node | string)[] {
  const names = new Map<string, AgentState | null>();
  for (const agent of roster) {
    for (const name of new Set([agent.name, agentName(p, agent, aliases)])) {
      if (!name) continue;
      const previous = names.get(name);
      names.set(name, previous === undefined || previous?.name === agent.name ? agent : null);
    }
  }
  const candidates = [...names.keys()].filter(name => names.get(name)).sort((a, b) => b.length - a.length);
  if (!candidates.length) return [text];
  const escaped = candidates.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // Include an optional @ in the match so the same boundary excludes paths and email addresses.
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_@/.-])@?(${escaped.join("|")})(?![\\p{L}\\p{N}_/-]|\\.[\\p{L}\\p{N}_])`, "gu");
  const runs: (Node | string)[] = [];
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index!;
    if (index > start) runs.push(text.slice(start, index));
    runs.push(agentPill(p, names.get(match[1])!, match[0], open));
    start = index + match[0].length;
  }
  if (start < text.length) runs.push(text.slice(start));
  return runs.length ? runs : [text];
}

/** What an agent's pill shows: its runtime's icon and its name. The @ it was mentioned by stays in
 *  the pill's text, so a copy of the message keeps it, but takes no room. */
export function pillWords(kind: Kind | null, said: string): Node[] {
  const name = said.replace(/^@/, "");
  return [...(kind ? [kindIcon(kind)] : []), h("span", { class: "agent-name" }, ...(name !== said ? [h("span", { class: "mention-at" }, "@")] : []), name)];
}

/** `agent`'s pill in `p`, as `said` names it: pressing it calls `open`, which shows the agent. */
export function agentPill(p: Project, agent: AgentState, said: string, open: (project: Project, cook: string) => void): HTMLElement {
  const pill = button(pillWords(kindOf(agent.backend), said), () => open(p, agent.name), "chip agent-pill");
  pill.dataset.agent = agent.name;
  pill.dataset.project = p.id;
  pill.dataset.said = said;
  paint(p, pill, agent);
  return pill;
}

/** An agent pill's colour and the words that explain it, from the agent's current state. */
function paint(p: Project, pill: HTMLElement, agent: AgentState) {
  const { color, why } = markColor(p, agent);
  for (const c of [...pill.classList]) if (c.startsWith("mark-")) pill.classList.remove(c);
  pill.classList.add(`mark-${color}`);
  pill.title = why;
  pill.setAttribute("aria-label", `Details for ${pill.dataset.said}: ${why}`);
}

/** Repaint the agent pills in `nodes` (kept from an earlier draw) for the agents' state now: one
 *  of `p`'s from `roster`, another project's agent from its own project's, which `elsewhere` gives. */
export function repaintAgentPills(p: Project, nodes: Node[], roster: readonly AgentState[], elsewhere: (project: string) => [Project, readonly AgentState[]] | undefined = () => undefined) {
  for (const node of nodes) {
    if (!(node instanceof Element)) continue;
    for (const pill of node.querySelectorAll<HTMLElement>(".agent-pill[data-agent]")) {
      const [owner, agents] = !pill.dataset.project || pill.dataset.project === p.id ? [p, roster] : (elsewhere(pill.dataset.project) ?? [null, []]);
      const agent = agents.find((a) => a.name === pill.dataset.agent);
      if (owner && agent) paint(owner, pill, agent);
    }
  }
}
