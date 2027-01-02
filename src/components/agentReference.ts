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

/** Chinese, Japanese and Korean put no space between a name and what follows it. */
const UNSPACED = String.raw`[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]`;
/** What can't follow a name, so a longer word, a path or an address holds none. `but`: what can. */
const end = (but = "") => String.raw`(?!${but}[\p{L}\p{N}_/-]|\.[\p{L}\p{N}_])`;
/** The end of `name` written with its @: those scripts can follow directly a name in another. */
const atEnd = (name: string) => end(new RegExp(`${UNSPACED}$`, "u").test(name) ? "" : `(?!${UNSPACED})`);
const spaced = (name: string) => /\s/.test(name);

/** The agents `text` can name, longest name first: each one's pattern, and whom a match names. */
function namesIn(p: Project, text: string, roster: readonly AgentState[], aliases: Record<string, string> | undefined, had: readonly string[]) {
  const names = new Map<string, AgentState | null>();
  const anyCased = new Map<string, AgentState | null>();
  const add = (to: Map<string, AgentState | null>, name: string, agent: AgentState) => {
    const previous = to.get(name);
    to.set(name, previous === undefined || previous?.name === agent.name ? agent : null);
  };
  for (const agent of roster) {
    for (const name of new Set([agent.name, agentName(p, agent, aliases)])) {
      if (!name) continue;
      add(names, name, agent);
      add(anyCased, name.toLowerCase(), agent);
    }
  }
  // A long-lived project has had hundreds of agents: only the ones written here go in the pattern.
  const written = text.toLowerCase();
  const left = new Map(had.filter((name) => !anyCased.has(name.toLowerCase()) && written.includes(`@${name.toLowerCase()}`)).map((name) => [name.toLowerCase(), name]));
  const exact = (name: string) => name.replace(ESCAPE, "\\$&");
  const candidates = [
    ...[...names.keys()].filter((name) => names.get(name)).flatMap((name) => {
      // A name with a space is taken in any case, or its first word would name another agent.
      const at = spaced(name) && anyCased.get(name.toLowerCase()) ? anyCase(name) : exact(name);
      return [{ name, at: true, pattern: `@${at}${atEnd(name)}` }, { name, at: false, pattern: `${exact(name)}${end()}` }];
    }),
    ...[...left.values()].map((name) => ({ name, at: true, pattern: `@${anyCase(name)}${atEnd(name)}` })),
  ].sort((a, b) => b.name.length - a.name.length);
  /** The agent `said` names and its name as the pill shows it: its own spelling. One with no `agent` has left. */
  const named = (said: string): { agent?: AgentState; said: string } => {
    const name = said.replace(/^@/, "");
    const exactly = names.get(name);
    if (exactly) return { agent: exactly, said };
    const key = name.toLowerCase();
    const agent = anyCased.get(key);
    if (agent) return { agent, said: `@${[...names.keys()].find((n) => n.toLowerCase() === key)}` };
    return { said: left.get(key) ?? name };
  };
  return { candidates, named };
}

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
  const { candidates, named } = namesIn(p, text, roster, aliases, had);
  if (!candidates.length) return [text];
  // The @ is part of the match so the same boundary excludes paths and email addresses.
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_@/.-])(?:${candidates.map((c) => c.pattern).join("|")})`, "gu");
  const runs: (Node | string)[] = [];
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index!;
    if (index > start) runs.push(text.slice(start, index));
    const { agent, said } = named(match[0]);
    runs.push(isPerson(match[0].replace(/^@/, "")) ? match[0] : agent ? agentPill(p, agent, said, open) : leftPill(said));
    start = index + match[0].length;
  }
  if (start < text.length) runs.push(text.slice(start));
  return runs.length ? runs : [text];
}

/** Whether an agent's whole name with a space in it ("@Fern Helper") starts at the @ at `at` in
 *  `text`, which names that agent and not the one its first word does. */
export function spacedAgentAt(p: Project, text: string, roster: readonly AgentState[], aliases: Record<string, string> | undefined, had: readonly string[]): (at: number) => boolean {
  const patterns = namesIn(p, text, roster, aliases, had).candidates.filter((c) => c.at && spaced(c.name)).map((c) => c.pattern);
  if (!patterns.length) return () => false;
  const pattern = new RegExp(patterns.join("|"), "uy");
  // A message's source can have Markdown's closing _ after the name.
  const source = text.replace(/_(?![\p{L}\p{N}])/gu, " ");
  return (at) => {
    pattern.lastIndex = at;
    return pattern.test(source);
  };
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
