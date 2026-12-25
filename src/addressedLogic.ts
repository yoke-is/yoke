// Whether an agent's message is spoken to another agent, not to the viewer: "For Dragon: …",
// "@dune, …". What it asks is then not theirs to answer. src-tauri/src/addressed.rs decides the
// same for Away (test-fixtures/agent-addressed-posts.json).

import { mentionsAny } from "./peopleMentionLogic";
import { markerLines, mentionKey, stripMarkers } from "./thread";

export interface AgentNames {
  /** Every project's Concierge: the only agents "For NAME:" can mean without an @, because other
   *  agents can be called an ordinary word ("For design: …"). */
  leads: readonly string[];
  /** What else reaches an agent after an @. */
  agents: readonly string[];
  /** The viewer's own handles. They win over an agent's, so nothing asked of the viewer is missed. */
  viewer: readonly string[];
}

// Who wrote it, the tasks it is about and an ARCI letter can come first.
const BEFORE = /^\s*(?:\*\*[^*\n]+:\*\*\s+)?(?:re: \S+\s+)*[*_]*(?:\[[ARCI]\]\s*)?[*_]*/;
const BY_NAME = /^for\s+([^\n:,—–*]{1,80}?)[*_]*\s*[:,—–][*_]*\s*([^\s:,]*)/i;
// A bare "@dune is stuck" or "@dune can't" is about the agent, not to it.
const BY_HANDLE = /^(?:for\s+)?@([\p{L}\p{N}_](?:[\p{L}\p{M}\p{N}_.-]*[\p{L}\p{M}\p{N}_])?)(?:[\s,]+@[\p{L}\p{M}\p{N}_.-]+)*[*_]*(?:\s*[:,—–]|\s+(?:please|what|which|who|when|where|why|how|(?:can|could|will|would|do|did|are|were|have|should|shall|may)\s+(?:you|we|i))(?![\p{L}\p{N}_]))/iu;

/** Whether `text` opens by speaking to an agent and @-mentions the viewer nowhere. */
export function speaksToAgent(text: string, names: AgentNames): boolean {
  if (!/for\s|@/i.test(text)) return false;
  const words = markerLines(stripMarkers(text)).filter((line) => !line.startsWith(">")).join("\n");
  if (mentionsAny(words, names.viewer)) return false;
  const viewer = new Set(names.viewer.map(mentionKey));
  const leads = new Set(names.leads.map(mentionKey));
  const agents = new Set(names.agents.map(mentionKey));
  const lead = (name: string) => leads.has(mentionKey(name.trim())) && !viewer.has(mentionKey(name.trim()));
  const agent = (handle: string) => lead(handle) || (agents.has(mentionKey(handle)) && !viewer.has(mentionKey(handle)));
  // "**For Dragon:**" is written as a signature is, so the start is tried as it stands too.
  return [words.replace(/^[\s*_]+/, ""), words.replace(BEFORE, "")].some((said) => {
    const handle = BY_HANDLE.exec(said);
    if (handle && agent(handle[1])) return true;
    const name = BY_NAME.exec(said);
    return !!name && name[1].split(" and ").every(lead) && !viewer.has(mentionKey(name[2]));
  });
}
