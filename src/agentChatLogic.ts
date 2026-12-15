import { inlineText, stripMarkers, waitingAsks, type Author, type ChatEvent } from "./thread";
import { parseMarkdown } from "./markdown";
import { LOCAL } from "./logic";

/** A standalone agent activity record, optionally marked as needing a human answer. */
export interface AgentChat {
  type: "agent_chat";
  id: string;
  at: number;
  from: { name: string; project: string; mac?: string };
  to: { name: string; project: string; mac?: string };
  text: string;
  activity?: "ticket" | "report" | "hired" | "clocked_out";
  /** Lifecycle without requester attribution: inferred roster (true) or source history (false). */
  observed?: boolean;
  file?: string;
  reply_to?: string;
  is_final?: boolean;
  request_hash?: string;
  resend_of?: string;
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
 *  Routine agent traffic belongs to the agent-to-agent chat log. */
export function projectChatEvents(events: ChatEvent[], viewer: Author, reachable: ReadonlySet<string>): ChatEvent[] {
  const waiting = new Set(waitingAsks(events, viewer, reachable).filter((e) => e.type === "agent_chat").map((e) => e.id));
  return events.filter((e) => e.type !== "agent_chat" || waiting.has(e.id));
}

/** The agent-to-agent chat log: every agent line, oldest first. */
export function agentChatLog(events: ChatEvent[]): AgentChat[] {
  return events.filter((e): e is AgentChat => e.type === "agent_chat").sort((a, b) => a.at - b.at);
}

/** A readable one-line preview, with Markdown and protocol markers removed. */
export function agentPreview(e: AgentChat): string {
  return parseMarkdown(stripMarkers(e.text)).map((b) => b.kind === "image" ? b.alt : b.kind === "code" ? b.text : b.kind === "p" ? inlineText(b.inline) : b.kind === "table" ? [b.header, ...b.rows].flat().map(inlineText).join(" ") : b.items.map(inlineText).join(" ")).join(" ").replace(/\s+/g, " ").trim();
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
