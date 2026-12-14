import { HOST, inlineText, stripMarkers, waitingAsks, type Author, type ChatEvent } from "./thread";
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
  observed?: boolean;
}

/** "this Mac → imac": where each end of an exchange runs, when they're on different Macs. Whether
 *  they differ comes from the hosts running their projects; a Mac the record names is only how it's
 *  shown. Without both hosts, only two recorded names can tell; otherwise no label, not a guess. */
export function agentChatMacs(e: AgentChat, projects: { id: string; kitchen: { host: string } }[]): string {
  const host = (end: AgentChat["from"]) => projects.find((p) => p.id === end.project)?.kitchen.host;
  const [fromHost, toHost] = [host(e.from), host(e.to)];
  const apart = fromHost !== undefined && toHost !== undefined ? fromHost !== toHost : !!e.from.mac && !!e.to.mac && e.from.mac !== e.to.mac;
  if (!apart) return "";
  const shown = (end: AgentChat["from"], h: string | undefined) => end.mac ?? (h === LOCAL ? "this Mac" : h);
  return `${shown(e.from, fromHost)} → ${shown(e.to, toHost)}`;
}

/** Routine activity is opt-in; questions still waiting on this viewer remain visible. */
export function visibleChatEvents(events: ChatEvent[], showAgents: boolean, viewer: Author = HOST): ChatEvent[] {
  if (showAgents) return events;
  const waiting = new Set(waitingAsks(events, viewer).filter((e) => e.type === "agent_chat").map((e) => e.id));
  return events.filter((e) => e.type !== "agent_chat" || waiting.has(e.id));
}

/** A readable one-line preview, with Markdown and protocol markers removed. */
export function agentPreview(e: AgentChat): string {
  return parseMarkdown(stripMarkers(e.text)).map((b) => b.kind === "image" ? b.alt : b.kind === "code" ? b.text : b.kind === "p" ? inlineText(b.inline) : b.kind === "table" ? [b.header, ...b.rows].flat().map(inlineText).join(" ") : b.items.map(inlineText).join(" ")).join(" ").replace(/\s+/g, " ").trim();
}

const preferenceKey = (person: string) => `yoke.show-agent-chats.${encodeURIComponent(person)}`;

export function showsAgentChats(person: string): boolean {
  return globalThis.localStorage?.getItem(preferenceKey(person)) === "true";
}

export function saveAgentChats(person: string, on: boolean): void {
  localStorage.setItem(preferenceKey(person), String(on));
}
