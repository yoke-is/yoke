import "./agentReference.css";
import { agentName, kindOf } from "../agentLogic";
import { button } from "../dom";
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
    const agent = names.get(match[1])!;
    const kind = kindOf(agent.backend);
    const pill = button([kind ? kindIcon(kind) : null, match[0]], () => open(p, agent.name), "chip agent-pill");
    pill.dataset.agent = agent.name;
    pill.dataset.said = match[0];
    paint(p, pill, agent);
    runs.push(pill);
    start = index + match[0].length;
  }
  if (start < text.length) runs.push(text.slice(start));
  return runs.length ? runs : [text];
}

/** An agent pill's colour and the words that explain it, from the agent's current state. */
function paint(p: Project, pill: HTMLElement, agent: AgentState) {
  const { color, why } = markColor(p, agent);
  for (const c of [...pill.classList]) if (c.startsWith("mark-")) pill.classList.remove(c);
  pill.classList.add(`mark-${color}`);
  pill.title = why;
  pill.setAttribute("aria-label", `Live view of ${pill.dataset.said}: ${why}`);
}

/** Repaint the agent pills in `nodes` (kept from an earlier draw) for the agents' state now. */
export function repaintAgentPills(p: Project, nodes: Node[], roster: AgentState[]) {
  for (const node of nodes) {
    if (!(node instanceof Element)) continue;
    for (const pill of node.querySelectorAll<HTMLElement>(".agent-pill[data-agent]")) {
      const agent = roster.find((a) => a.name === pill.dataset.agent);
      if (agent) paint(p, pill, agent);
    }
  }
}
