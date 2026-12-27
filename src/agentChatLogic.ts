import { inlineText, stripMarkers, waitingAsks, type Author, type ChatEvent } from "./thread";
import { parseMarkdown, type Block } from "./markdown";
import { LOCAL } from "./logic";
import { beadReferences } from "./beadReferenceLogic";

/** A standalone agent activity record, optionally marked as needing a human answer. */
export interface AgentChat {
  type: "agent_chat";
  id: string;
  at: number;
  /** `person`: the host, posting into the thread from Yoke's window. */
  from: { name: string; project: string; mac?: string; person?: boolean };
  /** `person`: the host, when Yoke's note answers a request the host sent. */
  to: { name: string; project: string; mac?: string; person?: boolean };
  text: string;
  activity?: "ticket" | "report" | "hired" | "clocked_out";
  /** Lifecycle without requester attribution: inferred roster (true) or source history (false). */
  observed?: boolean;
  file?: string;
  reply_to?: string;
  is_final?: boolean;
  request_hash?: string;
  resend_of?: string;
  /** A post to several agents: the id its copies share. */
  thread?: string;
}

type Hosts = { id: string; kitchen: { host: string } }[];
const hostOf = (end: AgentChat["from"], projects: Hosts) => projects.find((p) => p.id === end.project)?.kitchen.host;

/** The Mac one end of an exchange runs on: the name the record carries, else its project's host. */
export function agentChatMac(end: AgentChat["from"], projects: Hosts): string | undefined {
  const h = hostOf(end, projects);
  return end.mac || (h === undefined ? undefined : h === LOCAL ? "this Mac" : h);
}

/** "this Mac → imac": where each end of an exchange runs, when they're on different Macs. Whether
 *  they differ comes from the hosts running their projects; a Mac the record names is only how it's
 *  shown. Without both hosts, only two recorded names can tell; otherwise no label, not a guess. */
export function agentChatMacs(e: AgentChat, projects: Hosts): string {
  const [fromHost, toHost] = [hostOf(e.from, projects), hostOf(e.to, projects)];
  const apart = fromHost !== undefined && toHost !== undefined ? fromHost !== toHost : !!e.from.mac && !!e.to.mac && e.from.mac !== e.to.mac;
  const [from, to] = [agentChatMac(e.from, projects), agentChatMac(e.to, projects)];
  return apart && from && to && from !== to ? `${from} → ${to}` : "";
}

/** The project chat: every human-facing event, plus agent lines still waiting on this viewer.
 *  A waiting line is given as `waitingAsks` words it. Routine agent traffic belongs to the agent-to-agent chat log. */
export function projectChatEvents(events: ChatEvent[], viewer: Author, reachable: ReadonlySet<string>, answered?: ReadonlySet<string>): ChatEvent[] {
  const waiting = new Map(waitingAsks(events, viewer, reachable, answered).filter((e) => e.type === "agent_chat").map((e) => [e.id, e]));
  return events.filter((e) => e.type !== "agent_chat" || waiting.has(e.id)).map((e) => (e.type === "agent_chat" ? waiting.get(e.id)! : e));
}

/** The agent-to-agent chat log: every agent line, oldest first. */
export function agentChatLog(events: ChatEvent[]): AgentChat[] {
  return events.filter((e): e is AgentChat => e.type === "agent_chat").sort((a, b) => a.at - b.at);
}

/** A recorded line never changes, so each is read once however often the log is drawn. */
const previews = new WeakMap<AgentChat, string>();

/** A readable one-line preview, with Markdown and protocol markers removed. */
export function agentPreview(e: AgentChat): string {
  let text = previews.get(e);
  if (text === undefined) previews.set(e, (text = oneLine(e)));
  return text;
}

function oneLine(e: AgentChat): string {
  const text = (b: Block): string => b.kind === "image" ? b.alt : b.kind === "code" ? b.text : b.kind === "p" || b.kind === "heading" ? inlineText(b.inline) : b.kind === "table" ? [b.header, ...b.rows].flat().map(inlineText).join(" ") : b.kind === "quote" ? b.blocks.map(text).join(" ") : b.items.map(inlineText).join(" ");
  return parseMarkdown(stripMarkers(e.text)).map(text).join(" ").replace(/\s+/g, " ").trim();
}

/** The most of a line its log row shows; opening the row shows all of it. */
const ROW_TEXT = 160;

/** What a log row says of a line: the task a ticket is about, which gets a pill of its own ahead of
 *  the text, and the text, without that task's id when it opens with it. A pull request's address is
 *  its short name there, and the text is cut at a space, so a number in it is whole or not there. */
export function logRow(e: AgentChat, known: ReadonlySet<string>): { task: string | null; text: string } {
  let text = agentPreview(e).replace(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#][^\s)\]>,]*)?/g, "$1#$2");
  let task: string | null = null;
  if (e.activity === "ticket") {
    const named = beadReferences(text, known);
    const opens = named[0]?.at === 0;
    if (opens || new Set(named.map((r) => r.id)).size === 1) task = named[0].id;
    if (opens) text = text.slice(named[0].text.length).replace(/^[\s:.,·–—-]+/, "");
  }
  if (text.length > ROW_TEXT) text = `${text.slice(0, text.lastIndexOf(" ", ROW_TEXT) + 1 || ROW_TEXT).trimEnd()}…`;
  return { task, text };
}

/** Place each timed item before the first row later than it, in one pass. `items` must be in
 *  time order; `rows` keep their own order even where their times are not sorted. */
export function interleaveByTime<R extends { at: number }>(rows: R[], items: R[]): R[] {
  const out: R[] = [];
  let i = 0;
  for (const item of items) {
    while (i < rows.length && rows[i].at <= item.at) out.push(rows[i++]);
    out.push(item);
  }
  while (i < rows.length) out.push(rows[i++]);
  return out;
}
