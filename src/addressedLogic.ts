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
  /** The viewer's own handles, and the groups' that reach them. They win over an agent's, so nothing asked of the viewer is missed. */
  viewer: readonly string[];
}

// Who wrote it, the tasks it is about and an ARCI letter can come first.
const BEFORE = /^\s*(?:\*\*[^*\n]+:\*\*\s+)?(?:re: \S+\s+)*[*_]*(?:\[[ARCI]\]\s*)?[*_]*/;
const BY_NAME = /^for\s+([^\n:,—–]{1,80})[:,—–]/i;
// A bare "@dune is stuck" or "@dune can't" is about the agent, not to it.
const BY_HANDLE = /^(?:for\s+)?@([\p{L}\p{N}_](?:[\p{L}\p{M}\p{N}_.-]*[\p{L}\p{M}\p{N}_])?)(?:[\s,]+@[\p{L}\p{M}\p{N}_.-]+)*[*_]*(?:\s*[:,—–]|\s+(?:please|what|which|who|when|where|why|how|(?:can|could|will|would|do|did|are|were|have|should|shall|may)\s+(?:you|we|i))(?![\p{L}\p{N}_]))/iu;

const AND = /^\s*for\s|[,;(]|\s(?:and|&|-)\s/i;
// A full stop can end the list or be inside a name: "John Q. Public".
const STOP = /[.?!](?:\s|$)/;
const bare = (name: string) => name.replace(/^[\s*_]+|[\s*_]+$/g, "");

/** Whether `text` opens by speaking to an agent and not to the viewer too, and @-mentions the
 *  viewer nowhere, in bold and brackets included. */
export function speaksToAgent(text: string, names: AgentNames): boolean {
  if (!/for\s|@/i.test(text)) return false;
  const words = markerLines(stripMarkers(text)).filter((line) => !line.startsWith(">")).join("\n");
  const viewer = new Set(names.viewer.map(mentionKey));
  const leads = new Set(names.leads.map(mentionKey));
  const agents = new Set([...names.agents, "all-agents"].map(mentionKey));
  const isViewer = (name: string) => viewer.has(mentionKey(name));
  const lead = (name: string) => leads.has(mentionKey(name)) && !isViewer(name);
  const agent = (handle: string) => lead(handle) || (agents.has(mentionKey(handle)) && !isViewer(handle));
  /** Whether `name`, in the list "For …:" gives, is an agent's. */
  const listed = (name: string) => (name.startsWith("@") ? agent(name.slice(1)) : lead(name));
  // The parser wants a space before the @, and takes a "_" after the handle as part of it.
  if (mentionsAny(words.replace(/[^\p{L}\p{M}\p{N}\s@](?=@)|_(?![\p{L}\p{N}_])/gu, " "), names.viewer)) return false;
  // "**For Dragon:**" is written as a signature is, so the start is tried as it stands too.
  return [words.replace(/^[\s*_]+/, ""), words.replace(BEFORE, "")].some((said) => {
    const handle = BY_HANDLE.exec(said)?.[1];
    const name = BY_NAME.exec(said)?.[1];
    if (!(handle && agent(handle)) && !name?.split(AND).every((n) => listed(bare(n)))) return false;
    // Everyone it opens by naming: "For Dragon, AP and DROdio: …".
    return !said.split(/[:—–\n]/)[0].split(AND).flatMap((n) => [n, ...n.split(STOP)]).some((n) => isViewer(bare(n).split(/[^\p{L}\p{M}\p{N}_\u200C\u200D]+/u).map((w) => w.replace(/^[\p{M}\u200C\u200D]+|[\u200C\u200D]+$/gu, "")).filter(Boolean).join("-")));
  });
}
