import "./agentReference.css";
import { agentName, kindOf, type Kind } from "../agentLogic";
import { button, h } from "../dom";
import type { AgentState, Project } from "../logic";
import { repainted } from "../messageReads";
import { markColor } from "./agentColor";
import { kindIcon } from "./kindIcon";

/** A pattern for `name` in any case. */
const anyCase = (name: string) => [...name].map((c) => (c.toLowerCase() === c.toUpperCase() ? c.replace(ESCAPE, "\\$&") : `(?:${c.toLowerCase()}|${c.toUpperCase()})`)).join("");
const ESCAPE = /[.*+?^${}()|[\]\\]/g;

/** Resolve prose names against this project's current roster, never a global alias list. `had`: the
 *  agents it has ever had. One no longer here is named only with its @, in any case, and its pill
 *  opens nothing. A name `isPerson` knows stays text: the chat never shows a person as an agent. */
export function agentReferences(
  p: Project,
  text: string,
  roster: AgentState[],
  aliases: Record<string, string> | undefined,
  open: (project: Project, cook: string) => void,
  had: readonly string[] = [],
  isPerson: (name: string) => boolean = () => false,
): (Node | string)[] {
  const names = new Map<string, AgentState | null>();
  for (const agent of roster) {
    for (const name of new Set([agent.name, agentName(p, agent, aliases)])) {
      if (!name) continue;
      const previous = names.get(name);
      names.set(name, previous === undefined || previous?.name === agent.name ? agent : null);
    }
  }
  const here = new Set([...names.keys()].map((name) => name.toLowerCase()));
  // A long-lived project has had hundreds of agents: only the ones written here go in the pattern.
  const written = text.toLowerCase();
  const left = new Map(had.filter((name) => !here.has(name.toLowerCase()) && written.includes(`@${name.toLowerCase()}`)).map((name) => [name.toLowerCase(), name]));
  const candidates = [
    ...[...names.keys()].filter(name => names.get(name)).map((name) => ({ name, pattern: `@?${name.replace(ESCAPE, "\\$&")}` })),
    ...[...left.values()].map((name) => ({ name, pattern: `@${anyCase(name)}` })),
  ].sort((a, b) => b.name.length - a.name.length);
  if (!candidates.length) return [text];
  // Include an optional @ in the match so the same boundary excludes paths and email addresses.
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_@/.-])(?:${candidates.map((c) => c.pattern).join("|")})(?![\\p{L}\\p{N}_/-]|\\.[\\p{L}\\p{N}_])`, "gu");
  const runs: (Node | string)[] = [];
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index!;
    if (index > start) runs.push(text.slice(start, index));
    const name = match[0].replace(/^@/, "");
    const agent = names.get(name);
    runs.push(isPerson(name) ? match[0] : agent ? agentPill(p, agent, match[0], open) : leftPill(left.get(match[0].slice(1).toLowerCase()) ?? match[0].slice(1)));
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

/** The pill of an agent that has left, whose runtime isn't known any more. */
const leftPill = (name: string) => h("span", { class: "chip agent-pill", title: name }, ...pillWords(null, `@${name}`));

/** `agent`'s pill in `p`, as `said` names it: pressing it calls `open`, which shows the agent. */
export function agentPill(p: Project, agent: AgentState, said: string, open: (project: Project, cook: string) => void): HTMLElement {
  const pill = button(pillWords(kindOf(agent.backend), said), () => open(p, agent.name), "chip agent-pill");
  pill.dataset.agent = agent.name;
  pill.dataset.project = p.id;
  pill.dataset.said = said;
  repainted(() => paint(p, pill, agent));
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
