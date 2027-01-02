// Whether an agent's message is spoken to another agent, not to the viewer: "For Dragon: …",
// "@dune, …". What it asks is then not theirs to answer. src-tauri/src/addressed.rs decides the
// same for Away (test-fixtures/agent-addressed-posts.json).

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

const AND = /^\s*for\s|[,;(，、；（]|\s(?:and|&|-)\s/i;
// A full stop can end the list or be inside a name: "John Q. Public".
const STOP = /[.?!](?:\s|$)|[。？！]/;
const bare = (name: string) => name.replace(/^[\s*_]+|[\s*_]+$/g, "");

// An agent may write a whole name after the @, spaces and all: "@李 雷".
const MENTION = /(?<![A-Za-z0-9@])@([\p{L}\p{N}_](?:[\p{L}\p{M}\p{N}_.-]*[\p{L}\p{M}\p{N}_])?)(?=((?:[^\S\n]+[\p{L}\p{M}\p{N}_.-]+){0,3}))/gu;

/** What names are compared by, however they are spaced, joined or marked: a handle's letters and
 *  digits alone. "李 雷" and "@李雷" are one name, as are "田中さくら" and "@田中-さくら". */
const nameKey = (name: string) => mentionKey(name).replace(/[^\p{L}\p{M}\p{N}]/gu, "");

/** Whether `said` is `name`, or one goes on from the other where a name can end: "李雷さん" and
 *  "김민수님" name them, and "田中" is 田中さくら. Latin letters run on ("Anabel" isn't Ana). Other
 *  scripts' longer names count too, so the viewer reads one message too many, never one too few. */
function sameName(said: string, name: string): boolean {
  const goesOn = (short: string, long: string) => !!short && long.startsWith(short) && !/^[0-9]/.test(long.slice(short.length)) && !(/[a-z0-9]$/.test(short) && /^[a-z0-9]/.test(long.slice(short.length)));
  return goesOn(name, said) || (Array.from(said).length > 1 && goesOn(said, name));
}

/** Whether `text` opens by speaking to an agent and not to the viewer too, and @-mentions the
 *  viewer nowhere, in bold and brackets included. */
export function speaksToAgent(text: string, names: AgentNames): boolean {
  if (!/for\s|@/i.test(text)) return false;
  const words = markerLines(stripMarkers(text)).filter((line) => !line.startsWith(">")).join("\n").replace(/[\u200C\u200D]/g, "");
  const viewer = names.viewer.map(nameKey);
  const leads = new Set(names.leads.map(mentionKey));
  const agents = new Set([...names.agents, "all-agents"].map(mentionKey));
  const isViewer = (name: string) => viewer.includes(nameKey(name));
  const reachesViewer = (name: string) => viewer.some((v) => sameName(nameKey(name), v));
  const lead = (name: string) => leads.has(mentionKey(name)) && !isViewer(name);
  const agent = (handle: string) => lead(handle) || (agents.has(mentionKey(handle)) && !isViewer(handle));
  /** Whether `name`, in the list "For …:" gives, is an agent's. */
  const listed = (name: string) => (name.startsWith("@") ? agent(name.slice(1)) : lead(name));
  for (const [, handle, after] of words.matchAll(MENTION)) {
    const more = after.split(/\s+/).filter(Boolean);
    for (let n = 0; n <= more.length; n++) if (reachesViewer(handle + more.slice(0, n).join(""))) return false;
  }
  // "**For Dragon:**" is written as a signature is, so the start is tried as it stands too.
  return [words.replace(/^[\s*_]+/, ""), words.replace(BEFORE, "")].some((said) => {
    const handle = BY_HANDLE.exec(said)?.[1];
    const name = BY_NAME.exec(said)?.[1];
    if (!(handle && agent(handle)) && !name?.split(AND).every((n) => listed(bare(n)))) return false;
    // Everyone it opens by naming: "For Dragon, AP and Marlow: …".
    return !said.split(/[:：—–\n]/)[0].split(AND).flatMap((n) => [n, ...n.split(STOP)]).some(reachesViewer);
  });
}
