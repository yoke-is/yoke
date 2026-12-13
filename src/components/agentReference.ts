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
  // Paths, email addresses and longer identifiers are not references to an agent.
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_@/.-])(?:${escaped.join("|")})(?![\\p{L}\\p{N}_/-]|\\.[\\p{L}\\p{N}_])`, "gu");
  const runs: (Node | string)[] = [];
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index!;
    if (index > start) runs.push(text.slice(start, index));
    const agent = names.get(match[0])!;
    const kind = kindOf(agent.backend);
    const { color, why } = markColor(p.id, agent);
    const pill = button([kind ? kindIcon(kind) : null, match[0]], () => open(p, agent.name), `chip agent-pill mark-${color}`);
    pill.title = why;
    pill.setAttribute("aria-description", why);
    pill.setAttribute("aria-label", `Live view of ${match[0]}`);
    runs.push(pill);
    start = index + match[0].length;
  }
  if (start < text.length) runs.push(text.slice(start));
  return runs.length ? runs : [text];
}
